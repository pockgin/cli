import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import yaml from "js-yaml";

const LIBS_FILE = "pockgin.libs.yml";
const LOCK_FILE = "pockgin.libs.lock.yml";
const MAX_API_RETRIES = 3;
const BACKOFF_BASE_MS = 60_000;

export async function run(pluginDir) {
  console.log(`\nResolving lib dependencies at: ${pluginDir}\n`);

  if (!process.env.GITHUB_TOKEN) {
    console.warn("[warn] No GITHUB_TOKEN set. API quota is low; resolver will fall back to git refs when needed.");
  }

  const libsPath = join(pluginDir, LIBS_FILE);
  let libsConfig;
  try {
    const raw = await readFile(libsPath, "utf-8");
    libsConfig = yaml.load(raw);
  } catch (err) {
    console.log(`No ${LIBS_FILE} found. Skipping lib resolution.`);
    return;
  }

  if (!libsConfig || !Array.isArray(libsConfig.libs) || libsConfig.libs.length === 0) {
    console.log("No libs declared. Nothing to resolve.");
    return;
  }

  const resolved = [];

  for (const lib of libsConfig.libs) {
    if (!lib.repo || !lib.target) {
      console.error("[skip] Invalid lib entry: missing 'repo' or 'target'");
      continue;
    }

    console.log(`[resolve] ${lib.repo} (want: ${lib.version || lib.ref || "latest"})`);

    try {
      const result = await resolveLib(lib);
      resolved.push(result);
      console.log(`  -> ${result.source}: ${result.ref} (${result.commit.slice(0, 10)})`);
    } catch (err) {
      console.error(`  [fail] ${lib.repo}: ${err.message}`);
      process.exit(1);
    }
  }

  const lockData = {
    resolved_at: new Date().toISOString(),
    libs: resolved,
  };

  const lockPath = join(pluginDir, LOCK_FILE);
  await writeFile(lockPath, yaml.dump(lockData, { lineWidth: -1 }));
  console.log(`\n[lock] Written ${LOCK_FILE} (${resolved.length} libs)\n`);
}

async function resolveLib(lib) {
  const { repo, version, ref: explicitRef, target, src_path } = lib;

  if (explicitRef) {
    const commit = await getCommitForRef(repo, explicitRef);
    return {
      id: lib.id || repo.split("/").pop(),
      repo,
      source: "ref",
      ref: explicitRef,
      commit,
      target,
      src_path: src_path || null,
    };
  }

  if (version) {
    const tag = await findMatchingTag(repo, version);
    if (tag) {
      const commit = await getCommitForRef(repo, tag);
      return {
        id: lib.id || repo.split("/").pop(),
        repo,
        source: "tag",
        ref: tag,
        commit,
        target,
        src_path: src_path || null,
      };
    }
    console.warn(`  [warn] No tag matches "${version}" for ${repo}. Falling back to default branch HEAD.`);
  }

  const commit = await getDefaultBranchHead(repo);
  return {
    id: lib.id || repo.split("/").pop(),
    repo,
    source: "commit",
    ref: commit,
    commit,
    target,
    src_path: src_path || null,
  };
}

async function fetchGitHubApi(endpoint) {
  const url = `https://api.github.com${endpoint}`;
  const headers = { "User-Agent": "Pockgin-CLI/0.1", Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  for (let attempt = 0; attempt <= MAX_API_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { headers });

      if (res.ok) {
        return res.json();
      }

      const message = await readGitHubErrorMessage(res);
      const remaining = Number(res.headers.get("x-ratelimit-remaining"));
      const rateLimited = isRateLimitedResponse(res.status, remaining, message);

      if (rateLimited && attempt < MAX_API_RETRIES) {
        const wait = computeBackoffWaitMs(attempt, res);
        const reset = res.headers.get("x-ratelimit-reset");
        const resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : "unknown";
        console.warn(
          `  [rate-limited] ${endpoint} (attempt ${attempt + 1}/${MAX_API_RETRIES + 1}), reset: ${resetAt}`
        );
        console.warn(`  [backoff] Waiting ${Math.round(wait / 1000)}s...`);
        await sleep(wait);
        continue;
      }

      const err = new Error(`GitHub API ${res.status}: ${endpoint}${message ? ` - ${message}` : ""}`);
      err.status = res.status;
      err.rateLimited = rateLimited;
      throw err;
    } catch (err) {
      const isLastAttempt = attempt >= MAX_API_RETRIES;
      const retryableNetworkError = err instanceof Error && err.name === "TypeError";

      if (!isLastAttempt && retryableNetworkError) {
        const wait = BACKOFF_BASE_MS * Math.pow(2, attempt);
        console.warn(`  [retry] ${endpoint}: ${err.message}. Waiting ${Math.round(wait / 1000)}s...`);
        await sleep(wait);
        continue;
      }

      throw err;
    }
  }

  throw new Error(`GitHub API failed after ${MAX_API_RETRIES + 1} attempts: ${endpoint}`);
}

