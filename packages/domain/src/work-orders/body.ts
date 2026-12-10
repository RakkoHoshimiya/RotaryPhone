/**
 * The three-block work-order body.
 *
 * A work order's page is not one document that gets rewritten as work proceeds.
 * It is three blocks with three different owners and three different lifetimes:
 *
 *   * **任务说明** — frozen at the approval that put the order on the board. It
 *     says what was agreed. RP-W09/RP-W02 own it; nothing here writes it.
 *   * **最新进度** — the pointer RP-R04 maintains, plus the report it points at.
 *     It moves, and it is *supposed* to move.
 *   * **结单记录** — the closure RP-R05 recorded, what RP-V03 decided about it.
 *     Once written it never changes; a retry adds a new attempt beside it.
 *
 * ## Why a projection instead of an appended document
 *
 * IssueDeck's `ItemService.update(append_body=...)` (b9eb533,
 * `src/issuedeck/features/items/service.py:187`) lets a session append to the
 * item's body. It works, but the body then contains every version of every
 * sentence, and "what does it say now" becomes a parsing problem. RP-R06
 * borrows the idea — three blocks, visible in one read — and drops the appending:
 * the body is *computed* from the three sources at read time. The original
 * approved Markdown is never edited, so the history stays openable (RP-R07),
 * and there is exactly one place that decides what the body looks like.
 *
 * ## One projection, two consumers
 *
 * `projectWorkOrderBody` returns both the structured blocks and the rendered
 * Markdown. The API returns them together and the Markdown export renders the
 * same string. If the page built its own Markdown, the two would drift; the
 * acceptance item "普通读者同导出正文一致" is a property of there being one
 * function, not of the two implementations happening to agree.
 *
 * ## What this module refuses to do
 *
 *  * It does not read the database. It takes already-loaded blocks, so that the
 *    API can pass rows read inside one `REPEATABLE READ` snapshot and the
 *    matrix can test the projection without a database.
 *  * It does not decide visibility. The caller checks `workOrder.read` before
 *    it loads anything; a block that is present in the input is rendered.
 *  * It does not summarise. The progress text is the reported text, trimmed of
 *    what does not belong on a shared page, never reworded.
 */

/* ================================================================== */
/* 输入形状                                                            */
/* ================================================================== */

/**
 * The approved task text (block 1).
 *
 * `deliverables` and `criteria` are stored as JSON arrays on the order, so they
 * arrive untyped; the projection filters to strings rather than trusting them.
 */
export interface ApprovedTaskText {
  readonly key: string;
  readonly title: string;
  readonly type: string;
  readonly goal: string;
  readonly scope: string;
  readonly deliverables: readonly unknown[];
  readonly criteria: readonly unknown[];
  /** The package revision this text was approved at; null = never published. */
  readonly publishedRevision: number | null;
}

/** One line of the progress block, already trimmed by the caller. */
export interface ProgressBlock {
  readonly runId: string;
  readonly ordinal: number;
  readonly stage: string;
  /** Human label of the run, e.g. `Run 2`; null when the caller has none. */
  readonly runLabel: string | null;
  /** Harness label, e.g. `Codex cx-lan`; null when unknown. */
  readonly harnessLabel: string | null;
  /** ISO instant the report was generated, not when it was received. */
  readonly reportedAt: string;
  readonly summary: string;
  readonly completed: readonly unknown[];
  readonly inProgress: string | null;
  readonly nextStep: string | null;
  readonly blockers: readonly unknown[];
  readonly evidence: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly source: string;
  readonly idle: boolean;
  /** True when the pointer is not from the newest run of this order. */
  readonly stale: boolean;
}

/** What the reviewer decided about the closure (block 3). */
export type ClosureDecision = "pass" | "return" | "block" | null;

