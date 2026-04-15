import { readFile, mkdir, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import yaml from "js-yaml";

const DIST_DIR = "dist";
const LIBS_FILE = "pockgin.libs.yml";
const LOCK_FILE = "pockgin.libs.lock.yml";

export async function run(pluginDir) {
  console.log(`\nBuilding plugin at: ${pluginDir}\n`);

  await autoVendorIfNeeded(pluginDir);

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

  const name = pluginYml.name || "Plugin";
  const version = pluginYml.version || "0.0.0";
  const outDir = join(pluginDir, DIST_DIR);
  const pharName = name.replace(/[^a-zA-Z0-9_-]/g, "") + ".phar";
  const pharPath = join(outDir, pharName);
  const metaPath = join(outDir, "build-meta.json");

  await mkdir(outDir, { recursive: true });

  // Check if PHP is available
  let phpAvailable = false;
  try {
    execSync("php -v", { stdio: "pipe" });
    phpAvailable = true;
  } catch {
    phpAvailable = false;
  }

  if (!phpAvailable) {
    console.warn("[warn] PHP not found on PATH. Generating build stub instead of real .phar.");
    console.warn("       Install PHP to enable actual .phar builds.\n");

    // Write a placeholder build-meta.json so downstream tools know what happened
    const meta = buildMeta(pluginYml, pharName, "stub", pluginDir);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(metaPath, JSON.stringify(meta, null, 2));
    console.log(`[meta]  ${metaPath}`);
    console.log("\nBuild complete (stub mode).\n");
    return;
  }

  // Build .phar using PHP inline script
  const phpScript = generateBuildScript(pluginDir, pharPath, pluginYml);

  try {
    execSync(`php -d phar.readonly=0 -r ${escapeShellArg(phpScript)}`, {
      cwd: pluginDir,
      stdio: "inherit",
    });
  } catch (err) {
    console.error(`Build failed: ${err.message}`);
    process.exit(1);
  }

  // Write build-meta.json
  const meta = buildMeta(pluginYml, pharName, "phar", pluginDir);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(metaPath, JSON.stringify(meta, null, 2));

  console.log(`\n[phar]  ${pharPath}`);
  console.log(`[meta]  ${metaPath}`);
  console.log("\nBuild complete.\n");
}

function buildMeta(pluginYml, pharName, mode, pluginDir) {
  const meta = {
    name: pluginYml.name,
    version: pluginYml.version,
    api: pluginYml.api,
    main: pluginYml.main,
    artifact: pharName,
    build_mode: mode,
    built_at: new Date().toISOString(),
    builder: "@pockgin/cli@0.1.0",
  };

  const lockPath = join(pluginDir, LOCK_FILE);
  if (existsSync(lockPath)) {
    try {
      const lockRaw = require("node:fs").readFileSync(lockPath, "utf-8");
      const lockData = yaml.load(lockRaw);
      if (lockData && Array.isArray(lockData.libs)) {
        meta.libs = lockData.libs.map((l) => ({
          id: l.id,
          repo: l.repo,
          ref: l.ref,
          commit: l.commit,
        }));
      }
    } catch { /* skip */ }
  }

  return meta;
}

async function autoVendorIfNeeded(pluginDir) {
  const libsPath = join(pluginDir, LIBS_FILE);
  if (!existsSync(libsPath)) return;

  const lockPath = join(pluginDir, LOCK_FILE);
  if (!existsSync(lockPath)) {
    console.log("[libs] Found pockgin.libs.yml, running resolve...");
    const resolveModule = await import("./libs-resolve.js");
    await resolveModule.run(pluginDir);
  }

  console.log("[libs] Vendoring dependencies...");
  const vendorModule = await import("./libs-vendor.js");
  await vendorModule.run(pluginDir);
}

function generateBuildScript(pluginDir, pharPath, pluginYml) {
  const name = pluginYml.name.replace(/'/g, "\\'");
  // The PHP script creates a phar from src/, resources/, and plugin.yml
  return `
$pharPath = '${pharPath.replace(/\\/g, "/")}';
$srcDir   = '${pluginDir.replace(/\\/g, "/")}';

if(file_exists($pharPath)) unlink($pharPath);

$phar = new Phar($pharPath);
$phar->startBuffering();

$phar->setStub('<?php __HALT_COMPILER();');

$basePath = realpath($srcDir);
$iterator = new RecursiveIteratorIterator(
    new RecursiveDirectoryIterator($basePath, FilesystemIterator::SKIP_DOTS),
    RecursiveIteratorIterator::SELF_FIRST
);

$count = 0;
foreach($iterator as $file) {
    if($file->isFile()) {
        $relative = substr($file->getPathname(), strlen($basePath) + 1);
        $relative = str_replace('\\\\', '/', $relative);
        // Skip dist/ and hidden dirs
        if(str_starts_with($relative, 'dist/') || str_starts_with($relative, '.')) continue;
        $phar->addFile($file->getPathname(), $relative);
        $count++;
    }
}

$phar->stopBuffering();
echo "Packed $count file(s) into $pharPath" . PHP_EOL;
`.trim();
}

function escapeShellArg(s) {
  if (process.platform === "win32") {
    return '"' + s.replace(/"/g, '\\"') + '"';
  }
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
