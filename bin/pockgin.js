#!/usr/bin/env node

/**
 * Pockgin CLI entry point.
 * Usage: pockgin <command> [options]
 * Commands: validate, build, release, libs
 */

import { resolve } from "node:path";

const COMMANDS = {
  validate: () => import("../src/validate.js"),
  build: () => import("../src/build.js"),
  release: () => import("../src/release.js"),
};

const LIBS_SUBCOMMANDS = {
  resolve: () => import("../src/libs-resolve.js"),
  vendor: () => import("../src/libs-vendor.js"),
};

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    process.exit(0);
  }

  if (command === "libs") {
    const sub = args[1];
    if (!sub || !LIBS_SUBCOMMANDS[sub]) {
      console.error(`Usage: pockgin libs <resolve|vendor> [plugin-dir]\n`);
      console.log("Subcommands:");
      console.log("  resolve   Resolve lib versions and write pockgin.libs.lock.yml");
      console.log("  vendor    Clone and inject resolved libs into plugin source\n");
      process.exit(sub ? 1 : 0);
    }
    const pluginDir = args[2] ? resolve(args[2]) : process.cwd();
    const mod = await LIBS_SUBCOMMANDS[sub]();
    await mod.run(pluginDir);
    return;
  }

  if (!COMMANDS[command]) {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
  }

  const pluginDir = args[1] ? resolve(args[1]) : process.cwd();
  const mod = await COMMANDS[command]();
  await mod.run(pluginDir, args.slice(2));
}

function printHelp() {
  console.log(`
Pockgin CLI v0.1.0

Usage: pockgin <command> [plugin-dir]

Commands:
  validate         Validate plugin.yml, structure, and compliance rules.
  build            Build .phar artifact (auto-vendors libs if pockgin.libs.yml exists).
  release          Check version and auto-create release if needed.
  libs resolve     Resolve lib versions from pockgin.libs.yml -> lock file.
  libs vendor      Clone and inject resolved libs into plugin source.

Options:
  --help, -h   Show this help message.

Examples:
  pockgin validate .
  pockgin build ./my-plugin
  pockgin libs resolve .
  pockgin libs vendor .
  pockgin release
`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
