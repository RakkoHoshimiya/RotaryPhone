/**
 * 功能实现卡：批准方案说「打算怎么建」，交付实现说「实际建成了什么」。
 *
 * 这两件事必须在同一页上分栏对读，因为它们回答的是两个不同的问题，而把它们
 * 合成一段文字，恰好是「计划写在 A 库、实际用了 B 库」这类偏差最容易消失的地方。
 *
 * 五条规矩决定了这个组件的形状。
 *
 * 1. **计划栏永远是读得懂的。** 证据缺失、说明为空、候选没核验——交付栏照实说
 *    「待核对」，但计划栏一个字段都不少。人读版验收情境要的就是这一条：即使交付
 *    还没有被核实，写着「打算用 pg 存进度」的那一版方案仍然可以打开、可以引用。
 *
 * 2. **计划位置要带状态。** 方案里列的每一条路径都要在计划栏里就地标出「已交付 /
 *    未执行」。把这条判断挪到别的地方（单独的对照表、或者只在交付栏列实际路径），
 *    读者就得自己拿两张表做减法——而「这一步没做」正是最该被一眼看见的结论。
 *
 * 3. **实际引用按候选 SHA 归属，绝不串台。** 一次交付是一条结单、一个候选；换一个
 *    候选就是另一份事实。所以交付栏里的每条路径、每条说明都挂在它自己的
 *    `candidateSha` 上；目标提交变了，上一版的说明就退到「其他提交」里，绝不会被
 *    当成本次交付的成绩。这条是整张卡最重要的一条：验收时被误标的上一版，比没有
 *    标更糟。
 *
 * 4. **代码段的一行就是一行。** 伪代码进 `<pre>`，不做 Markdown 渲染、不折叠空白、
 *    不转义两次。实现卡里的伪代码是给人照着写代码用的，重排换行等于篡改它。
 *
 * 5. **只给站内链接，且只对所点名的目标。** 卡片自身不拼 URL——它接受可选的
 *    `links`，并且在把任何字符串变成 `href` 之前过一遍 `safeInternalHref`：站内
 *    绝对路径才放行，协议相对地址（`//evil`）与反斜杠一律拒绝。没有 `links` 时
 *    整张卡一个链接都不渲染，纯文本依然完整。
 *
 * 组件本身不取数：`describeImplementationCard` 是一个纯函数，吃
 * `{approved, verified}` 两份已经是接口形状的数据，吐一个视图模型；
 * `<ImplementationCard />` 只负责把这个模型摆成两栏。验收里那些「SHA 变了不能
 * 误标」的判断因此不需要浏览器就能测。
 */
import type { ReactElement, ReactNode } from "react";

import {
  validateImplementationCard,
  type ImplementationCard as ImplementationCardData,
} from "@rotaryphone/contracts/documents/implementation-card";

/* ------------------------------------------------------------------ */
/* 词表                                                                */
/* ------------------------------------------------------------------ */

/** 实现卡在文档修订的 `structured` 里占的键。与 `apps/api` 的写路径同源。 */
export const IMPLEMENTATION_CARD_KEY = "implementationCard";

/** 计划路径与交付事实的关系。 */
export const PATH_STATUSES = ["delivered", "missing", "unplanned"] as const;
export type PathStatus = (typeof PATH_STATUSES)[number];

export const PATH_STATUS_LABELS: Readonly<Record<PathStatus, string>> = {
  delivered: "已交付",
  missing: "未执行",
  unplanned: "计划外",
};

/** 交付栏的两句结论。刻意只有两句：待核对与已核验，没有「大概做了」。 */
export const DELIVERED_VERDICTS = ["verified", "pending"] as const;
export type DeliveredVerdict = (typeof DELIVERED_VERDICTS)[number];

export const DELIVERED_VERDICT_LABELS: Readonly<Record<DeliveredVerdict, string>> = {
  verified: "已核验",
  pending: "待核对",
};

export const NO_APPROVED_TEXT = "这个功能还没有批准过的实施方案。";
export const NO_CARD_TEXT = "这一版方案没有写实现卡：没有库、步骤和计划路径可读。";
export const NO_EVIDENCE_TEXT = "还没有已审核的交付说明：交付栏待核对，计划栏不受影响。";
export const NO_DELIVERY_TEXT = "这个功能还没有任何候选提交被交付。";
export const NO_PLANNED_PATHS_TEXT = "方案没有列出要改的文件。";
export const HISTORICAL_NOTICE = "这是历史提交的读数，不是当前交付。";
export const PENDING_LINK_NOTICE = "这些说明对应的提交还不是本次交付，需要先集成并复测。";
export const NO_CODE_NOTICE = "这一单没有代码改动。";

