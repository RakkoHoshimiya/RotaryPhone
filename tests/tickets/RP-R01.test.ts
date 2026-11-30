import { describe, expect, it } from "vitest";

import {
  clip,
  corroborate,
  inferStage,
  isProgressReport,
  ProgressError,
  PROGRESS_SOURCES,
  PROGRESS_STAGES,
  STAGE_LABELS,
  summarizeProgress,
  validateSelfReport,
  type ActivityRecord,
  type Checkpoint,
  type FileObservations,
  type ProgressReport,
} from "@rotaryphone/runner/reporting/summarize";

const T0 = "2026-11-30T09:00:00.000Z";
const T1 = "2026-11-30T09:05:00.000Z";
const T2 = "2026-11-30T09:10:00.000Z";
const T3 = "2026-11-30T09:20:00.000Z";

function checkpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
  return {
    attemptNo: 1,
    startedAt: T0,
    heartbeatAt: T2,
    lastSubstantiveAt: T1,
    ...overrides,
  };
}

function observations(overrides: Partial<FileObservations> = {}): FileObservations {
  return { changes: [], ...overrides };
}

function record(overrides: Partial<ActivityRecord> & Pick<ActivityRecord, "kind">): ActivityRecord {
  return { at: T1, ...overrides };
}

const edit = record({
  at: T1,
  kind: "tool_result",
  command: "pnpm test:ticket RP-R01",
  tool: "shell",
  exitCode: 0,
});

const failing = record({
  at: T2,
  kind: "tool_result",
  command: "npx tsc -p tsconfig.base.json --noEmit",
  tool: "shell",
  exitCode: 2,
});

describe("RP-R01 constants and self-report validation", () => {
  it("keeps the three trust levels and the stage vocabulary stable", () => {
    expect([...PROGRESS_SOURCES]).toEqual(["verified", "self-reported", "inferred"]);
    expect([...PROGRESS_STAGES]).toEqual([
      "planning",
      "editing",
      "testing",
      "reviewing",
      "blocked",
      "done",
      "unknown",
    ]);
    expect(STAGE_LABELS.blocked).toBe("受阻");
  });

  it("accepts a well-formed progress.json", () => {
    const report = validateSelfReport({
      stage: "editing",
      summary: "正在改造摘要器",
      completed: ["实现了 clip"],
      nextStep: "补用例",
      blockers: [],
      citations: [{ label: "summarize.ts", ref: "apps/runner/src/reporting/summarize.ts" }],
    });
    expect(report.stage).toBe("editing");
    expect(report.completed).toEqual(["实现了 clip"]);
    expect(report.citations).toHaveLength(1);
  });

  it("treats a missing progress.json as an empty report rather than an error", () => {
    expect(validateSelfReport(undefined)).toEqual({
      stage: null,
      summary: null,
      completed: [],
      nextStep: null,
      blockers: [],
      citations: [],
    });
  });

  it("rejects unknown keys instead of dropping them", () => {
    expect(() => validateSelfReport({ summary: "x", progress: "done" })).toThrow(ProgressError);
    expect(() => validateSelfReport({ summary: "x", progress: "done" })).toThrow(/不支持字段 progress/);
  });

  it("rejects an unknown stage and an over-long field", () => {
    expect(() => validateSelfReport({ stage: "shipping" })).toThrow(/stage 必须是/);
    expect(() => validateSelfReport({ summary: "长".repeat(700) })).toThrow(/超过 600 个字符/);
    expect(() => validateSelfReport({ completed: "做了很多" })).toThrow(/必须是字符串数组/);
  });
});

describe("RP-R01 what counts as progress", () => {
  it("refuses to invent progress when there is nothing new", () => {
    const report = summarizeProgress([], checkpoint({ lastSubstantiveAt: null }), observations());

    expect(report.idle).toBe(true);
    expect(report.completed).toEqual([]);
    expect(report.blockers).toEqual([]);
    expect(report.summary).toContain("本轮没有新的活动或文件改动");
    expect(report.summary).not.toMatch(/进展顺利|正在实现|推进/);
    expect(report.stage).toBe("unknown");
  });

  it("keeps the previous stage when the run is alive but idle", () => {
    const report = summarizeProgress(
      [],
      checkpoint({ lastStage: "testing", heartbeatAt: T3, lastSubstantiveAt: T1 }),
      observations(),
    );

    expect(report.idle).toBe(true);
    expect(report.stage).toBe("testing");
    expect(report.nextStep?.text).toContain("需要确认");
  });

  it("separates heartbeat from the last substantive activity", () => {
    const report = summarizeProgress([], checkpoint({ heartbeatAt: T3, lastSubstantiveAt: T1 }), observations());

    expect(report.heartbeat.lastSubstantiveAt).toBe(T1);
    expect(report.heartbeat.heartbeatAt).toBe(T3);
    // now is the latest stamp on the record, i.e. the heartbeat itself.
    expect(report.heartbeat.idleMs).toBe(0);

    const earlier = summarizeProgress([], checkpoint({ heartbeatAt: T3, lastSubstantiveAt: T1 }), observations(), {
      now: "2026-11-30T09:30:00.000Z",
    });
    expect(earlier.heartbeat.idleMs).toBe(10 * 60 * 1000);
  });

  it("never reports a failing command as completed work", () => {
    const report = summarizeProgress(
      [edit, failing],
      checkpoint(),
      observations(),
      { selfReport: { completed: ["让 npx tsc -p tsconfig.base.json --noEmit 通过了"] } },
    );

    const texts = report.completed.map((claim) => claim.text).join(" | ");
    expect(texts).not.toContain("npx tsc");
    expect(report.rejectedClaims).toHaveLength(1);
    expect(report.rejectedClaims[0]?.reason).toContain("退出码非 0");
    expect(report.blockers.some((blocker) => blocker.text.includes("退出码 2"))).toBe(true);
  });

  it("marks the stage blocked when the last thing that happened failed", () => {
    const report = summarizeProgress([edit, failing], checkpoint(), observations());
    expect(report.stage).toBe("blocked");
    expect(report.evidenceAvailable).toBe(true);
  });

  it("does not keep a failure blocking once something later succeeded", () => {
    const later = record({ at: T3, kind: "tool_result", command: "npx tsc -p tsconfig.base.json --noEmit", exitCode: 0 });
    const report = summarizeProgress([failing, later], checkpoint({ lastSubstantiveAt: T3 }), observations());
    expect(report.stage).not.toBe("blocked");
  });
});