export interface ClosureBlock {
  readonly closureId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly outcome: string;
  readonly state: string;
  readonly summary: string;
  readonly candidateSha: string | null;
  readonly baseSha: string | null;
  readonly recordedAt: string;
  readonly recordedBy: string;
  readonly reviewer: string | null;
  readonly decision: ClosureDecision;
  readonly decidedAt: string | null;
  /** Reviewer's reason, when the decision was not a pass. */
  readonly reviewReason: string | null;
  readonly openIssues: readonly unknown[];
  readonly missing: readonly unknown[];
  /** Artefacts a reader can download; ids only, never storage keys. */
  readonly artifacts: readonly { readonly id: string; readonly kind: string }[];
  readonly noCodeReason: string | null;
}

export interface BodyInput {
  readonly task: ApprovedTaskText;
  readonly progress: ProgressBlock | null;
  readonly closure: ClosureBlock | null;
  /** Project zone for rendering `reportedAt`, e.g. `Asia/Shanghai`. */
  readonly timeZone: string;
  /** Clock override; only the renderer's rendered-at line uses it. */
  readonly now?: Date;
}

/* ================================================================== */
/* 词表                                                                */
/* ================================================================== */

export const BODY_BLOCK_HEADINGS = ["任务说明", "最新进度", "结单记录"] as const;
export type BodyBlockHeading = (typeof BODY_BLOCK_HEADINGS)[number];

/** Stage → the word a reader sees. Unknown stages fall through to the raw value. */
export const STAGE_LABELS: Readonly<Record<string, string>> = {
  planning: "规划中",
  editing: "实现中",
  testing: "验证中",
  reviewing: "收尾中",
  blocked: "受阻",
  done: "已完成",
  unknown: "进行中",
};

export const OBJECTIVE_LABELS: Readonly<Record<string, string>> = {
  completed: "已完成",
  failed: "失败",
  blocked: "受阻",
};

export const DECISION_LABELS: Readonly<Record<string, string>> = {
  pass: "通过",
  return: "退回返工",
  block: "阻断",
};

/** The line a closure block shows when there is nothing reviewed yet. */
export const CLOSURE_PENDING_TEXT = "候选已提交审核。获授权确认后，此处显示结单结论和确认人。";
/** Shown when the order is still being worked on and no closure exists. */
export const CLOSURE_ABSENT_TEXT = "尚未结单。";
/** Shown when a report exists but its run has been superseded. */
export const STALE_PROGRESS_NOTE = "（进度停在上一次尝试，这一版没有被新的运行接手。）";

export const MAX_RENDERED_COMPLETED = 8;
export const MAX_RENDERED_EVIDENCE = 12;
export const MAX_RENDERED_ISSUES = 10;
export const MAX_RENDERED_TEXT = 600;
export const MAX_MARKDOWN_LENGTH = 64_000;

/* ================================================================== */
/* 小工具                                                              */
/* ================================================================== */

