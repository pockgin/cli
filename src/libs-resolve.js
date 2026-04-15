import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";

const LIBS_FILE = "pockgin.libs.yml";
const LOCK_FILE = "pockgin.libs.lock.yml";

export async function run(pluginDir) {
  console.log(`\nResolving lib dependencies at: ${pluginDir}\n`);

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
      console.error(`[skip] Invalid lib entry: missing 'repo' or 'target'`);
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

  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${endpoint}`);
  return res.json();
}

async function getCommitForRef(repo, ref) {
  try {
    const data = await fetchGitHubApi(`/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return data.sha;
  } catch {
    return ref;
  }
}

async function getDefaultBranchHead(repo) {
  const repoData = await fetchGitHubApi(`/repos/${repo}`);
  const branch = repoData.default_branch || "main";
  const data = await fetchGitHubApi(`/repos/${repo}/commits/${encodeURIComponent(branch)}`);
  return data.sha;
}

async function findMatchingTag(repo, versionRange) {
  const tags = await fetchGitHubApi(`/repos/${repo}/tags?per_page=100`);
  if (!Array.isArray(tags) || tags.length === 0) return null;

  const tagNames = tags.map((t) => t.name);
  const cleaned = versionRange.replace(/^[\^~>=<]+/, "");

  const isCaretRange = versionRange.startsWith("^");
  const majorTarget = parseInt(cleaned.split(".")[0], 10);

  const candidates = tagNames
    .map((name) => {
      const ver = name.replace(/^v/, "");
      const parts = ver.split(".").map(Number);
      if (parts.some(isNaN)) return null;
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