describe("RP-R01 evidence and trust", () => {
  it("labels a claim as verified only when an observation supports it", () => {
    const report = summarizeProgress(
      [edit],
      checkpoint(),
      observations({ changes: [{ path: "apps/runner/src/reporting/summarize.ts", status: "M", origin: "worktree" }] }),
      {
        selfReport: {
          completed: ["改了 apps/runner/src/reporting/summarize.ts"],
        },
      },
    );

    expect(report.completed).toHaveLength(1);
    expect(report.completed[0]?.source).toBe("verified");
    expect(report.completed[0]?.citation?.ref).toBe("change:apps/runner/src/reporting/summarize.ts");
  });

  it("keeps an unsupported claim but says it is only self-reported", () => {
    const report = summarizeProgress([edit], checkpoint(), observations(), {
      selfReport: { completed: ["重构了调度器"] },
    });

    expect(report.completed[0]?.source).toBe("self-reported");
    expect(report.completed[0]?.citation).toBeNull();
    expect(report.summary).toContain("1 项仅为自报");
  });

  it("says plainly when there is no locatable evidence", () => {
    const report = summarizeProgress([], checkpoint(), observations(), {
      selfReport: { summary: "进展顺利", stage: "editing" },
    });

    expect(report.evidenceAvailable).toBe(false);
    expect(report.evidenceNote).toContain("无依据");
    expect(report.source).toBe("self-reported");
  });

  it("cites observed changes, commands and the candidate commit", () => {
    const report = summarizeProgress(
      [edit],
      checkpoint(),
      observations({
        changes: [{ path: "docs/a.md", status: "A", origin: "commit" }],
        headSha: "0123456789abcdef0123456789abcdef01234567",
      }),
    );

    const refs = report.citations.map((citation) => citation.ref);
    expect(refs).toContain("git:0123456789abcdef0123456789abcdef01234567");
    expect(refs).toContain("change:docs/a.md");
    expect(report.citations.some((citation) => citation.ref.startsWith("activity["))).toBe(true);
    expect(report.evidenceNote).toContain("可定位记录");
  });

  it("counts committed and uncommitted changes apart", () => {
    const report = summarizeProgress(
      [edit],
      checkpoint(),
      observations({
        changes: [
          { path: "a.ts", status: "M", origin: "commit" },
          { path: "b.ts", status: "M", origin: "worktree" },
          { path: "c.ts", status: "A", origin: "worktree" },
        ],
      }),
    );

    expect(report.summary).toContain("已提交 1 处");
    expect(report.summary).toContain("工作区未提交 2 处");
  });
});

describe("RP-R01 bounds and shapes", () => {
  it("clips long text with a visible marker", () => {
    const clipped = clip("a".repeat(50), 20);
    expect(clipped.length).toBeLessThanOrEqual(20);
    expect(clipped).toContain("已截断");
    expect(clip("  a \n b  ", 40)).toBe("a b");
  });

  it("bounds the lists", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      record({ at: T1, kind: "tool_result", command: `cmd-${index}`, exitCode: 1 }),
    );
    const report = summarizeProgress(many, checkpoint(), observations());
    expect(report.blockers.length).toBeLessThanOrEqual(6);
    expect(report.citations.length).toBeLessThanOrEqual(12);
  });

  it("rejects a malformed activity record and a malformed now", () => {
    expect(() => summarizeProgress([{ at: "not-a-date", kind: "status" }], checkpoint(), observations())).toThrow(
      /ISO-8601/,
    );
    expect(() => summarizeProgress([], checkpoint({ attemptNo: 0 }), observations())).toThrow(/attemptNo/);
    expect(() => summarizeProgress([], checkpoint(), observations(), { now: "yesterday" })).toThrow(/now 必须是/);
  });

  it("knows whether a report says anything", () => {
    const empty = summarizeProgress([], checkpoint(), observations());
    const real = summarizeProgress([edit], checkpoint(), observations());
    expect(isProgressReport(empty)).toBe(false);
    expect(isProgressReport(real)).toBe(true);
  });

  it("exposes the two pure helpers the plan names", () => {
    expect(inferStage([], observations(), "planning")).toBe("planning");
    expect(inferStage([], observations({ changes: [{ path: "x", status: "M", origin: "worktree" }] }), null)).toBe(
      "editing",
    );
    expect(corroborate("完全无关的说法", [edit], [])).toBeNull();
    expect(corroborate("pnpm test:ticket 通过", [edit], [])).not.toBeNull();
  });

  it("reports self-reported citations without promoting them", () => {
    const report: ProgressReport = summarizeProgress([], checkpoint(), observations(), {
      selfReport: { citations: [{ label: "设计文档", ref: "doc:abc" }] },
    });
    const citation = report.citations.find((entry) => entry.ref === "doc:abc");
    expect(citation?.source).toBe("self-reported");
    expect(report.evidenceAvailable).toBe(false);
  });
});
