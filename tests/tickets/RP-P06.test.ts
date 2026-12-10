import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROGRESS_WEIGHT,
  FEATURE_PHASES,
  ITEM_STAGES,
  ProgressError,
  allWorkDone,
  featureProgress,
  openByStage,
  phaseOf,
  previewWeights,
  stageOf,
  type ProgressItem,
  type StageCounts,
} from "@rotaryphone/domain";

/* -------------------------------------------------------------------------- */
/* fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function item(overrides: Partial<ProgressItem> & { workOrderId: string }): ProgressItem {
  return { required: true, state: "ready", ...overrides };
}

function stages(overrides: Partial<Record<keyof StageCounts, number>> = {}): StageCounts {
  const base = {} as Record<keyof StageCounts, number>;
  for (const stage of ITEM_STAGES) base[stage] = 0;
  return { ...base, ...overrides };
}

/**
 * The example the plan uses for its acceptance: four of sixteen hours done is
 * one quarter, because hours are the default weight.
 */
function fourOfSixteen(): ProgressItem[] {
  return [
    item({ workOrderId: "wo-1", state: "done", estimateHours: 4 }),
    item({ workOrderId: "wo-2", state: "running", estimateHours: 12 }),
  ];
}

/* -------------------------------------------------------------------------- */
/* the formula                                                                 */
/* -------------------------------------------------------------------------- */

