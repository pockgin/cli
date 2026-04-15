import { readFile, access, readdir } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";

const REQUIRED_YML_FIELDS = ["name", "main", "version", "api"];
const NAMESPACE_PATTERN = /^[\w]+\\[\w]+/;

export async function run(pluginDir) {
  console.log(`\nValidating plugin at: ${pluginDir}\n`);
  const errors = [];
  const warnings = [];

  // Check plugin.yml exists
  const ymlPath = join(pluginDir, "plugin.yml");
  let pluginYml;
  try {
    const raw = await readFile(ymlPath, "utf-8");
    pluginYml = yaml.load(raw);
  } catch (err) {
    errors.push(`Cannot read plugin.yml: ${err.message}`);
    report(errors, warnings);
    return;
  }

  // Required fields
  for (const field of REQUIRED_YML_FIELDS) {
    if (!pluginYml[field]) {
      errors.push(`plugin.yml missing required field: '${field}'`);
    }
  }

  // Version format
  if (pluginYml.version && typeof pluginYml.version !== "string") {
    errors.push("plugin.yml 'version' must be a string");
  }

  // API field must be an array
  if (pluginYml.api) {
    const apiList = Array.isArray(pluginYml.api) ? pluginYml.api : [pluginYml.api];
    for (const api of apiList) {
      if (typeof api !== "string") {
        errors.push("plugin.yml 'api' entries must be strings");
      }
    }
  }

  // Namespace check (SHOULD, but strongly recommended)
  if (pluginYml.main && !NAMESPACE_PATTERN.test(pluginYml.main)) {
    warnings.push(`'main' class "${pluginYml.main}" should use namespaced format (e.g. Author\\Plugin)`);
  }

  // Check src/ directory
  try {
    await access(join(pluginDir, "src"));
  } catch {
    errors.push("Missing 'src/' directory");
  }

  // Check LICENSE
  let hasLicense = false;
  try {
    await access(join(pluginDir, "LICENSE"));
    hasLicense = true;
  } catch {
    try {
      await access(join(pluginDir, "LICENSE.md"));
      hasLicense = true;
    } catch {
      // no license
    }
  }
  if (!hasLicense) {
    errors.push("Missing LICENSE file at project root (open-source license required)");
  }

  // Check for obfuscated code (basic heuristic: encoded eval patterns)
  try {
    const srcFiles = await collectPhpFiles(join(pluginDir, "src"));
    for (const file of srcFiles) {
      const content = await readFile(file, "utf-8");
      if (/eval\s*\(\s*(base64_decode|gzinflate|str_rot13)/.test(content)) {
        errors.push(`Obfuscated code detected in ${file}`);
      }
      if (/file_get_contents\s*\(\s*['"]https?:/.test(content) && /eval\s*\(/.test(content)) {
        errors.push(`Potential remote code execution in ${file}`);
      }
    }
  } catch { /* skip if src is empty */ }

  // Check for README (SHOULD)
  try {
    await access(join(pluginDir, "README.md"));
  } catch {
    warnings.push("Missing README.md (strongly recommended)");
  }

  report(errors, warnings);
}

function report(errors, warnings) {
  if (warnings.length > 0) {
    console.log("Warnings:");
    warnings.forEach((w) => console.log(`  [WARN] ${w}`));
    console.log();
  }
  if (errors.length > 0) {
    console.error("Errors:");
    errors.forEach((e) => console.error(`  [FAIL] ${e}`));
    console.error(`\nValidation failed with ${errors.length} error(s).`);
    process.exit(1);
  } else {
    console.log("Validation passed.\n");
  }
}

async function collectPhpFiles(dir) {
  const results = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...(await collectPhpFiles(full)));
      } else if (entry.name.endsWith(".php")) {
        results.push(full);
      }
    }
  } catch { /* ignore */ }
  return results;
}