/** 卡片自己认得的链接位。多一个位置就等于多一处可能拼错的地址。 */
export const LINK_TARGETS = ["document", "workOrder"] as const;
export type LinkTarget = (typeof LINK_TARGETS)[number];

export const MAX_HREF_LENGTH = 2048;

/* ------------------------------------------------------------------ */
/* 站内链接                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把一个字符串变成可以放进 `href` 的站内路径，或者拒绝它。
 *
 * 卡片只接受站内绝对路径（以单个 `/` 开头）。协议相对地址 `//evil.example`
 * 在浏览器里是另一个站点，和 `/` 长得几乎一样，所以单独拦；反斜杠在部分浏览器里
 * 会被当成 `/`，一并拒绝。
 */
export function safeInternalHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "" || value.length > MAX_HREF_LENGTH) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

/* ------------------------------------------------------------------ */
/* 输入                                                                */
/* ------------------------------------------------------------------ */

/** 一份批准过的方案修订（RP-D06 / RP-D08 的形状）。 */
export interface ApprovedCardSource {
  documentId: string;
  /** 批准的那一版修订号。 */
  rev: number;
  sha256: string;
  title?: string;
  /** 该修订的 `structured`；实现卡在 `structured.implementationCard` 里。 */
  structured: unknown;
}

/** RP-D09 读数里的计划侧，原样透传。 */
export interface ApprovingSide {
  /** `FeatureImplementationEvidence.plan`，没有就是 null。 */
  card?: ApprovedCardSource | null;
}

/** RP-R08 的说明块：库、步骤、入口、偏差。 */
export interface ImplementationSummaryShape {
  libraries?: unknown;
  steps?: unknown;
  entryPaths?: unknown;
  deviations?: unknown;
}

/** 一条已审核的结单（RP-D09 的 `ImplementationEvidenceEntry`）。 */
export interface DeliveredEvidenceInput {
  closureId: string;
  candidateSha: string | null;
  implementationSummary: unknown;
  observedPaths?: readonly string[];
  claimedPaths?: readonly string[];
  noCodeReason?: string | null;
  paths?: {
    planned: readonly string[];
    actual: readonly string[];
    matched: readonly string[];
    missing: readonly string[];
    unplanned: readonly string[];
  } | null;
  reviewer?: string | null;
  decision?: string | null;
  decidedAt?: string | null;
  recordedAt?: string;
  packageRevision?: number | null;
}

/** RP-D09 的一条来源。 */
export interface DeliveredSourceInput {
  workOrderId: string;
  workOrderKey: string;
  workOrderType?: string;
  orderState?: string;
  candidateSha: string | null;
  link?: string;
  evidence: DeliveredEvidenceInput | null;
}

/** RP-D09 的整份读数（`FeatureImplementationEvidence` 的可见子集）。 */
export interface VerifiedEvidenceInput {
  schema?: number;
  deliverySha?: string | null;
  requestedCandidate?: string | null;
  targetSha?: string | null;
  verified?: boolean;
  historical?: boolean;
  sources?: readonly DeliveredSourceInput[];
}

export interface ImplementationCardInput {
  approved: ApprovedCardSource | null;
  verified: VerifiedEvidenceInput | null;
}

/* ------------------------------------------------------------------ */
/* 视图模型                                                            */
/* ------------------------------------------------------------------ */

export interface PlannedPathRow {
  path: string;
  status: PathStatus;
  /** 这条判断依据哪个候选；未执行时为 null。 */
  candidateSha: string | null;
  /** 决定性的一句话：为什么它是这个状态。 */
  note: string;
}

export interface PlannedLibraryRow {
  name: string;
  purpose: string;
  /** 交付说明里也提到了同一个库（按名字不区分大小写比较）。 */
  delivered: boolean;
}

export interface DeliveredSourceView {
  workOrderId: string;
  workOrderKey: string;
  candidateSha: string | null;
  /** 这份说明是不是本次目标提交的。 */
  current: boolean;
  /** 未审核、待集成、历史……原样保留接口给的 `link`。 */
  link: string;
  /** 审核人。没有已审核结单时是 undefined，不是 null——「没这回事」和「没值」要分得开。 */
  reviewer: string | null | undefined;
  decidedAt: string | null | undefined;
  /** 说明正文拆出来的四块。 */
  libraries: readonly PlannedLibraryRow[];
  steps: readonly string[];
  entryPaths: readonly string[];
  deviations: readonly string[];
  observedPaths: readonly string[];
  note: string | null;
}