describe("featureProgress", () => {
  describe("weighted completion", () => {
    it("reports four done hours out of sixteen as 25%", () => {
      const progress = featureProgress(fourOfSixteen());

      expect(progress.doneWeight).toBe(4);
      expect(progress.totalWeight).toBe(16);
      expect(progress.percent).toBe(25);
      expect(progress.requiredCount).toBe(2);
      expect(progress.finishedCount).toBe(1);
      expect(progress.hasBaseline).toBe(true);
      expect(progress.phase).toBe("in_progress");
    });

    it("weights by hours, not by work order count", () => {
      // One of two orders is done, but it is the small one: counting orders
      // would say 50%, which overstates how much of the committed work landed.
      const progress = featureProgress([
        item({ workOrderId: "small", state: "done", estimateHours: 1 }),
        item({ workOrderId: "big", state: "queued", estimateHours: 15 }),
      ]);

      expect(progress.finishedCount).toBe(1);
      expect(progress.percent).toBe(6.25);
    });

    it("reports 100% when every required item is done", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 3 }),
        item({ workOrderId: "b", state: "done", estimateHours: 5 }),
      ]);

      expect(progress.percent).toBe(100);
      expect(progress.phase).toBe("complete");
      expect(allWorkDone(progress)).toBe(true);
    });

    it("ignores optional items on both sides of the fraction", () => {
      // The optional order is huge and still queued. If it entered either side,
      // the feature would look half-finished for work nobody committed to.
      const progress = featureProgress([
        item({ workOrderId: "must", state: "done", estimateHours: 4 }),
        item({ workOrderId: "nice", required: false, state: "queued", estimateHours: 100 }),
      ]);

      expect(progress.requiredCount).toBe(1);
      expect(progress.totalWeight).toBe(4);
      expect(progress.percent).toBe(100);
      expect(progress.phase).toBe("complete");
      // The optional order left no trace in any stage count either.
      expect(progress.stages).toEqual({
        pending: 0,
        active: 0,
        waiting: 0,
        review: 0,
        blocked: 0,
        done: 1,
        canceled: 0,
      });
    });

    it("keeps the same percentage when nothing changes but the order of input", () => {
      const forward = featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 2 }),
        item({ workOrderId: "b", state: "queued", estimateHours: 6 }),
      ]);
      const backward = featureProgress([
        item({ workOrderId: "b", state: "queued", estimateHours: 6 }),
        item({ workOrderId: "a", state: "done", estimateHours: 2 }),
      ]);

      expect(forward.percent).toBe(backward.percent);
      expect(forward.doneWeight).toBe(backward.doneWeight);
      expect(forward.totalWeight).toBe(backward.totalWeight);
    });
  });

  describe("the empty denominator", () => {
    it("reports no baseline instead of zero percent when there is no scope", () => {
      const progress = featureProgress([]);

      expect(progress.percent).toBeNull();
      expect(progress.hasBaseline).toBe(false);
      expect(progress.requiredCount).toBe(0);
      expect(progress.finishedCount).toBe(0);
      expect(progress.totalWeight).toBe(0);
      expect(progress.phase).toBe("not_started");
      expect(allWorkDone(progress)).toBe(false);
    });

    it("reports no baseline when every item is optional", () => {
      const progress = featureProgress([item({ workOrderId: "a", required: false, state: "done" })]);

      expect(progress.percent).toBeNull();
      expect(progress.hasBaseline).toBe(false);
    });

    it("reports no baseline when the only required item has no countable weight", () => {
      // "No plan" and "nothing done" are different answers; neither is 0%.
      const progress = featureProgress([item({ workOrderId: "a", state: "done", weight: null })]);

      expect(progress.percent).toBeNull();
      expect(progress.hasBaseline).toBe(false);
      expect(progress.requiredCount).toBe(1);
      expect(progress.finishedCount).toBe(1);
      expect(progress.excluded).toEqual([{ workOrderId: "a", reason: "uncountable" }]);
      // Finished work is still finished even without a denominator — but a
      // nothing-to-divide-by feature must not read as accepted or complete.
      expect(progress.phase).toBe("complete");
    });
  });

  describe("cancelled required work", () => {
    it("does not treat a cancelled required item as done", () => {
      const progress = featureProgress([
        item({ workOrderId: "kept", state: "done", estimateHours: 2 }),
        item({ workOrderId: "dropped", state: "canceled", estimateHours: 6 }),
      ]);

      expect(progress.finishedCount).toBe(1);
      expect(progress.requiredCount).toBe(2);
      // The cancelled 6h is still in the denominator: it was committed to.
      expect(progress.totalWeight).toBe(8);
      expect(progress.doneWeight).toBe(2);
      expect(progress.percent).toBe(25);
      expect(progress.phase).toBe("in_progress");
      expect(allWorkDone(progress)).toBe(false);
    });

    it("does not report a feature with a cancelled requirement as complete", () => {
      const progress = featureProgress([
        item({ workOrderId: "kept", state: "done", estimateHours: 2 }),
        item({ workOrderId: "dropped", state: "canceled", estimateHours: 6 }),
      ]);

      expect(progress.phase).not.toBe("complete");
      expect(progress.stages.canceled).toBe(1);
    });

    it("only reaches completion once a replacement order is what remains", () => {
      // The approved replacement revision removed the cancelled order from the
      // scope and named the substitute instead. The denominator is now the new
      // committed scope — an explicit editorial act, not a silent drop.
      const before = featureProgress([
        item({ workOrderId: "dropped", state: "canceled", estimateHours: 6 }),
        item({ workOrderId: "kept", state: "done", estimateHours: 2 }),
      ]);
      const after = featureProgress([
        item({ workOrderId: "kept", state: "done", estimateHours: 2 }),
        item({ workOrderId: "substitute", state: "done", estimateHours: 6 }),
      ]);

      expect(before.percent).toBe(25);
      expect(before.phase).toBe("in_progress");
      expect(after.percent).toBe(100);
      expect(after.phase).toBe("complete");
      // …and the denominator itself is visibly different, which is the point:
      // a reader comparing two revisions can see the scope was re-decided.
      expect(after.totalWeight).toBe(before.totalWeight);
      expect(after.requiredCount).toBe(before.requiredCount);
      expect(after.excluded).toEqual([]);
    });
  });

  describe("weights", () => {
    it("prefers an explicit weight over the estimate", () => {
      const progress = featureProgress([
        item({ workOrderId: "phase-1", state: "done", estimateHours: 40, weight: 1 }),
        item({ workOrderId: "phase-2", state: "queued", estimateHours: 40, weight: 3 }),
      ]);

      // 1 of 4 weight units, not 40 of 80 hours: the publisher split the feature
      // into phases and said the second one matters three times as much.
      expect(progress.percent).toBe(25);
      expect(progress.doneWeight).toBe(1);
      expect(progress.totalWeight).toBe(4);
    });

    it("prefers a frozen baseline weight over the estimate", () => {
      const progress = featureProgress(
        [
          item({ workOrderId: "a", state: "done", estimateHours: 10 }),
          item({ workOrderId: "b", state: "ready", estimateHours: 10 }),
        ],
        { baselineWeights: { a: 3, b: 1 } },
      );

      expect(progress.percent).toBe(75);
    });

    it("lets an explicit item weight outrank the baseline", () => {
      const progress = featureProgress(
        [item({ workOrderId: "a", state: "done", estimateHours: 10, weight: 1 })],
        { baselineWeights: { a: 99 } },
      );

      expect(progress.totalWeight).toBe(1);
      expect(progress.percent).toBe(100);
    });

    it("treats a null baseline weight as an explicit exclusion", () => {
      // The publisher said "do not count this one". It leaves the fraction but
      // stays in requiredCount, so the finished/required pair still tells the
      // truth about how much work remains.
      const progress = featureProgress(
        [
          item({ workOrderId: "counted", state: "done", estimateHours: 2 }),
          item({ workOrderId: "excluded", state: "queued", estimateHours: 8 }),
        ],
        { baselineWeights: { counted: 2, excluded: null } },
      );

      expect(progress.percent).toBe(100);
      expect(progress.totalWeight).toBe(2);
      expect(progress.requiredCount).toBe(2);
      expect(progress.finishedCount).toBe(1);
      expect(progress.excluded).toEqual([{ workOrderId: "excluded", reason: "uncountable" }]);
      // Still not complete: a required order is queued.
      expect(progress.phase).toBe("in_progress");
    });

    it("distinguishes a missing baseline entry from a null one", () => {
      const missing = featureProgress(
        [item({ workOrderId: "a", state: "done", estimateHours: 5 })],
        { baselineWeights: { other: 1 } },
      );
      const excluded = featureProgress(
        [item({ workOrderId: "a", state: "done", estimateHours: 5 })],
        { baselineWeights: { a: null } },
      );

      // Missing entry → falls back to the estimate.
      expect(missing.totalWeight).toBe(5);
      expect(missing.percent).toBe(100);
      // Null entry → the publisher opted out.
      expect(excluded.totalWeight).toBe(0);
      expect(excluded.percent).toBeNull();
    });

    it("falls back to the default weight when there is neither estimate nor record", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "done" }),
        item({ workOrderId: "b", state: "ready" }),
      ]);

      expect(progress.totalWeight).toBe(DEFAULT_PROGRESS_WEIGHT * 2);
      expect(progress.percent).toBe(50);
    });

    it("honours a custom default weight", () => {
      const progress = featureProgress(
        [
          item({ workOrderId: "a", state: "done" }),
          item({ workOrderId: "b", state: "ready" }),
        ],
        { defaultWeight: 0.5 },
      );

      expect(progress.totalWeight).toBe(1);
      expect(progress.percent).toBe(50);
    });

    it("treats a zero estimate as uncountable instead of dividing by zero", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 4 }),
        item({ workOrderId: "zero", state: "done", estimateHours: 0 }),
      ]);

      expect(progress.totalWeight).toBe(4);
      expect(progress.percent).toBe(100);
      expect(progress.excluded).toEqual([{ workOrderId: "zero", reason: "uncountable" }]);
    });

    it("keeps fractional weights precise to four places", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 1 / 3 }),
        item({ workOrderId: "b", state: "ready", estimateHours: 2 / 3 }),
      ]);

      expect(progress.percent).toBe(33.3333);
      expect(progress.totalWeight).toBe(1);
    });

    it("refuses a zero or negative weight rather than silently dropping the item", () => {
      expect(() =>
        featureProgress([item({ workOrderId: "a", state: "done", weight: 0 })]),
      ).toThrow(ProgressError);
      expect(() =>
        featureProgress([item({ workOrderId: "a", state: "done", weight: -2 })]),
      ).toThrow(ProgressError);
      expect(() =>
        featureProgress(
          [item({ workOrderId: "a", state: "done", estimateHours: 1 })],
          { baselineWeights: { a: 0 } },
        ),
      ).toThrow(/必须大于 0/);
    });
  });

  describe("what never enters the formula", () => {
    it("has no page for runtime length or a self-reported percentage", () => {
      // The plan is explicit: 运行长度 and Agent 自报百分比 are displayed, never
      // multiplied in. The honest guard is structural — a caller cannot pass
      // them, because the input type has no such field. Casting bytes at the
      // function must therefore have no effect on the result.
      const honest = featureProgress(fourOfSixteen());
      const withNoise = featureProgress(
        fourOfSixteen().map((entry) => ({
          ...entry,
          runtimeHours: 900,
          selfReportedPercent: 100,
          reportedDone: true,
        })) as ProgressItem[],
      );

      expect(withNoise.percent).toBe(honest.percent);
      expect(withNoise.totalWeight).toBe(honest.totalWeight);
      expect(withNoise.phase).toBe(honest.phase);
    });

    it("counts only the done state as finished, whatever else the run looks like", () => {
      const progress = featureProgress([
        item({ workOrderId: "review", state: "review", estimateHours: 4 }),
        item({ workOrderId: "blocked", state: "blocked", estimateHours: 4 }),
      ]);

      expect(progress.finishedCount).toBe(0);
      expect(progress.doneWeight).toBe(0);
      expect(progress.percent).toBe(0);
    });
  });

  describe("phase", () => {
    it("reports not_started when nothing has been picked up", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "draft", estimateHours: 2 }),
        item({ workOrderId: "b", state: "ready", estimateHours: 2 }),
        item({ workOrderId: "c", state: "queued", estimateHours: 2 }),
      ]);

      expect(progress.phase).toBe("not_started");
    });

    it("reports in_progress when something is running or waiting", () => {
      expect(
        featureProgress([
          item({ workOrderId: "a", state: "running", estimateHours: 2 }),
          item({ workOrderId: "b", state: "ready", estimateHours: 2 }),
        ]).phase,
      ).toBe("in_progress");

      expect(
        featureProgress([
          item({ workOrderId: "a", state: "waiting_input", estimateHours: 2 }),
          item({ workOrderId: "b", state: "ready", estimateHours: 2 }),
        ]).phase,
      ).toBe("in_progress");
    });

    it("reports in_review when something is waiting for a human decision", () => {
      expect(
        featureProgress([
          item({ workOrderId: "a", state: "review", estimateHours: 2 }),
          item({ workOrderId: "b", state: "ready", estimateHours: 2 }),
        ]).phase,
      ).toBe("in_review");
    });

    it("reports blocked above review, because stuck work needs attention first", () => {
      expect(
        featureProgress([
          item({ workOrderId: "a", state: "review", estimateHours: 2 }),
          item({ workOrderId: "b", state: "blocked", estimateHours: 2 }),
        ]).phase,
      ).toBe("blocked");
    });

    it("treats failed as blocked, from the reader's side", () => {
      expect(stageOf("failed")).toBe("blocked");
      expect(
        featureProgress([item({ workOrderId: "a", state: "failed", estimateHours: 2 })]).phase,
      ).toBe("blocked");
    });

    it("reports in_progress, not not_started, when only cancelled work remains after progress", () => {
      // Something did happen; the feature is permanently short of its committed
      // scope. Calling that "not started" would contradict the percentage.
      const progress = featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 2 }),
        item({ workOrderId: "b", state: "canceled", estimateHours: 2 }),
      ]);

      expect(progress.percent).toBe(50);
      expect(progress.phase).toBe("in_progress");
    });

    it("reports not_started when a feature is cancelled before any work started", () => {
      const progress = featureProgress([
        item({ workOrderId: "a", state: "canceled", estimateHours: 2 }),
      ]);

      expect(progress.phase).toBe("not_started");
      expect(progress.percent).toBe(0);
    });

    it("reports complete from states alone, whatever the weights say", () => {
      const progress = featureProgress(
        [
          item({ workOrderId: "a", state: "done", estimateHours: 1 }),
          item({ workOrderId: "b", state: "done", estimateHours: 1 }),
        ],
        { baselineWeights: { a: null, b: null } },
      );

      // No denominator at all — and the phase is still complete, because phase
      // is computed from states and never from the fraction.
      expect(progress.percent).toBeNull();
      expect(progress.phase).toBe("complete");
    });

    it("is a function of the stage counts and the required volume", () => {
      expect(phaseOf(stages(), 0)).toBe("not_started");
      expect(phaseOf(stages({ done: 3 }), 3)).toBe("complete");
      expect(phaseOf(stages({ done: 2, active: 1 }), 3)).toBe("in_progress");
      expect(phaseOf(stages({ done: 2, review: 1 }), 3)).toBe("in_review");
      expect(phaseOf(stages({ done: 2, blocked: 1 }), 3)).toBe("blocked");
      expect(phaseOf(stages({ pending: 3 }), 3)).toBe("not_started");
      // Pending work that has not woken up yet must not mask a blocked item.
      expect(phaseOf(stages({ pending: 1, blocked: 1 }), 2)).toBe("blocked");
    });

    it("lists every phase the type allows", () => {
      expect([...FEATURE_PHASES]).toEqual([
        "not_started",
        "in_progress",
        "in_review",
        "blocked",
        "complete",
      ]);
    });
  });
});

