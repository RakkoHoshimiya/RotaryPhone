#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolveTicket, REPO_ROOT } from "./ticket-resolve.mjs";

const raw = process.argv[2];

if (!raw || raw === "--help" || raw === "-h") {
  console.error("usage: pnpm test:ticket <RP-XXX>");
  process.exit(2);
}

let resolved;
try {
  resolved = resolveTicket(raw);
} catch (error) {
  console.error(`test:ticket: ${error.message}`);
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    resolved.file,
    "--config",
    "vitest.config.ts",
    "--reporter",
    "default",
  ],
  { cwd: REPO_ROOT, stdio: "inherit" },
);

if (result.error) {
  console.error(`test:ticket: failed to start vitest: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
