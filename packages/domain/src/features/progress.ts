/**
 * Feature progress: how much of the committed scope is actually finished.
 *
 * The plan fixes one formula and it is deliberately dull:
 *
 *     完成进度 = 已 done 的必选工单权重 ÷ 所有必选工单权重
 *
 * Everything interesting is in what the formula refuses to look at.
 *
 * ## The denominator is a decision, not a count
 *
 * The denominator is only meaningful against a *frozen* scope: the required
 * work orders of one approved revision, with the weights the published baseline
 * recorded. So this module takes both, and neither is derived here.
 *
 * That is why a cancelled required work order still counts as unfinished: it
 * was in the committed scope, it is not done, and the honest number says the
 * feature is incomplete. The only thing that may remove it from the denominator
 * is a new approved revision that names something in its place — a replacement
 * order, or an explicit scope change. Nothing else moves the denominator, and
 * in particular nothing moves it implicitly: a cancelled order that simply
 * vanishes from the list because the caller filtered it out would silently turn
 * a half-finished feature into a finished one.
 *
 * ## Two things never enter the formula
 *
 * Runtime length and an agent's self-reported percentage. Both are *activity*,
 * not *completion*, and a percentage a worker reports about itself is the one
 * number least worth trusting when the question is whether the work is done. The
 * plan requires them to be displayed separately from progress, so they are not
 * part of the input type at all — there is no field for them to arrive in.
 *
 * ## Phase is computed independently of the percentage
 *
 * "60% done" says nothing about whether the remaining work is moving, waiting for
 * an answer, or stuck. The phase answers that from the states alone: a feature
 * whose remaining order is `blocked` is a different situation from one whose
 * remaining order is `queued`, and a reader needs to see that without dividing
 * the same two numbers differently.
 *
 * ## Acceptance is not progress
 *
 * A feature is 已验收 only when a human signed its acceptance conclusion. That is
 * a separate record with its own evidence, and no amount of `done` work orders
 * produces it. `phase: "complete"` therefore means "all committed work is done",
 * not "accepted".
 */

import { WORK_ORDER_STATES, type WorkOrderState } from "../work-orders/transitions.ts";

/** Weight used when nothing more specific is available for a countable item. */
export const DEFAULT_PROGRESS_WEIGHT = 1;

/**
 * Where an unfinished feature stands, from its work order states alone.
 *
 * Ordered from least to most advanced; the aggregate takes the furthest stage
 * any remaining work has reached, which is what a reader wants ("something is in
 * review") rather than the average.
 */
export const FEATURE_PHASES = [
  "not_started",
  "in_progress",
  "in_review",
  "blocked",
  "complete",
] as const;

export type FeaturePhase = (typeof FEATURE_PHASES)[number];

/** Per-work-order stage, before aggregation. */
export const ITEM_STAGES = [
  "pending",
  "active",
  "waiting",
  "review",
  "blocked",
  "done",
  "canceled",
] as const;

export type ItemStage = (typeof ITEM_STAGES)[number];

/** One work order as the approved scope and the baseline describe it. */
export interface ProgressItem {
  workOrderId: string;
  /**
   * Whether the approved revision listed it as required. Optional items are
   * excluded from both sides of the fraction: they were never committed to.
   */
  required: boolean;
  /** Current state. Anything that is not `done` is unfinished. */
  state: WorkOrderState;
  /**
   * Estimate frozen with the plan, if the caller has it. Only consulted when
   * neither an explicit weight nor a baseline weight exists.
   */
  estimateHours?: number | null;
  /** An explicit per-item weight that outranks the baseline record. */
  weight?: number | null;
}

export interface FeatureProgressOptions {
  /**
   * Weight per work order as the published baseline froze it. `null` means the
   * publisher explicitly excluded the order from progress, which is different
   * from "no weight recorded" — the first is a decision, the second is a gap.
   */
  baselineWeights?: Readonly<Record<string, number | null>>;
  /** Fallback for an item with no weight anywhere. */
  defaultWeight?: number;
}

/** Why a required item does not contribute to the fraction. */
export interface ExcludedItem {
  workOrderId: string;
  reason: "uncountable" | "unweighted";
}

/** How many required items sit at each stage. */
export type StageCounts = Readonly<Record<ItemStage, number>>;

export interface FeatureProgress {
  /** Sum of weights of required items that are done. */
  doneWeight: number;
  /** Sum of weights of every countable required item, done or not. */
  totalWeight: number;
  /** How many required items the approved revision lists. */
  requiredCount: number;
  /** How many of them are done. */
  finishedCount: number;
  /** Aggregate stage of the feature. */
  phase: FeaturePhase;
  /**
   * `doneWeight / totalWeight` in percent, or null when there is no baseline to
   * divide by. Null is not zero: "no plan" and "nothing done" are different
   * answers and the UI shows different sentences for them.
   */
  percent: number | null;
  /** True when at least one required item carries a countable weight. */
  hasBaseline: boolean;
  /** Required items that cannot enter the fraction, with the reason. */
  excluded: readonly ExcludedItem[];
  /** Required items per stage, so a card can show "1 in review" without recomputing. */
  stages: StageCounts;
}