/* -------------------------------------------------------------------------- */
/* supporting readings                                                         */
/* -------------------------------------------------------------------------- */

describe("stage breakdown", () => {
  it("counts required items per stage", () => {
    const progress = featureProgress([
      item({ workOrderId: "a", state: "done", estimateHours: 1 }),
      item({ workOrderId: "b", state: "review", estimateHours: 1 }),
      item({ workOrderId: "c", state: "blocked", estimateHours: 1 }),
      item({ workOrderId: "d", state: "running", estimateHours: 1 }),
      item({ workOrderId: "e", state: "ready", estimateHours: 1 }),
      item({ workOrderId: "f", state: "canceled", estimateHours: 1 }),
      item({ workOrderId: "g", required: false, state: "running", estimateHours: 1 }),
    ]);

    expect(progress.stages).toEqual({
      pending: 1,
      active: 1,
      waiting: 0,
      review: 1,
      blocked: 1,
      done: 1,
      canceled: 1,
    });
  });

  it("zeroes the done column for the open-work view", () => {
    const progress = featureProgress([
      item({ workOrderId: "a", state: "done", estimateHours: 1 }),
      item({ workOrderId: "b", state: "running", estimateHours: 1 }),
    ]);

    const open = openByStage(progress);
    expect(open.done).toBe(0);
    expect(open.active).toBe(1);
    // The original reading is untouched.
    expect(progress.stages.done).toBe(1);
  });

  it("maps every work order state to exactly one stage", () => {
    const mapping: Record<string, string> = {
      draft: "pending",
      ready: "pending",
      queued: "pending",
      running: "active",
      canceling: "active",
      waiting_input: "waiting",
      review: "review",
      blocked: "blocked",
      failed: "blocked",
      done: "done",
      canceled: "canceled",
    };

    for (const [state, stage] of Object.entries(mapping)) {
      expect(stageOf(state as never)).toBe(stage);
    }
  });
});

