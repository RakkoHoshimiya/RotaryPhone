import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const RUNNER = join(REPO_ROOT, "scripts", "test-ticket.mjs");
const ROOT_PKG = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));

/** Run the ticket entry point exactly as a human would, capturing exit code. */
function runTicket(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("RP-F01 工作区与单工单测试入口", () => {
  let sandbox: string;
  let fixtures: string;
  let markers: string;

  beforeAll(() => {
    // Inside the repo tree so the workspace vitest include applies, but in a
    // throwaway directory so this test never depends on real ticket files.
    sandbox = mkdtempSync(join(REPO_ROOT, "tests", "fixture-"));
    fixtures = sandbox;
    markers = join(sandbox, "markers");

    // Each fixture drops a marker when it runs. A second, deliberately failing
    // fixture proves the filter is exact: selecting it would paint the run red.
    const marker = (name: string) => `"${join(markers, name)}"`;
    writeFileSync(
      join(fixtures, "RP-F01.test.ts"),
      [
        `import { it, expect } from "vitest";`,
        `import { mkdirSync, writeFileSync } from "node:fs";`,
        `it("records that it ran", () => {`,
        `  mkdirSync(${JSON.stringify(markers)}, { recursive: true });`,
        `  writeFileSync(${marker("RP-F01")}, "ran");`,
        `  expect(1).toBe(1);`,
        `});`,
        ``,
      ].join("\n"),
    );
    writeFileSync(
      join(fixtures, "RP-ZZ.test.ts"),
      [
        `import { it, expect } from "vitest";`,
        `import { mkdirSync, writeFileSync } from "node:fs";`,
        `it("must not be selected", () => {`,
        `  mkdirSync(${JSON.stringify(markers)}, { recursive: true });`,
        `  writeFileSync(${marker("RP-ZZ")}, "ran");`,
        `  expect(1).toBe(2);`,
        `});`,
        ``,
      ].join("\n"),
    );
  });

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  it("declares the pinned toolchain in the root manifest", () => {
    expect(ROOT_PKG.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    expect(ROOT_PKG.scripts["test:ticket"]).toBe("node scripts/test-ticket.mjs");
    expect(ROOT_PKG.devDependencies).toHaveProperty("vitest");
    expect(ROOT_PKG.devDependencies).toHaveProperty("typescript");
  });

  it("runs only the fixture for the requested ticket id", () => {
    const result = runTicket(["RP-F01"], { ROTARYPHONE_TICKET_DIR: fixtures });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(markers, "RP-F01"))).toBe(true);
    expect(existsSync(join(markers, "RP-ZZ"))).toBe(false);
  });

  it("accepts a bare ticket number without the RP prefix", () => {
    const result = runTicket(["f01"], { ROTARYPHONE_TICKET_DIR: fixtures });
    expect(result.status, result.stderr).toBe(0);
  });

  it("exits non-zero for a ticket id with no fixture", () => {
    const result = runTicket(["RP-F99"], { ROTARYPHONE_TICKET_DIR: fixtures });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unknown ticket");
  });

  it("exits non-zero for a malformed ticket id", () => {
    const result = runTicket(["RP-FO1"], { ROTARYPHONE_TICKET_DIR: fixtures });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("malformed ticket id");
  });

  it("exits non-zero when no ticket id is supplied", () => {
    const result = runTicket([], { ROTARYPHONE_TICKET_DIR: fixtures });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage:");
  });
});