export class ProgressError extends Error {
  /**
   * `workOrderId` is a plain field, not a constructor parameter property:
   * Node's strip-only TypeScript mode refuses to erase those, and this module is
   * loaded by the live integration specs under `node --test`. Same shape, one
   * more line.
   */
  readonly workOrderId: string | undefined;

  constructor(message: string, workOrderId?: string) {
    super(message);
    this.name = "ProgressError";
    this.workOrderId = workOrderId;
  }
}

const STATE_SET: ReadonlySet<string> = new Set(WORK_ORDER_STATES);

const STAGE_OF: Readonly<Record<WorkOrderState, ItemStage>> = {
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

/**
 * The stage a state belongs to.
 *
 * `failed` and `blocked` share a stage on purpose: from the reader's side both
 * mean "this is not moving and somebody has to act", and the reason field on the
 * work order distinguishes them. `canceling` shares `active` with `running`
 * because a run that is winding down is still consuming the resource.
 */
export function stageOf(state: WorkOrderState): ItemStage {
  return STAGE_OF[state];
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function emptyStages(): Record<ItemStage, number> {
  const counts = {} as Record<ItemStage, number>;
  for (const stage of ITEM_STAGES) counts[stage] = 0;
  return counts;
}

function assertWeight(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new ProgressError(`进度权重必须是有限数字：${label}`);
  }
  if (value <= 0) {
    // Zero would let a required item disappear from the denominator while still
    // appearing in it as a requirement; negative is arithmetic without meaning.
    throw new ProgressError(`进度权重必须大于 0：${label}`);
  }
}

/**
 * Resolves the weight of one item, or explains why it has none.
 *
 * Precedence is explicit-item → baseline → estimate → default. The `null` cases
 * are kept apart because they mean opposite things: a baseline `null` is the
 * publisher saying "do not count this", while a missing entry is the caller not
 * having a baseline for this order at all.
 */
function resolveWeight(
  item: ProgressItem,
  options: FeatureProgressOptions,
): { weight: number } | { reason: ExcludedItem["reason"] } {
  if (item.weight !== undefined && item.weight !== null) {
    assertWeight(item.weight, `item.weight(${item.workOrderId})`);
    return { weight: item.weight };
  }
  if (item.weight === null) return { reason: "uncountable" };

  const baseline = options.baselineWeights;
  if (baseline !== undefined && Object.prototype.hasOwnProperty.call(baseline, item.workOrderId)) {
    const frozen = baseline[item.workOrderId];
    if (frozen === null || frozen === undefined) return { reason: "uncountable" };
    assertWeight(frozen, `baselineWeights.${item.workOrderId}`);
    return { weight: frozen };
  }

  if (item.estimateHours !== undefined && item.estimateHours !== null) {
    // `NaN <= 0` and `Infinity <= 0` are both false, so the guard below let a
    // non-finite estimate through and turned `totalWeight` into NaN/Infinity —
    // poisoning the percentage for every other order in the feature. A non-finite
    // estimate is a broken input, not an uncountable order, so it throws; a
    // zero-or-negative one keeps its existing "counts for nothing" answer.
    if (!Number.isFinite(item.estimateHours)) {
      throw new ProgressError(`进度权重必须是有限数字：items.${item.workOrderId}.estimateHours`);
    }
    if (item.estimateHours <= 0) return { reason: "uncountable" };
    return { weight: item.estimateHours };
  }

  const fallback = options.defaultWeight ?? DEFAULT_PROGRESS_WEIGHT;
  assertWeight(fallback, "defaultWeight");
  return { weight: fallback };
}

/**
 * Computes the progress of one feature.
 *
 * `requiredItems` is the approved scope: every work order the revision marked
 * required, whatever its state. The function filters out the optional ones
 * itself so the denominator cannot accidentally include work nobody committed
 * to. Duplicate ids are refused: a revision that lists an order twice is a data
 * fault, and silently counting it once would hide it.
 */
export function featureProgress(
  requiredItems: readonly ProgressItem[],
  options: FeatureProgressOptions = {},
): FeatureProgress {
  const seen = new Set<string>();
  const stages = emptyStages();
  const excluded: ExcludedItem[] = [];
  let doneWeight = 0;
  let totalWeight = 0;
  let requiredCount = 0;
  let finishedCount = 0;

  for (const item of requiredItems) {
    if (typeof item.workOrderId !== "string" || item.workOrderId.trim() === "") {
      throw new ProgressError("每个进度项都必须带 workOrderId");
    }
    if (seen.has(item.workOrderId)) {
      throw new ProgressError(`工单在批准范围内出现了两次：${item.workOrderId}`, item.workOrderId);
    }
    seen.add(item.workOrderId);

    if (typeof item.state !== "string" || !STATE_SET.has(item.state)) {
      throw new ProgressError(`未知的工单状态：${String(item.state)}`, item.workOrderId);
    }
    const stage = STAGE_OF[item.state];

    // Optional items are recorded nowhere: they were never committed to, so a
    // count of them would be a fact about the backlog, not about this feature.
    if (!item.required) continue;

    requiredCount += 1;
    stages[stage] += 1;
    if (stage === "done") finishedCount += 1;

    const resolved = resolveWeight(item, options);
    if ("reason" in resolved) {
      excluded.push({ workOrderId: item.workOrderId, reason: resolved.reason });
      continue;
    }
    totalWeight += resolved.weight;
    if (stage === "done") doneWeight += resolved.weight;
  }

  const total = round(totalWeight, 4);
  const done = round(doneWeight, 4);
  const hasBaseline = requiredCount > 0 && total > 0;
  // Divided from the *unrounded* sums: rounding each side first would turn
  // 1/3 of 1 into 33.33% by losing the fraction before the division.
  const percent = hasBaseline ? round((doneWeight / totalWeight) * 100, 4) : null;

  return {
    doneWeight: done,
    totalWeight: total,
    requiredCount,
    finishedCount,
    phase: phaseOf(stages, requiredCount),
    percent,
    hasBaseline,
    excluded,
    stages,
  };
}

/**
 * The aggregate phase, from the stage counts.
 *
 * Precedence is complete → blocked → in_review → in_progress → not_started:
 *
 *   * `complete` only when *every* required item is done. A cancelled item is
 *     not done, so a feature with one cancelled requirement never reads as
 *     complete — which is exactly the rule "取消的必选单仍造成未完成".
 *   * `blocked` outranks `in_review` because a stuck item needs attention now,
 *     while something in review is moving on its own.
 *   * `in_review` outranks `in_progress` because it is the later step; the phase
 *     reports the furthest stage reached, not the average.
 */
export function phaseOf(stages: StageCounts, requiredCount: number): FeaturePhase {
  if (requiredCount === 0) return "not_started";
  if (stages.done === requiredCount) return "complete";
  if (stages.blocked > 0) return "blocked";
  if (stages.review > 0) return "in_review";
  if (stages.active + stages.waiting > 0) return "in_progress";

  // Nothing is moving any more. Either work happened and the rest was cancelled
  // — a feature that is permanently short of its committed scope — or nothing
  // ever started. Reporting `not_started` for the first case would tell a reader
  // the opposite of what happened, so `done > 0` wins over the empty pipeline.
  if (stages.done > 0) return "in_progress";
  return "not_started";
}

/**
 * How many required work orders are still open, by stage.
 *
 * A card shows this beside the percentage so a reader can see that "60%" means
 * "two done, one in review, one blocked" rather than an abstract number.
 */
export function openByStage(progress: FeatureProgress): Record<ItemStage, number> {
  return {
    ...progress.stages,
    done: 0,
  };
}

/**
 * Whether every required item is done, regardless of acceptance.
 *
 * Named `allWorkDone` rather than `isComplete` on purpose: RP-V07 signs the
 * acceptance conclusion, and a helper that reads as "this feature is complete"
 * invites a caller to treat finished work as an accepted feature.
 */
export function allWorkDone(progress: FeatureProgress): boolean {
  return progress.requiredCount > 0 && progress.finishedCount === progress.requiredCount;
}

/**
 * The weights a baseline would freeze for these items, in a shape
 * `featureProgress` accepts.
 *
 * Exposed so a caller that has the items but not yet a published baseline can
 * preview the denominator — and, importantly, see which items would be excluded
 * *before* publishing instead of discovering it in a percentage nobody can
 * explain.
 */
export function previewWeights(
  items: readonly ProgressItem[],
  options: FeatureProgressOptions = {},
): { weights: Record<string, number | null>; excluded: readonly ExcludedItem[] } {
  const weights: Record<string, number | null> = {};
  const excluded: ExcludedItem[] = [];
  for (const item of items) {
    if (!item.required) continue;
    const resolved = resolveWeight(item, options);
    if ("reason" in resolved) {
      weights[item.workOrderId] = null;
      excluded.push({ workOrderId: item.workOrderId, reason: resolved.reason });
      continue;
    }
    weights[item.workOrderId] = round(resolved.weight, 4);
  }
  return { weights, excluded };
}