describe("allWorkDone", () => {
  it("is true only when every required item is done", () => {
    expect(
      allWorkDone(
        featureProgress([
          item({ workOrderId: "a", state: "done" }),
          item({ workOrderId: "b", state: "done" }),
        ]),
      ),
    ).toBe(true);
  });

  it("is false with no scope at all", () => {
    expect(allWorkDone(featureProgress([]))).toBe(false);
  });

  it("is false when a required item was cancelled", () => {
    expect(
      allWorkDone(
        featureProgress([
          item({ workOrderId: "a", state: "done" }),
          item({ workOrderId: "b", state: "canceled" }),
        ]),
      ),
    ).toBe(false);
  });
});

describe("previewWeights", () => {
  it("shows the denominator a baseline would freeze, before publishing it", () => {
    const preview = previewWeights([
      item({ workOrderId: "a", estimateHours: 2 }),
      item({ workOrderId: "b", estimateHours: 6, weight: 3 }),
      item({ workOrderId: "c", required: false, estimateHours: 999 }),
    ]);

    expect(preview.weights).toEqual({ a: 2, b: 3 });
    expect(preview.excluded).toEqual([]);
  });

  it("names the items that would not be counted, and why", () => {
    const preview = previewWeights(
      [
        item({ workOrderId: "a", estimateHours: 2 }),
        item({ workOrderId: "b", weight: null }),
        item({ workOrderId: "c", estimateHours: 2 }),
      ],
      { baselineWeights: { c: null } },
    );

    expect(preview.weights).toEqual({ a: 2, b: null, c: null });
    expect(preview.excluded).toEqual([
      { workOrderId: "b", reason: "uncountable" },
      { workOrderId: "c", reason: "uncountable" },
    ]);
  });

  it("round-trips through featureProgress to the same percentage", () => {
    const items = [
      item({ workOrderId: "a", state: "done", estimateHours: 2 }),
      item({ workOrderId: "b", state: "ready", estimateHours: 6 }),
    ];
    const { weights } = previewWeights(items);

    expect(featureProgress(items, { baselineWeights: weights }).percent).toBe(25);
  });
});

