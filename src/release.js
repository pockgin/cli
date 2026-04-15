import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execSync } from "node:child_process";
import yaml from "js-yaml";

export async function run(pluginDir) {
  console.log(`\nRelease check for: ${pluginDir}\n`);

  // Read plugin.yml
  const ymlPath = join(pluginDir, "plugin.yml");
  let pluginYml;
  try {
    const raw = await readFile(ymlPath, "utf-8");
    pluginYml = yaml.load(raw);
  } catch (err) {
    console.error(`Cannot read plugin.yml: ${err.message}`);
    process.exit(1);
  }

  const version = pluginYml.version;
  if (!version) {
    console.error("plugin.yml is missing 'version' field.");
    process.exit(1);
  }

  const tag = `v${version}`;
  console.log(`Plugin version: ${version}`);
  console.log(`Expected tag:   ${tag}\n`);

  // Check if we're in a git repo
  let inGit = false;
  try {
    execSync("git rev-parse --is-inside-work-tree", { cwd: pluginDir, stdio: "pipe" });
    inGit = true;
  } catch {
    console.warn("[warn] Not a git repository. Cannot check tags or create releases.");
    console.log("In CI, this command relies on the GitHub Actions workflow.\n");
    printCIInstructions(tag);
    return;
  }

  // Check if tag already exists
  let tagExists = false;
  try {
    execSync(`git rev-parse ${tag}`, { cwd: pluginDir, stdio: "pipe" });
    tagExists = true;
  } catch {
    tagExists = false;
  }

  if (tagExists) {
    console.log(`Tag '${tag}' already exists. No release needed.`);
    console.log("To publish a new release, bump the version in plugin.yml.\n");
    return;
  }

  // Check latest tag to see if version increased
  let latestTag = null;
  try {
    latestTag = execSync("git describe --tags --abbrev=0", {
      cwd: pluginDir,
      stdio: "pipe",
    }).toString().trim();
  } catch { /* no tags yet */ }

  if (latestTag) {
    const latestVersion = latestTag.replace(/^v/, "");
    if (!isVersionBump(latestVersion, version)) {
      console.log(`Current version (${version}) is not newer than latest tag (${latestTag}).`);
      console.log("No release created.\n");
      return;
    }
  }

  console.log(`Version bump detected. Creating tag '${tag}'...`);

  try {
    execSync(`git tag -a ${tag} -m "Release ${tag}"`, { cwd: pluginDir, stdio: "inherit" });
    console.log(`Tag '${tag}' created locally.`);
    console.log("\nPush the tag to trigger the CI release workflow:");
    console.log(`  git push origin ${tag}\n`);
  } catch (err) {
    console.error(`Failed to create tag: ${err.message}`);
    process.exit(1);
  }
}

function isVersionBump(oldVer, newVer) {
  const parse = (v) => v.replace(/^v/, "").split(/[.-]/).map((p) => (isNaN(p) ? p : Number(p)));
  const a = parse(oldVer);
  const b = parse(newVer);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (typeof x === "number" && typeof y === "number") {
      if (y > x) return true;
      if (y < x) return false;
    } else {
      const sx = String(x);
      const sy = String(y);
      if (sy > sx) return true;
      if (sy < sx) return false;
    }
  }
  return false;
}

function printCIInstructions(tag) {
  console.log("CI workflow should handle:");
  console.log(`  1. Create tag '${tag}' if it does not exist`);
  console.log(`  2. Create GitHub Release for '${tag}'`);
  console.log("  3. Upload .phar artifact to the release\n");
}
