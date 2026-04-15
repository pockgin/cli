import { readFile, mkdir, cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import yaml from "js-yaml";

const LOCK_FILE = "pockgin.libs.lock.yml";
const LIBS_FILE = "pockgin.libs.yml";

export async function run(pluginDir) {
  console.log(`\nVendoring lib dependencies at: ${pluginDir}\n`);

  const lockPath = join(pluginDir, LOCK_FILE);
  let lockData;
  try {
    const raw = await readFile(lockPath, "utf-8");
    lockData = yaml.load(raw);
  } catch {
    const libsPath = join(pluginDir, LIBS_FILE);
    if (existsSync(libsPath)) {
      console.error(`${LOCK_FILE} not found but ${LIBS_FILE} exists. Run 'pockgin libs resolve' first.`);
      process.exit(1);
    }
    console.log(`No ${LOCK_FILE} found. Skipping vendor step.`);
    return;
  }

  if (!lockData || !Array.isArray(lockData.libs) || lockData.libs.length === 0) {
    console.log("No libs in lock file. Nothing to vendor.");
    return;
  }

  const tmpBase = join(pluginDir, ".pockgin-libs-tmp");
  await rm(tmpBase, { recursive: true, force: true });
  await mkdir(tmpBase, { recursive: true });

  let vendored = 0;

  for (const lib of lockData.libs) {
    const label = `${lib.repo}@${lib.ref.slice(0, 10)}`;
    console.log(`[vendor] ${label}`);

    const cloneDir = join(tmpBase, lib.id || lib.repo.replace("/", "--"));
    const repoUrl = `https://github.com/${lib.repo}.git`;

    try {
      execSync(
        `git clone --depth 1 "${repoUrl}" "${cloneDir}"`,
        { stdio: "pipe" }
      );

      execSync(
        `git checkout ${lib.commit || lib.ref}`,
        { cwd: cloneDir, stdio: "pipe" }
      );
    } catch {
      try {
        execSync(
          `git fetch origin ${lib.commit || lib.ref} --depth 1`,
          { cwd: cloneDir, stdio: "pipe" }
        );
        execSync(
          `git checkout FETCH_HEAD`,
          { cwd: cloneDir, stdio: "pipe" }
        );
      } catch (err) {
        console.error(`  [fail] Cannot checkout ${label}: ${err.message}`);
        process.exit(1);
      }
    }

    const srcPath = lib.src_path
      ? join(cloneDir, lib.src_path)
      : findSourceDir(cloneDir, lib);

    if (!srcPath || !existsSync(srcPath)) {
      console.error(`  [fail] Source path not found for ${label}`);
      process.exit(1);
    }

    const destPath = join(pluginDir, lib.target);
    await rm(destPath, { recursive: true, force: true });
    await mkdir(join(destPath, ".."), { recursive: true });
    await cp(srcPath, destPath, { recursive: true });

    console.log(`  -> ${lib.target}`);
    vendored++;
  }

  await rm(tmpBase, { recursive: true, force: true });
  console.log(`\n[done] Vendored ${vendored} lib(s)\n`);
}

function findSourceDir(cloneDir, lib) {
  const target = lib.target || "";
  const nsParts = target.replace(/^src\//, "").split("/");

  const candidates = [
    join(cloneDir, "src", ...nsParts),
    join(cloneDir, target.split("/").pop(), "src", ...nsParts),
    join(cloneDir, "src"),
  ];

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}
