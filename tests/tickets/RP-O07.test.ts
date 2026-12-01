import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * RP-O07 is a verification ticket: its deliverable is an evidence document, not
 * code. This suite keeps the document honest — it must still record the measured
 * frames, the one real end-to-end round trip, and the blockers. A verification
 * record that drops its negative findings reads as "passed".
 */
const DOC_PATH = fileURLToPath(new URL("../../docs/verification/p0-deepseek.md", import.meta.url));

const doc = readFileSync(DOC_PATH, "utf8");

describe("RP-O07 deepseek ACP evidence", () => {
  it("pins the measured versions and the deterministic handshake hash", () => {
    expect(doc).toContain("dsh 0.2.3-alpha.2");
    expect(doc).toContain("deepseek-harness-acp");
    expect(doc).toContain("7930772afdebcd3e35f5b0d47350c74018b1d642f39cc9353abf2c4bd4e7bbf3");
    // Unlike Codex, this log line is fully deterministic and usable as a baseline.
    expect(doc).toMatch(/可以作为跨运行的回归基线/);
  });

  it("quotes the frames that carry the protocol facts", () => {
    expect(doc).toContain('"method":"initialize"');
    expect(doc).toContain('"method":"session/new"');
    expect(doc).toContain('"method":"session/set_config_option"');
    expect(doc).toContain('"method":"session/prompt"');
    expect(doc).toContain('"method":"session/resume"');
    expect(doc).toContain('"method":"session/cancel"');
  });

  it("records the one real end-to-end round trip", () => {
    expect(doc).toContain("end_turn");
    expect(doc).toContain("agent_message_chunk");
    expect(doc).toContain("usage_update");
    expect(doc).toMatch(/真实成功/);
  });

  it("keeps the negative findings that break the naive design", () => {
    // Thought chunks are structurally identical to message chunks.
    expect(doc).toContain("agent_thought_chunk");
    expect(doc).toMatch(/必须丢弃/);
    expect(doc).toMatch(/同一种结构|同构/);
    // No version negotiation: the server answers 1 even when asked for 99.
    expect(doc).toMatch(/protocolVersion: 99[\s\S]{0,120}1/);
    expect(doc).toMatch(/无版本协商拒绝/);
    // set_config_option value must be a JSON string, not an array.
    expect(doc).toContain("expected string, received array");
    // Resume response carries no sessionId.
    expect(doc).toMatch(/不含 `sessionId`|不含 sessionId/);
    // Error text leaks internal routing details.
    expect(doc).toMatch(/不能原样透给终端用户|不得透传/);
  });

  it("records the config option inventory and the default-route trap", () => {
    expect(doc).toContain("deepseek-account");
    expect(doc).toContain("deepseek-official");
    expect(doc).toContain("reasoning_effort");
    expect(doc).toContain("already active");
    expect(doc).toContain("is not resumable");
    expect(doc).toContain("does not match");
  });

  it("keeps the blockers and states what was never sampled", () => {
    expect(doc).toContain("D-1");
    expect(doc).toMatch(/D-3[\s\S]{0,200}零并发样本/);
    expect(doc).toMatch(/D-2[\s\S]{0,200}零样本/);
    expect(doc).toMatch(/没有读取 `~\/\.dsh\/\.credentials\.yaml` 的内容/);
  });

  it("hands the downstream tickets concrete constraints", () => {
    expect(doc).toContain("对后续工单的硬性要求");
    expect(doc).toMatch(/必须丢弃 `agent_thought_chunk`/);
    expect(doc).toMatch(/钉模型再发 prompt/);
    expect(doc).toMatch(/能力判断用键存在性/);
    expect(doc).toMatch(/绝不回退 `session\/new`/);
    expect(doc).toMatch(/`usage_update` 单独入账/);
  });
});