async function getCommitForRef(repo, ref) {
  try {
    const data = await fetchGitHubApi(`/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return data.sha;
  } catch (err) {
    const fallbackSha = gitResolveRef(repo, ref);
    if (fallbackSha) {
      console.warn(`  [fallback] Resolved ${repo}@${ref} via git ls-remote.`);
      return fallbackSha;
    }
    return ref;
  }
}

async function getDefaultBranchHead(repo) {
  try {
    const repoData = await fetchGitHubApi(`/repos/${repo}`);
    const branch = repoData.default_branch || "main";
    const data = await fetchGitHubApi(`/repos/${repo}/commits/${encodeURIComponent(branch)}`);
    return data.sha;
  } catch (err) {
    const fallbackSha = getRemoteHeadSha(repo);
    if (fallbackSha) {
      console.warn(`  [fallback] Using remote HEAD for ${repo}: ${fallbackSha.slice(0, 10)}`);
      return fallbackSha;
    }
    throw err;
  }
}

async function findMatchingTag(repo, versionRange) {
  let tagNames = [];

  try {
    const tags = await fetchGitHubApi(`/repos/${repo}/tags?per_page=100`);
    if (Array.isArray(tags) && tags.length > 0) {
      tagNames = tags.map((t) => t.name);
    }
  } catch (err) {
    tagNames = getRemoteTagNames(repo);
    if (tagNames.length > 0) {
      console.warn(`  [fallback] Loaded tags for ${repo} via git ls-remote.`);
    }
  }

  if (tagNames.length === 0) return null;
  return pickBestTag(tagNames, versionRange);
}

function pickBestTag(tagNames, versionRange) {
  const cleaned = versionRange.replace(/^[\^~>=<]+/, "");

  const isCaretRange = versionRange.startsWith("^");
  const majorTarget = parseInt(cleaned.split(".")[0], 10);

  const candidates = tagNames
    .map((name) => {
      const ver = name.replace(/^v/, "");
      const parts = ver.split(".").map(Number);
      if (parts.some(Number.isNaN)) return null;
      return { name, major: parts[0], minor: parts[1] || 0, patch: parts[2] || 0 };
    })
    .filter(Boolean);

  if (isCaretRange) {
    const matching = candidates.filter((c) => c.major === majorTarget);
    matching.sort((a, b) => b.minor - a.minor || b.patch - a.patch);
    return matching.length > 0 ? matching[0].name : null;
  }

  const exact = candidates.find((c) => {
    const target = cleaned.split(".").map(Number);
    return c.major === target[0] && c.minor === (target[1] || 0) && c.patch === (target[2] || 0);
  });
  if (exact) return exact.name;

  candidates.sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);
  return candidates.length > 0 ? candidates[0].name : null;
}

function readGitHubErrorMessage(res) {
  return res.text()
    .then((bodyText) => {
      if (!bodyText) return "";
      try {
        const parsed = JSON.parse(bodyText);
        if (typeof parsed?.message === "string" && parsed.message.trim()) {
          return parsed.message.trim();
        }
      } catch {
        // Fall back to plain text.
      }
      return bodyText.trim().slice(0, 200);
    })
    .catch(() => "");
}

function isRateLimitedResponse(status, remaining, apiMessage) {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (remaining === 0) return true;
  return /rate limit|secondary rate limit/i.test(apiMessage || "");
}

function computeBackoffWaitMs(attempt, res) {
  const backoff = BACKOFF_BASE_MS * Math.pow(2, attempt);
  const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
  if (retryAfterMs === null) return backoff;
  return Math.max(backoff, retryAfterMs);
}

function parseRetryAfterMs(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }
  const asDate = Date.parse(value);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return null;
}

function gitResolveRef(repo, ref) {
  if (!isValidRepoSlug(repo)) return null;

  if (/^[0-9a-f]{40}$/i.test(ref)) {
    return ref;
  }

  const repoUrl = `https://github.com/${repo}.git`;
  const patterns = [ref, `refs/heads/${ref}`, `refs/tags/${ref}`];

  for (const pattern of patterns) {
    const out = runGit(["ls-remote", "--refs", "--quiet", repoUrl, pattern]);
    const sha = parseFirstSha(out);
    if (sha) return sha;
  }

  return null;
}

function getRemoteHeadSha(repo) {
  if (!isValidRepoSlug(repo)) return null;
  const repoUrl = `https://github.com/${repo}.git`;
  const out = runGit(["ls-remote", "--quiet", repoUrl, "HEAD"]);
  return parseFirstSha(out);
}

function getRemoteTagNames(repo) {
  if (!isValidRepoSlug(repo)) return [];
  const repoUrl = `https://github.com/${repo}.git`;
  const out = runGit(["ls-remote", "--tags", "--refs", "--quiet", repoUrl]);

  if (!out) return [];

  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      if (parts.length < 2) return null;
      const refName = parts[1];
      const m = refName.match(/^refs\/tags\/(.+)$/);
      return m ? m[1] : null;
    })
    .filter(Boolean);
}

function runGit(args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

function parseFirstSha(output) {
  if (!output) return null;
  const line = output.split("\n")[0]?.trim();
  if (!line) return null;
  const sha = line.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/i.test(sha)) return null;
  return sha;
}

function isValidRepoSlug(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ""));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