export interface ApprovedView {
  present: boolean;
  documentId: string | null;
  rev: number | null;
  sha256: string | null;
  title: string | null;
  summary: string | null;
  libraries: readonly PlannedLibraryRow[];
  libraryRationale: string | null;
  flow: readonly string[];
  pseudocode: string | null;
  plannedPaths: readonly PlannedPathRow[];
  tests: readonly string[];
  rollback: string | null;
  risks: readonly string[];
  /** 卡存在但校验不过时的逐字段问题。卡合法时为空对象。 */
  errors: Readonly<Record<string, string>>;
  /** 计划栏为空时的解释，`present` 为 true 时是 null。 */
  emptyText: string | null;
}

export interface DeliveredView {
  present: boolean;
  verdict: DeliveredVerdict;
  verdictLabel: string;
  candidateSha: string | null;
  deliverySha: string | null;
  historical: boolean;
  summary: ImplementationSummaryShape | null;
  libraries: readonly PlannedLibraryRow[];
  steps: readonly string[];
  entryPaths: readonly string[];
  deviations: readonly string[];
  /** 本次交付的实际路径（按候选归属）。 */
  actualPaths: readonly string[];
  /** 目标提交之外那些来源，单独列，绝不参与本卡的路径判断。 */
  otherSources: readonly DeliveredSourceView[];
  /** 本次目标提交的来源。 */
  sources: readonly DeliveredSourceView[];
  note: string | null;
}

export interface ImplementationCardView {
  approved: ApprovedView;
  delivered: DeliveredView;
  /** 计划说改、实际没改。 */
  missingPaths: readonly string[];
  /** 实际改了、计划没写。 */
  unplannedPaths: readonly string[];
  /** 计划里一条都没交付。 */
  nothingDelivered: boolean;
  /** 计划与实际完全吻合（且至少一条路径）。 */
  fullyDelivered: boolean;
  /** 给人看的一句话小结，`null` 表示没有可说的。 */
  headline: string | null;
}

/* ------------------------------------------------------------------ */
/* 取值助手                                                            */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function asList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = asText(item);
    if (text === null) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 把「库」那一项读成 `{name, purpose}`。
 *
 * 结单说明允许写裸字符串（老记录里就是这么存的），卡片照读：名字取字符串本身，
 * 理由留空。宁可让一行没有理由，也不要把那条库悄悄丢掉。
 */
function asLibraries(value: unknown): { name: string; purpose: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { name: string; purpose: string }[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string") {
      const name = item.trim();
      if (name === "" || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      out.push({ name, purpose: "" });
      continue;
    }
    const record = asRecord(item);
    if (record === null) continue;
    const name = asText(record.name) ?? asText(record.library) ?? asText(record.title);
    if (name === null || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, purpose: asText(record.purpose) ?? asText(record.reason) ?? "" });
  }
  return out;
}

