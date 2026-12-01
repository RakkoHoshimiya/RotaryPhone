import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * RP-O06 is a verification ticket: its deliverable is an evidence document, not
 * code. This suite keeps the document honest — it must still record the measured
 * environment, the witnessed frames, the capability matrix, and the blockers. A
 * verification record that quietly drops its blockers reads as "passed", which is
 * worse than having no record at all.
 */
const DOC_PATH = fileURLToPath(new URL("../../docs/verification/p0-codex.md", import.meta.url));

const doc = readFileSync(DOC_PATH, "utf8");

describe("RP-O06 codex evidence", () => {
  it("pins the measured version and artifact hash", () => {
    expect(doc).toContain("codex-cli 0.172.0");
    expect(doc).toContain("@openai/codex@0.172.0");
    expect(doc).toContain("ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d");
    expect(doc).toContain("321244472");
  });

  it("records the minimal handshake log together with its hash", () => {
    expect(doc).toContain("6efd2dc1b41b27da6c1b14bafa4acb82e2334af61604b0cd771d954957ea690b");
    expect(doc).toContain('"method":"configWarning"');
    expect(doc).toContain("remoteControl/status/changed");
    // The record must warn that the hash is not a cross-run baseline.
    expect(doc).toMatch(/同一次采集内比对|跨运行的回归基线/);
  });

  it("quotes the actual frames instead of paraphrasing the protocol", () => {
    expect(doc).toContain('"method":"turn/interrupt"');
    expect(doc).toContain('"method":"turn/start"');
    expect(doc).toContain('"method":"thread/resume"');
    expect(doc).toContain("Already initialized");
    expect(doc).toContain("missing field `turnId`");
  });

  it("keeps the negative findings that break the naive design", () => {
    // Cross-process resume fails even with the rollout on disk.
    expect(doc).toContain("no rollout found for thread id");
    // Resume does not validate cwd, so the runner must do it.
    expect(doc).toMatch(/服务端不校验 cwd/);
    // interrupted is a terminal cancel, not a failure.
    expect(doc).toMatch(/interrupted/);
    // Without credentials a turn hangs instead of failing fast.
    expect(doc).toContain("Reconnecting... 5/5");
    expect(doc).toMatch(/挂死|永久占住/);
  });

  it("keeps the blockers that local probing cannot clear", () => {
    expect(doc).toContain("阻塞项与风险");
    expect(doc).toMatch(/B-1[\s\S]{0,200}凭据/);
    expect(doc).toMatch(/B-2[\s\S]{0,200}bubblewrap/);
    expect(doc).toContain("未采集任何真实凭据");
    expect(doc).toMatch(/并发\/配额\/限流零样本|并发、配额、限流/);
  });

  it("does not claim model-side results it never measured", () => {
    // The capability matrix must separate "frame exchanged" from "model verified".
    expect(doc).toMatch(/不代表「模型侧已验证」/);
    expect(doc).toMatch(/零样本/);
    expect(doc).toContain("account");
    expect(doc).toContain("requiresOpenaiAuth");
  });

  it("hands the downstream tickets concrete constraints", () => {
    expect(doc).toContain("对后续工单的硬性要求");
    expect(doc).toMatch(/读循环必须容忍未知通知/);
    expect(doc).toMatch(/自带超时/);
    expect(doc).toMatch(/不得 fallback 到新建线程|绝不静默 fallback/);
  });

  it("lists the error codes that must be mapped before falling back to unknown", () => {
    for (const code of [
      "contextWindowExceeded",
      "usageLimitExceeded",
      "rateLimitExceeded",
      "serverOverloaded",
      "unauthorized",
      "responseStreamDisconnected",
    ]) {
      expect(doc).toContain(code);
    }
    expect(doc).toMatch(/归一化 `unknown` 之前/);
  });
});