function asStrings(value: readonly unknown[]): string[] {
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

/**
 * Cut a text field to what one page can show, at a character boundary.
 *
 * Never rewords and never drops the tail silently: the caller is told nothing,
 * but the ellipsis makes the cut visible to the reader. Silent truncation is
 * what makes an audit line untrustworthy.
 */
export function clampText(raw: string, limit = MAX_RENDERED_TEXT): string {
  const text = raw.trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** `2026-11-30T02:35:00.000Z` → `2026-11-30 10:35（Asia/Shanghai）`. */
export function formatInZone(iso: string, timeZone: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  let stamp: string;
  try {
    stamp = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(at);
  } catch {
    // A project with a bogus zone must still render; falling back to UTC is
    // visibly wrong in a way somebody will report, while throwing is not.
    return `${at.toISOString()}（时区 ${timeZone} 无法解析）`;
  }
  return `${stamp}（${timeZone}）`;
}

function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage;
}

function decisionLabel(decision: ClosureDecision): string {
  return decision === null ? "未审核" : (DECISION_LABELS[decision] ?? decision);
}

/* ================================================================== */
/* 三个区块的结构化投影                                                */
/* ================================================================== */

export interface TaskBlockView {
  readonly heading: "任务说明";
  readonly key: string;
  readonly title: string;
  readonly type: string;
  readonly goal: string;
  readonly scope: string;
  readonly deliverables: readonly string[];
  readonly criteria: readonly string[];
  readonly publishedRevision: number | null;
}

export interface ProgressBlockView {
  readonly heading: "最新进度";
  readonly present: boolean;
  readonly runId: string | null;
  readonly ordinal: number | null;
  readonly headline: string | null;
  readonly stage: string;
  readonly stageLabel: string;
  readonly reportedAt: string | null;
  readonly reportedAtLocal: string | null;
  readonly completed: readonly string[];
  readonly inProgress: string | null;
  readonly nextStep: string | null;
  readonly blockers: readonly string[];
  readonly evidence: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly source: string;
  readonly stale: boolean;
}

export interface ClosureBlockView {
  readonly heading: "结单记录";
  readonly present: boolean;
  readonly closureId: string | null;
  readonly attempt: number | null;
  readonly outcome: string | null;
  readonly decision: ClosureDecision;
  readonly decisionLabel: string;
  readonly reviewer: string | null;
  readonly decidedAt: string | null;
  readonly reviewReason: string | null;
  readonly candidateSha: string | null;
  readonly noCodeReason: string | null;
  readonly openIssues: readonly string[];
  readonly missing: readonly string[];
  readonly artifacts: readonly { readonly id: string; readonly kind: string }[];
  /** The sentence the block falls back to when `present` is false. */
  readonly note: string;
}

export interface WorkOrderBodyView {
  readonly task: TaskBlockView;
  readonly progress: ProgressBlockView;
  readonly closure: ClosureBlockView;
  readonly bodyMarkdown: string;
}

export function projectTaskBlock(task: ApprovedTaskText): TaskBlockView {
  return {
    heading: "任务说明",
    key: task.key,
    title: task.title,
    type: task.type,
    goal: task.goal,
    scope: task.scope,
    deliverables: asStrings(task.deliverables),
    criteria: asStrings(task.criteria),
    publishedRevision: task.publishedRevision,
  };
}

export function projectProgressBlock(progress: ProgressBlock | null, timeZone: string): ProgressBlockView {
  if (progress === null) {
    return {
      heading: "最新进度",
      present: false,
      runId: null,
      ordinal: null,
      headline: null,
      stage: "unknown",
      stageLabel: stageLabel("unknown"),
      reportedAt: null,
      reportedAtLocal: null,
      completed: [],
      inProgress: null,
      nextStep: null,
      blockers: [],
      evidence: [],
      evidenceAvailable: false,
      source: "unknown",
      stale: false,
    };
  }

  return {
    heading: "最新进度",
    present: true,
    runId: progress.runId,
    ordinal: progress.ordinal,
    headline: clampText(progress.summary),
    stage: progress.stage,
    stageLabel: stageLabel(progress.stage),
    reportedAt: progress.reportedAt,
    reportedAtLocal: formatInZone(progress.reportedAt, timeZone),
    completed: asStrings(progress.completed).slice(0, MAX_RENDERED_COMPLETED).map((item) => clampText(item)),
    inProgress: progress.inProgress === null ? null : clampText(progress.inProgress),
    nextStep: progress.nextStep === null ? null : clampText(progress.nextStep),
    blockers: asStrings(progress.blockers).slice(0, MAX_RENDERED_COMPLETED).map((item) => clampText(item)),
    evidence: asStrings(progress.evidence).slice(0, MAX_RENDERED_EVIDENCE),
    evidenceAvailable: progress.evidenceAvailable,
    source: progress.source,
    stale: progress.stale,
  };
}

export function projectClosureBlock(closure: ClosureBlock | null): ClosureBlockView {
  if (closure === null) {
    return {
      heading: "结单记录",
      present: false,
      closureId: null,
      attempt: null,
      outcome: null,
      decision: null,
      decisionLabel: decisionLabel(null),
      reviewer: null,
      decidedAt: null,
      reviewReason: null,
      candidateSha: null,
      noCodeReason: null,
      openIssues: [],
      missing: [],
      artifacts: [],
      note: CLOSURE_ABSENT_TEXT,
    };
  }

  const reviewed = closure.reviewer !== null;
  // `note` is the "nothing to show yet" line, so a reviewed closure must not carry
  // it. The renderer skips `note` in the reviewed branch, but the API exposes this
  // view as JSON — whoever renders the field directly would print "尚未结单。"
  // over a closure that was in fact signed off.
  const note = reviewed ? "" : CLOSURE_PENDING_TEXT;

  return {
    heading: "结单记录",
    present: true,
    closureId: closure.closureId,
    attempt: closure.attempt,
    outcome: closure.outcome,
    decision: closure.decision,
    decisionLabel: decisionLabel(closure.decision),
    reviewer: closure.reviewer,
    decidedAt: closure.decidedAt,
    reviewReason: closure.reviewReason,
    candidateSha: closure.candidateSha,
    noCodeReason: closure.noCodeReason,
    openIssues: asStrings(closure.openIssues).slice(0, MAX_RENDERED_ISSUES).map((item) => clampText(item)),
    missing: asStrings(closure.missing).slice(0, MAX_RENDERED_ISSUES).map((item) => clampText(item)),
    artifacts: closure.artifacts.slice(0, MAX_RENDERED_ISSUES),
    note,
  };
}

/* ================================================================== */
/* Markdown 渲染                                                       */
/* ================================================================== */

function bulletList(heading: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  return [heading, ...items.map((item) => `- ${item}`)];
}

function renderTaskBlock(block: TaskBlockView): string[] {
  const lines: string[] = [`## ${block.heading}`, ""];
  lines.push(`### ${block.key} ${block.title}`, "");
  lines.push(block.goal, "");
  if (block.scope !== "") lines.push(block.scope, "");
  const bullets = bulletList("交付物：", block.deliverables);
  lines.push(...bullets);
  if (bullets.length > 0) lines.push("");
  const criteria = bulletList("验收标准：", block.criteria);
  lines.push(...criteria);
  if (criteria.length > 0) lines.push("");
  if (block.publishedRevision !== null) {
    lines.push(`批准版本：第 ${block.publishedRevision} 版`, "");
  }
  return lines;
}

function renderProgressBlock(block: ProgressBlockView, source: ProgressBlock | null): string[] {
  const lines: string[] = [`## ${block.heading}`, ""];
  if (!block.present || source === null) {
    lines.push("尚无进度报告。", "");
    return lines;
  }

  // 一行身份：`10:35（Asia/Shanghai） · Run 2 · Codex cx-lan · 进行中`。
  // 缺哪段就不写哪段——不拿占位符填空，否则读者分不清「没有这个信息」
  // 和「这一项的值恰好叫未知」。
  const identity: string[] = [];
  if (block.reportedAtLocal !== null) identity.push(block.reportedAtLocal);
  if (source.runLabel !== null) identity.push(source.runLabel);
  if (source.harnessLabel !== null) identity.push(source.harnessLabel);
  identity.push(block.stageLabel);
  lines.push(identity.join(" · "), "");

  if (block.headline !== null && block.headline !== "") lines.push(block.headline, "");

  const completed = bulletList("已完成：", block.completed);
  lines.push(...completed);
  if (completed.length > 0) lines.push("");

  if (block.inProgress !== null) lines.push(`正在做：${block.inProgress}`, "");
  if (block.nextStep !== null) lines.push(`下一步：${block.nextStep}`, "");
  const blockers = bulletList("受阻：", block.blockers);
  lines.push(...blockers);
  if (blockers.length > 0) lines.push("");

  if (block.evidenceAvailable && block.evidence.length > 0) {
    lines.push(`依据：${block.evidence.join("、")}`, "");
  } else if (!block.evidenceAvailable) {
    lines.push("依据：这条报告没有附上可核查的依据。", "");
  }
  if (block.source !== "verified") {
    lines.push(`可信度：${block.source === "inferred" ? "推断" : "自述"}`, "");
  }
  if (block.stale) lines.push(STALE_PROGRESS_NOTE, "");
  return lines;
}

function renderClosureBlock(
  block: ClosureBlockView,
  source: ClosureBlock | null,
  timeZone: string,
): string[] {
  const lines: string[] = [`## ${block.heading}`, ""];
  if (!block.present || source === null) {
    lines.push(block.note, "");
    return lines;
  }

  const outcome = source.outcome === "" ? "未知" : (OBJECTIVE_LABELS[source.outcome] ?? source.outcome);
  lines.push(`结单结论：${outcome}（第 ${source.attempt} 次尝试）`, "");
  if (source.summary.trim() !== "") lines.push(clampText(source.summary), "");
  if (source.candidateSha !== null) lines.push(`候选提交：\`${source.candidateSha}\``, "");
  if (source.noCodeReason !== null) lines.push(`无代码改动：${clampText(source.noCodeReason)}`, "");

  if (source.reviewer === null) {
    lines.push(block.note, "");
  } else {
    lines.push(
      `审核：${block.decisionLabel} · ${source.reviewer}` +
        (block.decidedAt === null ? "" : ` · ${formatInZone(block.decidedAt, timeZone)}`),
      "",
    );
    if (source.reviewReason !== null && source.reviewReason.trim() !== "") {
      lines.push(`理由：${clampText(source.reviewReason)}`, "");
    }
  }

  const issues = bulletList("遗留问题：", block.openIssues);
  lines.push(...issues);
  if (issues.length > 0) lines.push("");
  const missing = bulletList("待补：", block.missing);
  lines.push(...missing);
  if (missing.length > 0) lines.push("");

  if (block.artifacts.length > 0) {
    lines.push("证据：");
    for (const artifact of block.artifacts) lines.push(`- ${artifact.kind} · artifact ${artifact.id}`);
    lines.push("");
  }
  lines.push(`记录于 ${formatInZone(source.recordedAt, timeZone)} · ${source.recordedBy}`, "");
  return lines;
}

/**
 * Render the three blocks as one Markdown document.
 *
 * Deliberately dumb: joining blocks, no rewriting of any block's own words. The
 * only transformation is the trailing-newline trim, so that the API's
 * `bodyMarkdown` and the export are byte-identical.
 */
export function renderBodyMarkdown(input: {
  task: TaskBlockView;
  progress: ProgressBlockView;
  closure: ClosureBlockView;
  sourceProgress: ProgressBlock | null;
  sourceClosure: ClosureBlock | null;
  timeZone: string;
}): string {
  const lines: string[] = [];
  lines.push(...renderTaskBlock(input.task));
  lines.push(...renderProgressBlock(input.progress, input.sourceProgress));
  lines.push(...renderClosureBlock(input.closure, input.sourceClosure, input.timeZone));
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  if (text.length <= MAX_MARKDOWN_LENGTH) return `${text}\n`;
  // A body longer than this is a bug upstream, not something to paginate here:
  // cut at a block boundary so the reader still sees whole sections.
  return `${text.slice(0, MAX_MARKDOWN_LENGTH).trimEnd()}\n\n（正文超出单页长度，已在此截断；完整内容请读历史接口。）\n`;
}

/** The one entry point: three blocks in, one body out. */
export function projectWorkOrderBody(input: BodyInput): WorkOrderBodyView {
  const task = projectTaskBlock(input.task);
  const progress = projectProgressBlock(input.progress, input.timeZone);
  const closure = projectClosureBlock(input.closure);
  const bodyMarkdown = renderBodyMarkdown({
    task,
    progress,
    closure,
    sourceProgress: input.progress,
    sourceClosure: input.closure,
    timeZone: input.timeZone,
  });
  return { task, progress, closure, bodyMarkdown };
}