/** 伪代码只做一件事：把 CRLF 统一成 LF。别的都不动——换行就是代码的一部分。 */
export function normalisePseudocode(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

/** 一个 40 位 SHA 给人看的前 8 位。整串太长，页面上要短的，但数据里必须是整串。 */
export function shortSha(sha: string | null | undefined): string {
  if (typeof sha !== "string" || sha === "") return "—";
  return sha.length > 12 ? sha.slice(0, 8) : sha;
}

/* ------------------------------------------------------------------ */
/* 计划栏                                                              */
/* ------------------------------------------------------------------ */

function readApproved(source: ApprovedCardSource | null): {
  view: Omit<ApprovedView, "plannedPaths">;
  card: ImplementationCardData | null;
} {
  if (source === null) {
    return {
      card: null,
      view: {
        present: false,
        documentId: null,
        rev: null,
        sha256: null,
        title: null,
        summary: null,
        libraries: [],
        libraryRationale: null,
        flow: [],
        pseudocode: null,
        tests: [],
        rollback: null,
        risks: [],
        errors: {},
        emptyText: NO_APPROVED_TEXT,
      },
    };
  }

  const structured = asRecord(source.structured);
  const rawCard = structured === null ? undefined : structured[IMPLEMENTATION_CARD_KEY];
  const { card, errors } = validateImplementationCard(rawCard);

  const base = {
    present: true,
    documentId: source.documentId,
    rev: source.rev,
    sha256: source.sha256,
    title: source.title ?? null,
    errors,
  } as const;

  if (card === null) {
    // 卡存在但校验不过：把逐字段问题交出去，而不是假装「没有卡」——
    // 「方案里那张卡写坏了」与「方案根本没写卡」是两种要不同人处理的状况。
    const looksMissing = rawCard === undefined || rawCard === null;
    return {
      card: null,
      view: {
        ...base,
        summary: null,
        libraries: [],
        libraryRationale: null,
        flow: [],
        pseudocode: null,
        tests: [],
        rollback: null,
        risks: [],
        emptyText: looksMissing ? NO_CARD_TEXT : "这一版方案里的实现卡不合法，逐项问题见下。",
      },
    };
  }

  return {
    card,
    view: {
      ...base,
      errors: {},
      summary: card.summary ?? null,
      libraries: card.libraries.map((library) => ({ name: library.name, purpose: library.purpose, delivered: false })),
      libraryRationale: card.libraryRationale ?? null,
      flow: [...card.flow],
      // `<pre>` 里的换行就是代码的换行：只统一 CRLF，其余原样。
      pseudocode: normalisePseudocode(card.pseudocode),
      tests: [...(card.tests ?? [])],
      rollback: card.rollback ?? null,
      risks: [...(card.risks ?? [])],
      emptyText: null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 交付栏                                                              */
/* ------------------------------------------------------------------ */

function readSummary(raw: unknown): ImplementationSummaryShape {
  const record = asRecord(raw);
  if (record === null) return {};
  return {
    libraries: record.libraries,
    steps: record.steps,
    entryPaths: record.entryPaths,
    deviations: record.deviations,
  };
}

function toSourceView(source: DeliveredSourceInput, current: boolean, targetSha: string | null): DeliveredSourceView {
  const evidence = source.evidence;
  const summary = readSummary(evidence?.implementationSummary);
  const note =
    evidence === null
      ? "这张工单还没有已审核的结单"
      : asText(evidence.noCodeReason) !== null
        ? `${NO_CODE_NOTICE}（${asText(evidence.noCodeReason)}）`
        : !current && evidence.candidateSha !== null
          ? `这条说明属于提交 ${shortSha(evidence.candidateSha)}，不是本次目标${targetSha === null ? "" : ` ${shortSha(targetSha)}`}`
          : null;

  return {
    workOrderId: source.workOrderId,
    workOrderKey: source.workOrderKey,
    candidateSha: evidence?.candidateSha ?? source.candidateSha,
    current,
    link: source.link ?? (evidence === null ? "unverified" : current ? "current" : "pending-link"),
    reviewer: evidence?.reviewer ?? null,
    decidedAt: evidence?.decidedAt ?? null,
    libraries: asLibraries(summary.libraries).map((library) => ({ ...library, delivered: true })),
    steps: asList(summary.steps),
    entryPaths: asList(summary.entryPaths),
    deviations: asList(summary.deviations),
    observedPaths: [...(evidence?.observedPaths ?? [])],
    note,
  };
}

function readDelivered(verified: VerifiedEvidenceInput | null): {
  view: Omit<DeliveredView, "libraries" | "steps" | "entryPaths" | "deviations" | "actualPaths"> & {
    currentSources: readonly DeliveredSourceView[];
  };
} {
  if (verified === null) {
    return {
      view: {
        present: false,
        verdict: "pending",
        verdictLabel: DELIVERED_VERDICT_LABELS.pending,
        candidateSha: null,
        deliverySha: null,
        historical: false,
        summary: null,
        otherSources: [],
        sources: [],
        note: NO_EVIDENCE_TEXT,
        currentSources: [],
      },
    };
  }

  const targetSha = verified.targetSha ?? verified.deliverySha ?? null;
  const deliverySha = verified.deliverySha ?? null;
  const historical = verified.historical === true || (targetSha !== null && deliverySha !== null && targetSha !== deliverySha);

  const sources = (verified.sources ?? []).map((source) =>
    toSourceView(source, targetSha !== null && (source.evidence?.candidateSha ?? null) === targetSha, targetSha),
  );
  const currentSources = sources.filter((source) => source.current);
  const otherSources = sources.filter((source) => !source.current);

  const verifiedNow = verified.verified === true && currentSources.some((source) => source.reviewer !== null);

  const note =
    targetSha === null
      ? NO_DELIVERY_TEXT
      : historical
        ? `${HISTORICAL_NOTICE}当前交付是 ${shortSha(deliverySha)}。`
        : !verifiedNow
          ? NO_EVIDENCE_TEXT
          : otherSources.length > 0
            ? PENDING_LINK_NOTICE
            : null;

  return {
    view: {
      present: true,
      verdict: verifiedNow ? "verified" : "pending",
      verdictLabel: DELIVERED_VERDICT_LABELS[verifiedNow ? "verified" : "pending"],
      candidateSha: targetSha,
      deliverySha,
      historical,
      summary: null,
      otherSources,
      sources: currentSources,
      note,
      currentSources,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 合并                                                                */
/* ------------------------------------------------------------------ */

/**
 * 计划里的每一条路径现在是什么状态。
 *
 * 判断只认「本次目标提交」的那些来源：其他提交的 `matched` 不允许把这条路径标记成
 * 已交付。这正是「验证 SHA 变更不误标上一版」那句话的实现位置。
 */
function mergePaths(
  planned: readonly string[],
  currentSources: readonly DeliveredSourceView[],
  verified: VerifiedEvidenceInput | null,
): PlannedPathRow[] {
  // 先收集每条路径在本次目标提交上到底有没有被观测到。
  // 注意 `missing` 也是「结单说过话」的一种：它说的是这条计划路径没被改，
  // 所以它带状态进来，而不是被当成命中。
  const seen = new Map<string, { status: "delivered" | "missing"; candidateSha: string; note: string }>();
  if (verified !== null) {
    const target = verified.targetSha ?? verified.deliverySha ?? null;
    for (const source of verified.sources ?? []) {
      const evidence = source.evidence;
      if (evidence === null) continue;
      if (target !== null && evidence.candidateSha !== target) continue;
      const paths = evidence.paths;
      if (paths === null || paths === undefined) continue;
      const label = source.workOrderKey;
      for (const path of paths.matched) {
        if (!seen.has(path)) {
          seen.set(path, {
            status: "delivered",
            candidateSha: evidence.candidateSha ?? "—",
            note: `${label} 的结单观测到了这个文件`,
          });
        }
      }
      for (const path of paths.missing) {
        if (!seen.has(path)) {
          seen.set(path, {
            status: "missing",
            candidateSha: evidence.candidateSha ?? "—",
            note: `${label} 的结单说这条没改`,
          });
        }
      }
    }
  }

  return planned.map((path) => {
    const hit = seen.get(path);
    if (hit === undefined) {
      return {
        path,
        status: "missing" as const,
        candidateSha: null,
        note: currentSources.length === 0 ? "还没有可核对的交付" : "交付说明里没有这条路径",
      };
    }
    return {
      path,
      status: hit.status,
      candidateSha: hit.candidateSha,
      note: hit.note,
    };
  });
}

function collectUnplanned(verified: VerifiedEvidenceInput | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const target = verified === null ? null : (verified.targetSha ?? verified.deliverySha ?? null);
  for (const source of verified?.sources ?? []) {
    const evidence = source.evidence;
    if (evidence?.paths === null || evidence?.paths === undefined) continue;
    if (target !== null && evidence.candidateSha !== target) continue;
    for (const path of evidence.paths.unplanned) {
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

/**
 * 把两份输入摊成一张卡的读数。
 *
 * 纯函数：没有副作用、没有取数、没有时间。同样的输入永远得到同样的输出——这样
 * 「SHA 变了会不会误标」这种问题才能用一行断言回答。
 */
export function describeImplementationCard(input: ImplementationCardInput): ImplementationCardView {
  const read = readApproved(input.approved);
  const delivered = readDelivered(input.verified);
  const currentSources = delivered.view.currentSources;

  const plannedPaths = mergePaths(
    read.card === null ? [] : read.card.plannedPaths,
    currentSources,
    input.verified,
  );

  // 交付栏的四块说明：把本次目标提交的所有来源按顺序拼起来，重复项只留一次。
  const libraries: PlannedLibraryRow[] = [];
  const steps: string[] = [];
  const entryPaths: string[] = [];
  const deviations: string[] = [];
  const actualPaths: string[] = [];
  const seenLibrary = new Set<string>();
  const seenStep = new Set<string>();
  const seenEntry = new Set<string>();
  const seenDeviation = new Set<string>();
  const seenActual = new Set<string>();

  for (const source of currentSources) {
    for (const library of source.libraries) {
      const key = library.name.toLowerCase();
      if (seenLibrary.has(key)) continue;
      seenLibrary.add(key);
      libraries.push({ name: library.name, purpose: library.purpose, delivered: true });
    }
    for (const step of source.steps) {
      if (seenStep.has(step)) continue;
      seenStep.add(step);
      steps.push(step);
    }
    for (const entry of source.entryPaths) {
      if (seenEntry.has(entry)) continue;
      seenEntry.add(entry);
      entryPaths.push(entry);
    }
    for (const deviation of source.deviations) {
      if (seenDeviation.has(deviation)) continue;
      seenDeviation.add(deviation);
      deviations.push(deviation);
    }
    for (const path of source.observedPaths) {
      if (seenActual.has(path)) continue;
      seenActual.add(path);
      actualPaths.push(path);
    }
  }

  // 计划里的库在交付说明里出现过没有——「说好用 pg，最后用了 sqlite」要能看见。
  const deliveredLibraryNames = new Set(libraries.map((library) => library.name.toLowerCase()));
  const approvedLibraries = read.view.libraries.map((library) => ({
    ...library,
    delivered: deliveredLibraryNames.has(library.name.toLowerCase()),
  }));

  const missingPaths = plannedPaths.filter((row) => row.status === "missing").map((row) => row.path);
  const unplannedPaths = collectUnplanned(input.verified);
  const nothingDelivered = plannedPaths.length > 0 && missingPaths.length === plannedPaths.length && currentSources.length === 0;
  const fullyDelivered = plannedPaths.length > 0 && missingPaths.length === 0 && unplannedPaths.length === 0;

  return {
    approved: { ...read.view, libraries: approvedLibraries, plannedPaths },
    delivered: {
      ...delivered.view,
      libraries,
      steps,
      entryPaths,
      deviations,
      actualPaths,
    },
    missingPaths,
    unplannedPaths,
    nothingDelivered,
    fullyDelivered,
    headline: headlineFor({
      hasPlan: read.view.present,
      deliveredCount: plannedPaths.filter((row) => row.status === "delivered").length,
      plannedCount: plannedPaths.length,
      missingCount: missingPaths.length,
      unplannedCount: unplannedPaths.length,
      verdict: delivered.view.verdict,
      historical: delivered.view.historical,
    }),
  };
}

function headlineFor(input: {
  hasPlan: boolean;
  deliveredCount: number;
  plannedCount: number;
  missingCount: number;
  unplannedCount: number;
  verdict: DeliveredVerdict;
  historical: boolean;
}): string | null {
  if (!input.hasPlan) return null;
  if (input.plannedCount === 0) return NO_PLANNED_PATHS_TEXT;
  const head = `${input.deliveredCount}/${input.plannedCount} 个计划文件已交付`;
  const extras: string[] = [];
  if (input.missingCount > 0) extras.push(`${input.missingCount} 个未执行`);
  if (input.unplannedCount > 0) extras.push(`${input.unplannedCount} 个计划外改动`);
  const tail = extras.length === 0 ? "" : `，${extras.join("，")}`;
  const marks: string[] = [];
  if (input.historical) marks.push(HISTORICAL_NOTICE);
  else if (input.verdict === "pending") marks.push(DELIVERED_VERDICT_LABELS.pending);
  const suffix = marks.length === 0 ? "" : `（${marks.join("；")}）`;
  return `${head}${tail}${suffix}`;
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

export interface ImplementationCardLinks {
  document?: (ref: { documentId: string; rev: number }) => string | null | undefined;
  workOrder?: (ref: { workOrderId: string }) => string | null | undefined;
}

export interface ImplementationCardProps {
  approved: ApprovedCardSource | null;
  verified: VerifiedEvidenceInput | null;
  /** 可选的站内链接构造器。不给就整张卡一个链接都没有。 */
  links?: ImplementationCardLinks;
}

function maybeLink(
  href: string | null | undefined,
  label: ReactNode,
  testId: string,
): ReactElement {
  const safe = safeInternalHref(href);
  if (safe === null) return <span data-testid={testId}>{label}</span>;
  return (
    <a data-testid={testId} href={safe}>
      {label}
    </a>
  );
}

function Badge({ status }: { status: PathStatus }): ReactElement {
  return (
    <span
      className={`impl-card-badge impl-card-badge-${status}`}
      data-testid="impl-card-path-status"
      data-status={status}
    >
      {PATH_STATUS_LABELS[status]}
    </span>
  );
}

function PathList({ rows, empty }: { rows: readonly PlannedPathRow[]; empty: string }): ReactElement {
  if (rows.length === 0) {
    return (
      <p className="impl-card-empty" data-testid="impl-card-paths-empty">
        {empty}
      </p>
    );
  }
  return (
    <ul className="impl-card-paths" data-testid="impl-card-planned-paths">
      {rows.map((row) => (
        <li key={row.path} data-testid="impl-card-planned-path" data-path={row.path} data-status={row.status}>
          <code>{row.path}</code>
          <Badge status={row.status} />
          <span className="impl-card-path-note">{row.note}</span>
        </li>
      ))}
    </ul>
  );
}

function StringList({ items, testId }: { items: readonly string[]; testId: string }): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <ul data-testid={testId}>
      {items.map((item) => (
        <li key={item} style={{ whiteSpace: "pre-wrap" }}>
          {item}
        </li>
      ))}
    </ul>
  );
}

/** 批准方案那一栏。 */
function ApprovedColumn({
  view,
  links,
}: {
  view: ApprovedView;
  links?: ImplementationCardLinks;
}): ReactElement {
  if (!view.present) {
    return (
      <section className="impl-card-column" data-testid="impl-card-plan">
        <h3>批准方案</h3>
        <p data-testid="impl-card-plan-empty">{view.emptyText}</p>
      </section>
    );
  }

  const errors = Object.entries(view.errors);

  return (
    <section className="impl-card-column" data-testid="impl-card-plan">
      <h3>
        批准方案
        {view.rev === null ? null : <span data-testid="impl-card-plan-rev"> v{view.rev}</span>}
      </h3>
      <p className="impl-card-meta" data-testid="impl-card-plan-source">
        文档{" "}
        {maybeLink(
          links?.document?.({ documentId: view.documentId ?? "", rev: view.rev ?? 0 }),
          view.title ?? view.documentId ?? "",
          "impl-card-plan-document-link",
        )}
        {view.sha256 === null ? null : <span data-testid="impl-card-plan-sha"> · {shortSha(view.sha256)}</span>}
      </p>

      {view.emptyText === null ? null : <p data-testid="impl-card-plan-empty">{view.emptyText}</p>}

      {errors.length === 0 ? null : (
        <ul className="impl-card-errors" data-testid="impl-card-errors">
          {errors.map(([field, message]) => (
            <li key={field} data-field={field}>
              {field}：{message}
            </li>
          ))}
        </ul>
      )}

      {view.summary === null ? null : (
        <p className="impl-card-summary" data-testid="impl-card-summary">
          {view.summary}
        </p>
      )}

      {view.libraries.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>库与理由</h4>
          <ul data-testid="impl-card-libraries">
            {view.libraries.map((library) => (
              <li key={library.name} data-library={library.name} data-delivered={library.delivered ? "yes" : "no"}>
                <strong>{library.name}</strong>
                <span className="impl-card-library-purpose">{library.purpose}</span>
                {library.delivered ? null : (
                  <span className="impl-card-library-gap" data-testid="impl-card-library-gap">
                    交付说明未提到
                  </span>
                )}
              </li>
            ))}
          </ul>
          {view.libraryRationale === null ? null : (
            <p className="impl-card-rationale" data-testid="impl-card-rationale" style={{ whiteSpace: "pre-wrap" }}>
              {view.libraryRationale}
            </p>
          )}
        </div>
      )}

      {view.flow.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>流程</h4>
          <ol data-testid="impl-card-flow">
            {view.flow.map((step, index) => (
              <li key={`${index}-${step}`} style={{ whiteSpace: "pre-wrap" }}>
                {step}
              </li>
            ))}
          </ol>
        </div>
      )}

      {view.pseudocode === null ? null : (
        <div className="impl-card-block">
          <h4>伪代码</h4>
          <pre className="impl-card-pseudocode" data-testid="impl-card-pseudocode">
            {view.pseudocode}
          </pre>
        </div>
      )}

      <div className="impl-card-block">
        <h4>计划位置</h4>
        <PathList rows={view.plannedPaths} empty={NO_PLANNED_PATHS_TEXT} />
      </div>

      {view.tests.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>计划验证</h4>
          <StringList items={view.tests} testId="impl-card-tests" />
        </div>
      )}

      {view.rollback === null ? null : (
        <div className="impl-card-block">
          <h4>回滚</h4>
          <p data-testid="impl-card-rollback" style={{ whiteSpace: "pre-wrap" }}>
            {view.rollback}
          </p>
        </div>
      )}

      {view.risks.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>风险</h4>
          <StringList items={view.risks} testId="impl-card-risks" />
        </div>
      )}
    </section>
  );
}

/** 已交付实现那一栏。 */
function DeliveredColumn({
  view,
  unplanned,
  links,
}: {
  view: DeliveredView;
  unplanned: readonly string[];
  links?: ImplementationCardLinks;
}): ReactElement {
  return (
    <section className="impl-card-column" data-testid="impl-card-delivered">
      <h3>
        已交付实现
        <span
          className={`impl-card-verdict impl-card-verdict-${view.verdict}`}
          data-testid="impl-card-verdict"
          data-verdict={view.verdict}
        >
          {view.verdictLabel}
        </span>
      </h3>

      <p className="impl-card-meta" data-testid="impl-card-candidate">
        候选 <code>{shortSha(view.candidateSha)}</code>
        {view.historical ? <span data-testid="impl-card-historical">（历史）</span> : null}
      </p>

      {view.note === null ? null : (
        <p className="impl-card-note" data-testid="impl-card-delivered-note">
          {view.note}
        </p>
      )}

      {view.sources.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>来源</h4>
          <ul data-testid="impl-card-sources">
            {view.sources.map((source) => (
              <li key={`${source.workOrderId}-${source.candidateSha ?? "none"}`} data-testid="impl-card-source">
                {maybeLink(
                  links?.workOrder?.({ workOrderId: source.workOrderId }),
                  source.workOrderKey,
                  "impl-card-work-order-link",
                )}
                {source.reviewer === null ? (
                  <span data-testid="impl-card-source-reviewer"> · 未审核</span>
                ) : (
                  <span data-testid="impl-card-source-reviewer"> · 审阅 {source.reviewer}</span>
                )}
                {source.decidedAt === null ? null : <span> · {source.decidedAt}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {view.libraries.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>实际使用的库</h4>
          <ul data-testid="impl-card-delivered-libraries">
            {view.libraries.map((library) => (
              <li key={library.name} data-library={library.name}>
                <strong>{library.name}</strong>
                {library.purpose === "" ? null : <span className="impl-card-library-purpose">{library.purpose}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {view.steps.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>实现步骤</h4>
          <StringList items={view.steps} testId="impl-card-steps" />
        </div>
      )}

      {view.entryPaths.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>实现入口</h4>
          <StringList items={view.entryPaths} testId="impl-card-entry-paths" />
        </div>
      )}

      {view.actualPaths.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>
            实际改动
            <span data-testid="impl-card-actual-sha"> · 按候选 {shortSha(view.candidateSha)}</span>
          </h4>
          <ul data-testid="impl-card-actual-paths">
            {view.actualPaths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </div>
      )}

      {unplanned.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>计划外改动</h4>
          <ul data-testid="impl-card-unplanned">
            {unplanned.map((path) => (
              <li key={path}>
                <code>{path}</code>
                <Badge status="unplanned" />
              </li>
            ))}
          </ul>
        </div>
      )}

      {view.deviations.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>与方案的偏差</h4>
          <StringList items={view.deviations} testId="impl-card-deviations" />
        </div>
      )}

      {view.otherSources.length === 0 ? null : (
        <div className="impl-card-block">
          <h4>其他提交的说明</h4>
          <ul data-testid="impl-card-other-sources">
            {view.otherSources.map((source) => (
              <li key={`${source.workOrderId}-${source.candidateSha ?? "none"}`} data-testid="impl-card-other-source">
                <span>
                  {source.workOrderKey} · 候选 <code>{shortSha(source.candidateSha)}</code>
                </span>
                {source.note === null ? null : <span className="impl-card-path-note"> · {source.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * 功能页上的实现卡：左边批准方案、右边已交付实现，同一份读数。
 *
 * 组件不取数、不判断对错、不写任何东西——它只把 `describeImplementationCard`
 * 的结论摆出来。所有「该不该认为已交付」的判断都在那个纯函数里，因此可以在
 * 没有浏览器的测试里逐条钉住。
 */
export function ImplementationCard({ approved, verified, links }: ImplementationCardProps): ReactElement {
  const view = describeImplementationCard({ approved, verified });

  return (
    <div className="impl-card" data-testid="impl-card">
      {view.headline === null ? null : (
        <p className="impl-card-headline" data-testid="impl-card-headline">
          {view.headline}
        </p>
      )}
      <div className="impl-card-columns">
        <ApprovedColumn view={view.approved} links={links} />
        <DeliveredColumn view={view.delivered} unplanned={view.unplannedPaths} links={links} />
      </div>
    </div>
  );
}