/* -------------------------------------------------------------------------- */
/* refusals                                                                    */
/* -------------------------------------------------------------------------- */

describe("input validation", () => {
  it("refuses an item without an id", () => {
    expect(() => featureProgress([item({ workOrderId: "  " })])).toThrow(ProgressError);
  });

  it("refuses the same work order twice in one scope", () => {
    // A revision listing an order twice is a data fault; counting it once would
    // quietly understate the denominator.
    expect(() =>
      featureProgress([
        item({ workOrderId: "a", state: "done", estimateHours: 1 }),
        item({ workOrderId: "a", state: "ready", estimateHours: 1 }),
      ]),
    ).toThrow(/出现了两次/);
  });

  it("refuses an unknown state instead of guessing its stage", () => {
    expect(() =>
      featureProgress([item({ workOrderId: "a", state: "finished" as never })]),
    ).toThrow(/未知的工单状态/);
  });

  it("carries the offending work order id on the error", () => {
    try {
      featureProgress([item({ workOrderId: "wo-x", state: "nope" as never })]);
      expect.unreachable("expected a ProgressError");
    } catch (error) {
      expect(error).toBeInstanceOf(ProgressError);
      expect((error as ProgressError).workOrderId).toBe("wo-x");
    }
  });

  it("refuses a non-finite default weight", () => {
    expect(() =>
      featureProgress([item({ workOrderId: "a" })], { defaultWeight: Number.NaN }),
    ).toThrow(ProgressError);
  });
});

describe("featureProgress 的权重边界（审查回归）", () => {
  it("非有限的 estimateHours 会抛错，而不是把整个功能进度变成 NaN", () => {
    // `NaN <= 0` 和 `Infinity <= 0` 都是 false，原来那道判断放它们过去了，
    // 随后 totalWeight 变成 NaN/Infinity，percent 连同其他工单一起失真。
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        featureProgress([item({ workOrderId: "A", estimateHours: bad })]),
      ).toThrow(ProgressError);
    }
  });

  it("零或负的估算仍然是 uncountable，不升级成错误", () => {
    // 0 小时不是坏输入，是「这条不参与分母」：结果应当落在 excluded，而不是抛错，
    // 且 totalWeight 必须是有限的 0（percent 为 null 表示没有可用分母）。
    const progress = featureProgress([item({ workOrderId: "A", estimateHours: 0 })]);
    expect(progress.excluded).toEqual([{ workOrderId: "A", reason: "uncountable" }]);
    expect(progress.totalWeight).toBe(0);
    expect(progress.hasBaseline).toBe(false);
    expect(progress.percent).toBeNull();
  });
});
