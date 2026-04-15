#!/usr/bin/env node

/**
 * Pockgin CLI entry point.
 * Usage: pockgin <command> [options]
 * Commands: validate, build, release
 */

import { resolve } from "node:path";

const COMMANDS = {
  validate: () => import("../src/validate.js"),
  build: () => import("../src/build.js"),
  release: () => import("../src/release.js"),
};

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    process.exit(0);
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
  validate   Validate plugin.yml, structure, and compliance rules.
  build      Build .phar artifact from plugin source.
  release    Check version and auto-create release if needed.

Options:
  --help, -h   Show this help message.

Examples:
  pockgin validate .
  pockgin build ./my-plugin
  pockgin release
`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
