import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * RP-O08 is a verification ticket: its deliverable is an evidence document, not
 * code. This suite keeps the document honest — it must still record the measured
 * environment, the witnessed commands, the passing items, and the blockers. A
 * verification record that drops its blockers is worse than no record, because it
 * reads as "passed".
 */
const DOC_PATH = fileURLToPath(new URL("../../docs/verification/p0-runner-host.md", import.meta.url));

const doc = readFileSync(DOC_PATH, "utf8");

describe("RP-O08 runner host evidence", () => {
  it("records the measured environment, not a template", () => {
    expect(doc).toMatch(/\|\s*宿主\s*\|.*`?rakko`?/);
    expect(doc).toMatch(/Docker \d+\.\d+\.\d+/);
    expect(doc).toMatch(/cgroup v2/);
    expect(doc).toMatch(/sha256:[0-9a-f]{32}/);
  });

  it("quotes the commands that produced the evidence", () => {
    expect(doc).toContain("docker run");
    expect(doc).toContain("docker stop");
    expect(doc).toContain("docker network create --internal");
    expect(doc).toContain("--pids-limit");
    expect(doc).toContain("--memory-swap");
  });

  it("records what is enforced and what only looks enforced", () => {
    expect(doc).toContain("OOMKilled=true");
    // The important negative finding: the quota option is silently ignored, so a
    // reader must not assume container disk is bounded.
    expect(doc).toMatch(/--storage-opt size[^\n]*静默失效|静默失效/);
    expect(doc).toMatch(/can't fork/);
  });

  it("proves cancellation stopped the background writes on the host side", () => {
    expect(doc).toMatch(/不再增长/);
    expect(doc).toMatch(/ExitCode=137/);
    expect(doc).toMatch(/10260ms|1228ms/);
  });

  it("keeps the blockers that no amount of local probing can clear", () => {
    expect(doc).toContain("阻塞项与风险");
    expect(doc).toMatch(/B-1[\s\S]{0,400}OCI/);
    expect(doc).toMatch(/B-2[\s\S]{0,400}批准/);
    // Credentials were never collected, and the record says so.
    expect(doc).toMatch(/未采集任何真实凭据/);
  });

  it("does not claim model-side quota results it never measured", () => {
    expect(doc).toMatch(/没有\*\*并发\/配额\/限流样本/);
  });
});
