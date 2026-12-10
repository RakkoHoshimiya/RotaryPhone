import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import {
  assertTransition,
  IllegalTransitionError,
  type WorkOrderState,
} from "@rotaryphone/domain";

import { apiError, ApiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import type { WorkOrderType } from "../work-orders/draft.ts";
import type { ClosureReport } from "../reporting/finalize.ts";
import {
  latestVerifiedCandidate,
  type CandidateEvidenceRecord,
} from "./candidate-evidence.ts";
import {
  latestValidationForCandidate,
  type LatestValidation,
} from "./validation-receive.ts";

/**
 * RP-V03 · 审核工单交付与测试结果。
 *
 * ## 一次审核到底是什么
 *
 * 它是人对着一份具体证据做出的判断。这个模块能保证的只有「判断是对着哪份
 * 证据做的」以及「这份证据够不够格进这一步」；判断本身来自人。所以这里的
 * 每条检查都要能回答「我在检查谁说的哪句话」，而不是「我猜他想表达什么」。
 *
 * 四条规则决定了整个模块的形状：
 *
 * 1. **门是四扇，不是一扇。** design / development / test / acceptance 各看
 *    各的东西：设计单看标准可不可测，开发单看候选与路径证据，测试单看独立
 *    验证记录，验收单看同一候选的签署。把它们合成一句「都有了吧」的检查，
 *    结果是每一道门都比它应该的更松——设计单会因为没有候选而被判「不通过」，
 *    开发单会因为没人签字而卡住。
 *
 * 2. **证据必须指名道姓。** 请求带 `closureId` 与 `evidenceHash`，两者都要与
 *    库里那条结单对得上。不带这两个字段的审核等于「审了最新那份」，而在审核
 *    期间又产生新结单时，「最新那份」已经不是审核人打开的那份了。所以版本与
 *    哈希都是必需的，不是可选的优化。
 *
 * 3. **机器只否决，不批准。** `blockers` 非空时不许判通过；`blockers` 为空时
 *    也不自动通过。把「没有发现问题」当成「同意」，等于让检查清单替代审核人。
 *    这个不对称是刻意的，也写在库约束里（`delivery_reviews_pass_has_no_blockers`）。
 *
 * 4. **签署走注入端口。** 验收单的 done 需要 RP-V07 对同一候选的签署，而签署
 *    表在 RP-V07 才出现。这里不 import 一个还不存在的模块、也不猜它的形状，
 *    而是声明一个 `SignatureLookup` 端口，由装配方注入。没有注入时验收单只能
 *    退回或挂起——不能通过。这一点比「先放行、以后再收紧」安全得多：忘了接线
 *    的代价是「验收卡住」，而不是「没人签字的验收悄悄通过了」。
 *
 * ## 与相邻工单的边界
 *
 * - RP-R05 交出结单（`closure_reports`）。这里只读，不改。
 * - RP-V01 交出候选证据（`project_events` 上的 `candidate.evidence_verified`）。
 *   开发单的「候选可还原」看它。
 * - RP-V04 交出验证记录（`run_validation_runs`）。测试单的「通过了」只认它。
 *   runner 的自述、仓库自测的绿、PR 上的勾都不算。
 * - RP-V07 交出签署。这里通过端口问它，从不自己写签署。
 */

/** 审核需要 `workOrder.review`：与写工单分开，作者不能批准自己的稿子。 */
export const REVIEW_PERMISSION = "workOrder.review" as const;

/** 读审核记录只要项目内只读。 */
export const REVIEW_READ_PERMISSION = "workOrder.read" as const;

/** 人做的判断。服务身份不能代签，这在 `HUMAN_ONLY_PERMISSIONS` 里也有。 */
export const REVIEWER_KIND = "human" as const;

/** 三种判断。没有第四种：说不清楚的东西要么退回要么挂起。 */
export const REVIEW_DECISIONS = ["pass", "return", "block"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/** 判定到状态机事件的映射。库里也有同样的约束钉住落点。 */
export const DECISION_EVENTS = {
  pass: "approve",
  return: "rework",
  block: "reject",
} as const satisfies Record<ReviewDecision, "approve" | "rework" | "reject">;

/** 判定到落点。与 `DECISION_EVENTS` 走状态机得到的结果必须一致。 */
export const DECISION_TARGETS = {
  pass: "done",
  return: "ready",
  block: "blocked",
} as const satisfies Record<ReviewDecision, WorkOrderState>;

/**
 * 门判定出来的问题。
 *
 * `code` 是给程序和测试看的稳定标识，`detail` 是给人的一句话。两者都要有：
 * 只有 code 的报错读起来像错误码表，只有 detail 的报错没法写断言。
 */
export const REVIEW_BLOCKERS = [
  // 证据本身
  "closure-hash-mismatch", // 声明的 evidenceHash 与库里的不符
  "closure-not-reviewable", // 结单不是 review 态（诊断/失败）
  "closure-failed", // 运行自报失败
  "no-work-order-revision", // 工单没有已发布的方案版本
  "stale-order-version", // 审的是旧版本，判断的前提已经被改过了
  // 设计门
  "criteria-missing", // 交付标准为空
  // 开发门
  "candidate-missing", // 有代码改动却没有候选提交
  "evidence-unverified", // 候选没有被 V01 校验通过
  "paths-missing", // 没有可核对的路径证据
  "implementation-summary-missing", // 没有 R08 的实现说明
  "open-issues", // 结单里还有未解决的遗留项
  "result-missing", // 结单缺 result.json 的必填项
  // 测试门
  "validation-missing", // 这个候选没有任何验证记录
  "validation-failed", // 最近一次验证是失败/错误/超时/拒绝
  "validation-uncovered", // 必选标准没被覆盖
  "validation-stale", // 验证记录针对的是别的候选
  // 验收门
  "signature-missing", // 没有签署端口，或端口说没有签署
  "signature-candidate-mismatch", // 签署针对的是另一个候选
  "signature-revoked", // 签署被撤销
  "signature-rejected", // 签的是「退回」，不是「通过」
] as const;
export type ReviewBlockerCode = (typeof REVIEW_BLOCKERS)[number];

/**
 * 不否决、但审核人该看见的事。
 *
 * 与 `blockers` 的区别是「谁做决定」：阻塞项是机器替人否决，观察项是把事实
 * 摆出来让人决定。混在一起会让「改了没声明的文件」自动变成拒绝，而那其实
 * 常常是一个合理的实现选择。
 */
export const REVIEW_FINDINGS = [
  "observed-only-paths", // 实际改了但没声明的文件
  "claimed-only-paths", // 声明了但没改的文件
  "no-code-change", // 这一轮没有产生提交（设计/文档类常见）
  "validation-auxiliary-only", // 只有仓库自测的绿，没有独立验证
] as const;
export type ReviewFindingCode = (typeof REVIEW_FINDINGS)[number];

export const MAX_REVIEW_REASON_LENGTH = 2000;
export const MAX_BLOCKER_DETAIL_LENGTH = 500;
export const DEFAULT_REVIEW_PAGE_SIZE = 20;
export const MAX_REVIEW_PAGE_SIZE = 100;

/** 时间线事件名。`subject.verb` 形状是 `EVENT_TYPE_PATTERN` 的硬要求。 */
export const DELIVERY_REVIEWED_EVENT = "work_order.reviewed";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- 类型

export interface ReviewBlocker {
  code: ReviewBlockerCode;
  detail: string;
}

export interface ReviewFinding {
  code: ReviewFindingCode;
  detail: string;
}

export interface ReviewInput {
  /** 被审的结单。必填：不指定就是「审最新那份」，而最新那份会变。 */
  closureId: string;
  /** 审核人看到的结单内容摘要。必填，且必须与库里一致。 */
  evidenceHash: string;
  /** 审核人看到的工单版本。必填，用于并发冲突检测。 */
  expectedVersion: number;
  decision: ReviewDecision;
  /**
   * 被验证的候选。测试单与验收单必填。
   *
   * 为什么不能从结单里推：测试 run 自己通常不产生提交（`base === candidate`），
   * 结单记的是「这次验证运行从哪个提交出发」，不是「它验的是谁的候选」。
   * 让审核人明确指出来，比从两次运行之间猜一个更接近事实。
   */
  candidateSha?: string | null;
  /** 退回与挂起必填，通过可省略。 */
  reason?: string | null;
  /** 幂等键。给了就按它回放。 */
  commandKey?: string;
}

/**
 * 签署查询端口。
 *
 * 由装配方实现（RP-V07 交付后接上）。这里只声明这里需要知道的全部：
 * 「这个候选有没有一份仍然有效的签署，签署针对的是不是这个候选」。
 * 返回 `null` 表示没有签署；`revoked` 为真表示签过又撤销了——两者对验收
 * 门的结论相同（都不能通过），但说给审核人的话不同。
 */
export interface SignatureFact {
  signatureId: string;
  candidateSha: string;
  revoked: boolean;
  signedBy: string;
  signedAt: string;
  /**
   * 这一签是「通过」「有条件通过」还是「退回」。
   *
   * 验收门要的答案是「有人为这个交付签了字并认可它」，而 `reject` 恰恰是
   * 相反的一句话。此前的 `SignatureFact` 不带这个字段，于是退回签署和通过
   * 签署在门里长得一模一样 —— 签一次退回，反而把验收单送进了 `done`。
   */
  decision: "pass" | "conditional" | "reject";
}

export interface SignatureLookup {
  findSignature(input: {
    projectId: string;
    workOrderId: string;
    candidateSha: string | null;
  }): Promise<SignatureFact | null>;
}

/** 门判定的一次结果。`blockers` 空才允许通过。 */
export interface GateVerdict {
  blockers: ReviewBlocker[];
  findings: ReviewFinding[];
}

export interface DeliveryReview {
  id: string;
  projectId: string;
  workOrderId: string;
  workOrderType: WorkOrderType;
  decision: ReviewDecision;
  fromState: WorkOrderState;
  toState: WorkOrderState;
  orderVersion: number;
  resultingVersion: number;
  closureId: string;
  closureAttempt: number;
  evidenceHash: string;
  candidateSha: string | null;
  baseSha: string | null;
  signatureId: string | null;
  blockers: readonly ReviewBlocker[];
  findings: readonly ReviewFinding[];
  reason: string | null;
  reviewer: string;
  decidedAt: string;
}

export interface ReviewOutcome {
  review: DeliveryReview;
  /** true 表示这次与已存记录一致，返回的是旧记录。 */
  replayed: boolean;
  workOrderState: WorkOrderState;
  workOrderVersion: number;
}

export interface ReviewDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  newId?: () => string;
  now?: () => Date;
  /** 验收门用。没注入时验收单不能判通过。 */
  signatures?: SignatureLookup;
}

export interface ReadReviewOptions {
  limit?: number;
}

export interface ReviewPage {
  workOrderId: string;
  reviews: readonly DeliveryReview[];
}

// ---------------------------------------------------------------- 判定

/**
 * 一道门看到的东西。
 *
 * 这一层是纯函数：给定工单、结单、候选证据、验证记录与签署，回答「能不能
 * 进下一步」。把它与数据库分开，是因为这四条规则是本单真正的内容，必须能
 * 被单独断言——连一个数据库都不需要就能说清「为什么这张单不能判通过」。
 */
export interface GateInput {
  workOrder: {
    type: WorkOrderType;
    state: WorkOrderState;
    criteria: readonly string[];
    publishedRevision: number | null;
  };
  closure: Pick<
    ClosureReport,
    | "id"
    | "attempt"
    | "outcome"
    | "state"
    | "baseSha"
    | "candidateSha"
    | "noCodeReason"
    | "bundleArtifactId"
    | "reportArtifactId"
    | "claimedPaths"
    | "observedPaths"
    | "pathDiscrepancy"
    | "openIssues"
    | "missing"
    | "implementationSummary"
    | "evidence"
    | "verification"
  >;
  /** RP-V01 的候选证据；没有就是 null。 */
  candidate: CandidateEvidenceRecord | null;
  /** RP-V04 对这个候选最近一次验证；没有就是 null。 */
  validation: LatestValidation | null;
  /** 验收门要的签署；端口没注入或查不到就是 null。 */
  signature: SignatureFact | null;
  /**
   * 审核人点名的被验证候选。
   *
   * 对测试单与验收单来说，这不是结单里的 `candidateSha`：测试 run 从实现提交
   * 出发，却不产生新提交，它的结单记的是「我从哪儿出发」，不是「我在验谁」。
   */
  reviewedCandidate: string | null;
  currentVersion: number;
  expectedVersion: number;
  closureHashMatches: boolean;
}

function blocker(code: ReviewBlockerCode, detail: string): ReviewBlocker {
  return { code, detail: clip(detail, MAX_BLOCKER_DETAIL_LENGTH) };
}

function finding(code: ReviewFindingCode, detail: string): ReviewFinding {
  return { code, detail: clip(detail, MAX_BLOCKER_DETAIL_LENGTH) };
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

const FAILED_VALIDATION_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "errored",
  "timed-out",
  "refused",
  "uncovered",
]);

/**
 * 四道门。
 *
 * 判定的顺序不是随意的：先问「证据本身成立吗」，再问「这道门要的东西有吗」。
 * 反过来的话，一张没有结单的工单会得到「缺候选证据」这种回答，让人以为是
 * 候选的问题，而真正的问题是没人交过东西。
 */
export function judgeGate(input: GateInput): GateVerdict {
  const blockers: ReviewBlocker[] = [];
  const findings: ReviewFinding[] = [];
  const { workOrder, closure } = input;

  // ---- 证据本身 ----------------------------------------------------

  if (!input.closureHashMatches) {
    blockers.push(
      blocker(
        "closure-hash-mismatch",
        "声明的证据摘要与库里这份结单不一致；你打开的可能已经不是现在这份了",
      ),
    );
  }
  if (closure.state !== "review") {
    blockers.push(
      blocker(
        "closure-not-reviewable",
        `结单处于 ${closure.state} 态，只有进入审核的结单可以被打分`,
      ),
    );
  }
  if (closure.outcome === "failed") {
    blockers.push(
      blocker("closure-failed", `这次执行自报失败：${closure.missing[0] ?? "见结单摘要"}`),
    );
  }
  if (workOrder.publishedRevision === null) {
    blockers.push(
      blocker("no-work-order-revision", "工单没有已发布的方案版本，没有可对照的标准"),
    );
  }
  if (input.currentVersion !== input.expectedVersion) {
    // 版本冲突在写路径上会再查一次（那是防止「读完之后又被改」），这里是
    // 让 gate 的结论本身说得通：拿旧版本读出的证据不该给新版本打分。
    blockers.push(
      blocker(
        "stale-order-version",
        `工单已经到第 ${input.currentVersion} 版，你审的是第 ${input.expectedVersion} 版`,
      ),
    );
  }

  // 没有代码改动是事实，不是问题——但要说出来，因为审核人看到的「没差异」
  // 可能是「只改了文档」，也可能是「什么都没做」。
  if (
    closure.baseSha !== null &&
    closure.candidateSha !== null &&
    closure.baseSha === closure.candidateSha
  ) {
    findings.push(
      finding(
        "no-code-change",
        `这一轮没有产生提交${closure.noCodeReason ? `：${closure.noCodeReason}` : ""}`,
      ),
    );
  }

  // 路径对不上属于观察项而不是阻塞项：声明漏了、实际改了，常常是合理的
  // 实现选择。但审核人必须看见。
  const observedOnly = closure.pathDiscrepancy.observedOnly;
  const claimedOnly = closure.pathDiscrepancy.claimedOnly;
  if (observedOnly.length > 0) {
    findings.push(
      finding(
        "observed-only-paths",
        `实际改了但没有声明：${summarisePaths(observedOnly)}`,
      ),
    );
  }
  if (claimedOnly.length > 0) {
    findings.push(
      finding(
        "claimed-only-paths",
        `声明了但没有改动：${summarisePaths(claimedOnly)}`,
      ),
    );
  }

  // ---- 各道门 ------------------------------------------------------

  switch (workOrder.type) {
    case "design": {
      // 设计门只问一件事：这单能不能被验证。没有标准的设计单交出去，后面
      // 每一步都在猜「怎样算做完」。
      if (workOrder.criteria.length === 0) {
        blockers.push(
          blocker("criteria-missing", "设计单没有可测的验收标准，无法进入下一阶段"),
        );
      }
      break;
    }

    case "development": {
      // 开发门：候选存在、候选被受信验证器证实、路径证据可核对、说明齐全。
      const candidate = closure.candidateSha;
      const changed = closure.baseSha !== null && candidate !== closure.baseSha;
      if (changed && candidate === null) {
        blockers.push(
          blocker("candidate-missing", "结单说产生了改动，却没有候选提交 SHA"),
        );
      }
      if (candidate !== null && input.candidate === null) {
        blockers.push(
          blocker(
            "evidence-unverified",
            "这个候选没有通过校验的证据；受信重建还没做，不能交给独立测试",
          ),
        );
      }
      if (input.candidate !== null && input.candidate.candidateSha !== candidate) {
        blockers.push(
          blocker(
            "evidence-unverified",
            `通过校验的是另一个候选（${short(input.candidate.candidateSha)}），不是这一份`,
          ),
        );
      }
      if (closure.observedPaths.length === 0 && changed) {
        blockers.push(
          blocker("paths-missing", "受信 Git 没有观察到任何改动路径；无法核对改了哪里"),
        );
      }
      if (closure.implementationSummary === null && changed) {
        blockers.push(
          blocker(
            "implementation-summary-missing",
            "结单没有实现说明；审核人无法对照计划与实际实现",
          ),
        );
      }
      if (closure.openIssues.length > 0) {
        blockers.push(
          blocker(
            "open-issues",
            `结单还留了 ${closure.openIssues.length} 项未解决：${summarisePaths(closure.openIssues)}`,
          ),
        );
      }
      if (closure.missing.length > 0) {
        blockers.push(
          blocker(
            "result-missing",
            `结果声明缺 ${closure.missing.length} 项：${closure.missing.join("、")}`,
          ),
        );
      }
      break;
    }

    case "test": {
      // 测试门：只认 RP-V04 的记录。仓库自测的绿、报告里的截图、提交信息里的
      // 「测试通过」都不进这道门——它们都能在本地造出来。
      const candidate = input.reviewedCandidate;
      if (candidate === null) {
        blockers.push(
          blocker("candidate-missing", "没有指出被验证的候选提交，没有可判定的对象"),
        );
        break;
      }
      const validation = input.validation;
      if (validation === null) {
        blockers.push(
          blocker(
            "validation-missing",
            "这个候选还没有独立验证记录；测试通过只能由受信验证器登记",
          ),
        );
        break;
      }
      if (validation.candidateSha !== candidate) {
        blockers.push(
          blocker(
            "validation-stale",
            `最近一次验证针对的是 ${short(validation.candidateSha)}，不是这个候选`,
          ),
        );
        break;
      }
      if (validation.status === "uncovered") {
        blockers.push(
          blocker(
            "validation-uncovered",
            "验证记录显示必选标准没有被全部覆盖；未执行不等于通过",
          ),
        );
      } else if (FAILED_VALIDATION_STATUSES.has(validation.status)) {
        blockers.push(
          blocker("validation-failed", `验证结论是 ${validation.status}；失败本身就是证据`),
        );
      }
      break;
    }

    case "acceptance": {
      // 验收门：对实际交付的 SHA 有签署，且签的是同一个 SHA。
      const candidate = input.reviewedCandidate ?? closure.candidateSha;
      const signature = input.signature;
      if (signature === null) {
        blockers.push(
          blocker(
            "signature-missing",
            "验收通过需要同一候选的签署；现在没有可用的签署",
          ),
        );
        break;
      }
      if (signature.revoked) {
        blockers.push(
          blocker("signature-revoked", `签署已被 ${signature.signedBy} 撤销`),
        );
        break;
      }
      if (signature.decision === "reject") {
        // A reject is the opposite of a pass: it is the signer saying "this
        // candidate must not ship yet". Counting it as a signature would let one
        // return slip the order straight into done.
        blockers.push(
          blocker(
            "signature-rejected",
            `${signature.signedBy} 对这个候选签的是退回，不是通过；验收单需要一条通过或附条件的签署`,
          ),
        );
        break;
      }
      if (candidate !== null && signature.candidateSha !== candidate) {
        blockers.push(
          blocker(
            "signature-candidate-mismatch",
            `签署针对的是 ${short(signature.candidateSha)}，而交付的是 ${short(candidate)}`,
          ),
        );
      }
      break;
    }
  }

  // 验证记录存在但不是「通过」，对设计与开发单也是值得看见的事实：
  // 它说明有人已经跑过，而结论不好。
  if (
    input.validation !== null &&
    workOrder.type !== "test" &&
    FAILED_VALIDATION_STATUSES.has(input.validation.status)
  ) {
    findings.push(
      finding(
        "validation-auxiliary-only",
        `这个候选有一次 ${input.validation.status} 的验证记录（不阻塞本道门，但要知道）`,
      ),
    );
  }

  return { blockers, findings };
}

function short(sha: string | null): string {
  if (sha === null) return "（无）";
  return sha.slice(0, 12);
}

function summarisePaths(paths: readonly string[]): string {
  const head = paths.slice(0, 3).join("、");
  return paths.length <= 3 ? head : `${head} 等 ${paths.length} 项`;
}

/**
 * 编辑距离之外的最后一道闸：判定与落点必须对得上。
 *
 * 状态机已经会拒绝非法边，这里再核一次是因为「同一个结论两个地方说了算」
 * 迟早会分叉——分叉时以状态机为准，而这个检查让分叉立刻变成错误而不是
 * 一条悄悄写歪的记录。
 */
function assertDecisionTarget(decision: ReviewDecision, next: WorkOrderState): void {
  const expected = DECISION_TARGETS[decision];
  if (next !== expected) {
    throw apiError.internal(
      `审核判定 ${decision} 落到 ${next}，与预期 ${expected} 不一致`,
    );
  }
}

// ---------------------------------------------------------------- 输入校验

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 uuid`, { field });
  }
  return raw.toLowerCase();
}

function assertSha256(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !SHA256_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 64 位十六进制摘要`, { field });
  }
  return raw.toLowerCase();
}

function assertVersion(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation(`${field} 必须是大于等于 1 的整数`, { field });
  }
  return raw;
}

function assertDecision(raw: unknown): ReviewDecision {
  if (typeof raw !== "string" || !REVIEW_DECISIONS.includes(raw as ReviewDecision)) {
    throw apiError.validation(
      `decision 必须是 ${REVIEW_DECISIONS.join(" / ")} 之一`,
      { field: "decision" },
    );
  }
  return raw as ReviewDecision;
}

function assertReason(raw: unknown, decision: ReviewDecision): string | null {
  if (raw === undefined || raw === null) {
    if (decision === "pass") return null;
    throw apiError.validation("退回与挂起必须说明理由", { field: "reason" });
  }
  if (typeof raw !== "string") {
    throw apiError.validation("reason 必须是字符串", { field: "reason" });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (decision === "pass") return null;
    throw apiError.validation("退回与挂起必须说明理由", { field: "reason" });
  }
  if (trimmed.length > MAX_REVIEW_REASON_LENGTH) {
    throw apiError.validation(
      `理由最多 ${MAX_REVIEW_REASON_LENGTH} 个字符`,
      { field: "reason" },
    );
  }
  return trimmed;
}

/**
 * 被验证的候选。
 *
 * 允许省略（设计单没有候选），但给了就必须是 40 位提交号：这里不接
 * 「大概那个提交」这类描述，审核记录的候选列要么是确切 SHA 要么是空。
 */
function assertCandidate(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !/^[0-9a-f]{40}$/.test(raw)) {
    throw apiError.validation("candidateSha 必须是 40 位十六进制提交号", {
      field: "candidateSha",
    });
  }
  return raw;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw apiError.validation("commandKey 必须是字符串", { field: "commandKey" });
  }
  if (raw.length === 0) return undefined;
  if (raw.length > 200) {
    throw apiError.validation("commandKey 最多 200 个字符", { field: "commandKey" });
  }
  return raw;
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_REVIEW_PAGE_SIZE;
  if (!Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(raw, MAX_REVIEW_PAGE_SIZE);
}

// ---------------------------------------------------------------- 读

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

interface OrderRow {
  id: string;
  project_id: string;
  type: string;
  state: string;
  mode: string;
  version: number;
  work_order_key: string;
  published_revision: number | null;
  criteria: unknown;
}

const REVIEW_COLUMNS = `id, project_id, work_order_id, work_order_type, decision,
       from_state, to_state, order_version, resulting_version, closure_id,
       closure_attempt, evidence_hash, candidate_sha, base_sha, signature_id,
       blockers, findings, reason, reviewer, decided_at`;

interface ReviewRow {
  id: string;
  project_id: string;
  work_order_id: string;
  work_order_type: string;
  decision: string;
  from_state: string;
  to_state: string;
  order_version: number;
  resulting_version: number;
  closure_id: string;
  closure_attempt: number;
  evidence_hash: string;
  candidate_sha: string | null;
  base_sha: string | null;
  signature_id: string | null;
  blockers: unknown;
  findings: unknown;
  reason: string | null;
  reviewer: string;
  decided_at: Date;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function toReview(row: ReviewRow): DeliveryReview {
  return {
    id: row.id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    workOrderType: row.work_order_type as WorkOrderType,
    decision: row.decision as ReviewDecision,
    fromState: row.from_state as WorkOrderState,
    toState: row.to_state as WorkOrderState,
    orderVersion: row.order_version,
    resultingVersion: row.resulting_version,
    closureId: row.closure_id,
    closureAttempt: row.closure_attempt,
    evidenceHash: row.evidence_hash,
    candidateSha: row.candidate_sha,
    baseSha: row.base_sha,
    signatureId: row.signature_id,
    blockers: asArray<ReviewBlocker>(row.blockers),
    findings: asArray<ReviewFinding>(row.findings),
    reason: row.reason,
    reviewer: row.reviewer,
    decidedAt: row.decided_at.toISOString(),
  };
}

async function readOrder(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const result = await reader.query<OrderRow>(
    `SELECT id, project_id, type, state, mode, version, work_order_key,
            published_revision, criteria
       FROM work_orders
      WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

/** 一条结单，且必须属于这张工单——跨工单的 closureId 不算数。 */
async function readClosureRow(
  reader: Reader,
  closureId: string,
): Promise<{ run_id: string; work_order_id: string; project_id: string } | null> {
  const result = await reader.query<{
    run_id: string;
    work_order_id: string;
    project_id: string;
  }>(
    `SELECT run_id, work_order_id, project_id
       FROM closure_reports
      WHERE id = $1`,
    [closureId],
  );
  return result.rows[0] ?? null;
}

/**
 * 工单最近一次审核，或 null。
 *
 * 读最新一条而不是「唯一一条」：退回之后返工、再交付，会有第二次审核。
 * 历史都在，读接口按时间倒序。
 */
export async function latestReview(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<DeliveryReview | null> {
  const result = await reader.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM delivery_reviews
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY decided_at DESC, id DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReview(row);
}

/** 这张工单进了几次审核。运营看返工率用它。 */
export async function countReviews(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<number> {
  const result = await reader.query<{ total: string }>(
    `SELECT count(*)::text AS total
       FROM delivery_reviews
      WHERE project_id = $1 AND work_order_id = $2`,
    [projectId, workOrderId],
  );
  return Number(result.rows[0]?.total ?? "0");
}

/**
 * 审核历史。
 *
 * 倒序返回，最近的在前。`limit` 被夹在页大小上限内而不是报错：读历史的人
 * 多要几行不是错误，安静地给他一页就够了。
 */
export async function listReviews(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: ReadReviewOptions = {},
): Promise<ReviewPage> {
  await requireProjectRole(deps, principal, projectId, REVIEW_READ_PERMISSION);
  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  const limit = clampLimit(options.limit);
  const result = await deps.pool.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM delivery_reviews
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY decided_at DESC, id DESC
      LIMIT $3`,
    [projectId, workOrderId, limit],
  );
  return { workOrderId, reviews: result.rows.map(toReview) };
}

/** 一条审核记录，或 null。 */
export async function readReview(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  reviewId: string,
): Promise<DeliveryReview | null> {
  await requireProjectRole(deps, principal, projectId, REVIEW_READ_PERMISSION);
  assertUuid(reviewId, "reviewId");
  const result = await deps.pool.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM delivery_reviews
      WHERE project_id = $1 AND id = $2`,
    [projectId, reviewId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReview(row);
}

/**
 * 这张工单有没有一份「通过了」的审核。
 *
 * 走的不是 `state === 'done'`：工单可以因为别的原因进 done（人工单、外部
 * 结论），而这里问的是「有没有人真的审过并通过」。两者混用会让「谁批准的」
 * 变成一个读不出来的问题。
 */
export async function hasAcceptedReview(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM delivery_reviews
        WHERE project_id = $1 AND work_order_id = $2 AND decision = 'pass'
     ) AS present`,
    [projectId, workOrderId],
  );
  return result.rows[0]?.present === true;
}

// ---------------------------------------------------------------- 写

export async function reviewWorkOrder(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: ReviewInput,
): Promise<ReviewOutcome> {
  await requireProjectRole(deps, principal, projectId, REVIEW_PERMISSION);
  if (principal.kind !== REVIEWER_KIND) {
    // 服务身份能做的判断已经在 `requireProjectRole` 里被 HUMAN_ONLY 挡住；
    // 这一句是为了让错误说的是「审核需要人」而不是「权限不足」——后者会让
    // 调用方去查权限表，而真正的原因是这本来就不是能被授权代做的事。
    throw apiError.forbidden("审核是人的判断，受托服务不能代替人签字");
  }

  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  const closureId = assertUuid(input.closureId, "closureId");
  const evidenceHash = assertSha256(input.evidenceHash, "evidenceHash");
  const expectedVersion = assertVersion(input.expectedVersion, "expectedVersion");
  const decision = assertDecision(input.decision);
  const reason = assertReason(input.reason, decision);
  const reviewedCandidate = assertCandidate(input.candidateSha);
  const commandKey = assertCommandKey(input.commandKey);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }

  const requestHash = hashRequest(
    canonicalJson({
      projectId,
      workOrderId,
      closureId,
      evidenceHash,
      expectedVersion,
      decision,
      candidateSha: reviewedCandidate,
      reason,
    }),
  );

  const run = async (client: PoolClient): Promise<ReviewOutcome> => {
    // 锁序：项目行 → 工单行 → 结单行。与其它写路径同向。
    const project = await client.query(
      "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    );
    if (project.rowCount === 0) {
      throw apiError.notFound("项目不存在或无权访问");
    }

    const locked = await client.query<OrderRow>(
      `SELECT id, project_id, type, state, version, work_order_key,
              published_revision, criteria
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [projectId, workOrderId],
    );
    const order = locked.rows[0];
    if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

    // 同一版本只审一次。第二次是回放（同结论）或者冲突（异结论）。
    const existing = await client.query<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS}
         FROM delivery_reviews
        WHERE work_order_id = $1 AND order_version = $2`,
      [workOrderId, expectedVersion],
    );
    const priorRow = existing.rows[0];
    if (priorRow !== undefined) {
      const prior = toReview(priorRow);
      if (prior.decision === decision && prior.evidenceHash === evidenceHash) {
        const current = await readOrder(client, projectId, workOrderId);
        return {
          review: prior,
          replayed: true,
          workOrderState: (current?.state ?? prior.toState) as WorkOrderState,
          workOrderVersion: current?.version ?? prior.resultingVersion,
        };
      }
      throw new ApiError(
        "CONFLICT",
        `第 ${expectedVersion} 版工单已经有过一次不同的审核结论（${prior.decision}）`,
        {
          workOrderId,
          orderVersion: expectedVersion,
          decided: prior.decision,
          attempted: decision,
          reviewId: prior.id,
        },
      );
    }

    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId },
      );
    }
    if (order.state !== "review") {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${order.state}，只有 review 态的工单可以审核`,
        { workOrderId, state: order.state },
      );
    }

    // 结单必须属于这张工单。跨工单的 closureId 会让人拿别人的证据给自己打分。
    const closureOwner = await readClosureRow(client, closureId);
    if (
      closureOwner === null ||
      closureOwner.project_id !== projectId ||
      closureOwner.work_order_id !== workOrderId
    ) {
      throw apiError.notFound("找不到这份结单，或它不属于这张工单");
    }

    const closure = await readClosureReportFrom(client, projectId, closureId);

    // 候选证据与验证记录是门要看的输入。它们各自的读取函数接受 reader，
    // 所以在事务里读到的是本事务的视图（不会看到别人刚提交的新证据）。
    //
    // 用「实际被审的候选」而不是「结单里的候选」：测试单的结单写着验证运行
    // 自己的起点，拿它去查验证记录会永远查不到。
    const effectiveCandidate = reviewedCandidate ?? closure.candidateSha;
    const candidate =
      effectiveCandidate === null
        ? null
        : await latestVerifiedCandidate(client, projectId, workOrderId);
    const validation =
      effectiveCandidate === null
        ? null
        : await latestValidationForCandidate(client, projectId, effectiveCandidate);

    // 签署端口是外部 IO，不放进事务：它可能去查另一张表、另一个服务，
    // 让一个几十毫秒起的调用占着项目行的锁，会把整个项目的写路径排在后面。
    const signature = await lookupSignature(deps, {
      projectId,
      workOrderId,
      candidateSha: effectiveCandidate,
      workOrderType: order.type as WorkOrderType,
    });

    const verdict = judgeGate({
      workOrder: {
        type: order.type as WorkOrderType,
        state: order.state as WorkOrderState,
        criteria: asStrings(order.criteria),
        publishedRevision: order.published_revision,
      },
      closure,
      candidate,
      validation,
      signature,
      reviewedCandidate,
      currentVersion: order.version,
      expectedVersion,
      closureHashMatches: closure.contentHash === evidenceHash,
    });

    if (decision === "pass" && verdict.blockers.length > 0) {
      // 不是「你先改一下再来」：判通过这件事本身被拒绝了。把它做成 CONFLICT
      // 带完整阻塞清单，前端可以照单展示；做成 422 会让人以为是请求写错了。
      throw new ApiError(
        "CONFLICT",
        `这张单还有 ${verdict.blockers.length} 项阻塞，不能判通过：${verdict.blockers
          .map((item) => item.detail)
          .join("；")}`,
        { workOrderId, blockers: verdict.blockers },
      );
    }

    let next: WorkOrderState;
    try {
      const result = assertTransition({
        from: "review",
        event: DECISION_EVENTS[decision],
        mode: order.mode === "manual" ? "manual" : "agent",
        actorKind: "human",
        reason,
      });
      next = result.next;
    } catch (error) {
      if (error instanceof IllegalTransitionError) {
        throw new ApiError("CONFLICT", `状态机不允许从 review ${decision}：${error.reason}`, {
          workOrderId,
          state: order.state,
          decision,
        });
      }
      throw error;
    }
    assertDecisionTarget(decision, next);

    const reviewId = (deps.newId ?? defaultId)();
    const resultingVersion = order.version + 1;

    await client.query(
      `INSERT INTO delivery_reviews (
         id, project_id, work_order_id, work_order_type, decision,
         from_state, to_state, order_version, resulting_version, closure_id,
         closure_attempt, evidence_hash, candidate_sha, base_sha, signature_id,
         blockers, findings, reason, reviewer, decided_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         'review', $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         $15::jsonb, $16::jsonb, $17, $18, $19
       )`,
      [
        reviewId,
        projectId,
        workOrderId,
        order.type,
        decision,
        next,
        order.version,
        resultingVersion,
        closureId,
        closure.attempt,
        evidenceHash,
        reviewedCandidate ?? closure.candidateSha,
        closure.baseSha,
        signature?.signatureId ?? null,
        JSON.stringify(verdict.blockers),
        JSON.stringify(verdict.findings),
        reason,
        principal.id,
        now,
      ],
    );

    await client.query(
      `UPDATE work_orders
          SET state = $3, version = version + 1, updated_at = $4
        WHERE project_id = $1 AND id = $2`,
      [projectId, workOrderId, next, now],
    );

    await appendProjectEvent(client, {
      projectId,
      type: DELIVERY_REVIEWED_EVENT,
      resourceId: workOrderId,
      version: resultingVersion,
      // 摘要只放标量：时间线是每个人都会读的那张表，放整份阻塞清单进去
      // 会让它变成第二份真相。条数在这里，内容按 reviewId 去查。
      summary: {
        reviewId,
        workOrderId,
        key: order.work_order_key,
        workOrderType: order.type,
        decision,
        fromState: "review",
        toState: next,
        closureId,
        closureAttempt: closure.attempt,
        evidenceHash,
        candidateSha: reviewedCandidate ?? closure.candidateSha,
        blockerCount: verdict.blockers.length,
        findingCount: verdict.findings.length,
        signatureId: signature?.signatureId ?? null,
        reviewer: principal.id,
        decidedAt: now.toISOString(),
      },
    });

    const review: DeliveryReview = {
      id: reviewId,
      projectId,
      workOrderId,
      workOrderType: order.type as WorkOrderType,
      decision,
      fromState: "review",
      toState: next,
      orderVersion: order.version,
      resultingVersion,
      closureId,
      closureAttempt: closure.attempt,
      evidenceHash,
      candidateSha: reviewedCandidate ?? closure.candidateSha,
      baseSha: closure.baseSha,
      signatureId: signature?.signatureId ?? null,
      blockers: verdict.blockers,
      findings: verdict.findings,
      reason,
      reviewer: principal.id,
      decidedAt: now.toISOString(),
    };

    return {
      review,
      replayed: false,
      workOrderState: next,
      workOrderVersion: resultingVersion,
    };
  };

  if (commandKey === undefined) {
    return withTransaction(deps.pool, run);
  }
  return withTransaction(deps.pool, async (client) =>
    withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "workOrder.review",
        resourceId: workOrderId,
      },
      commandKey,
      requestHash,
      () => run(client),
    ).then((outcome) => ({ ...outcome.value, replayed: outcome.replayed })),
  );
}

// ---------------------------------------------------------------- 内部

function defaultId(): string {
  return randomUUID();
}

/**
 * 读一条指定的结单。
 *
 * `readClosureReport` 按 runId 取最新一次尝试，而这里要的是「审核人点名的
 * 那一条」。两者在只有一次尝试时相同，在重试之后就不一样了——跨过这一步
 * 直接复用会让审核人审的 v1 变成库里的 v2。调用方已经在同一事务里确认过
 * 项目与工单归属，所以这里直接读行、不再走一次权限判定。
 */
async function readClosureReportFrom(
  client: PoolClient,
  projectId: string,
  closureId: string,
): Promise<ClosureReport> {
  return readClosureById(client, projectId, closureId);
}

async function readClosureById(
  client: PoolClient,
  projectId: string,
  closureId: string,
): Promise<ClosureReport> {
  const result = await client.query(
    `SELECT id, project_id, run_id, work_order_id, attempt, fence, worker_id,
            outcome, summary, no_code_reason, base_sha, candidate_sha,
            bundle_artifact_id, report_artifact_id, evidence, verification,
            implementation_summary, claimed_paths, observed_paths, path_discrepancy,
            open_issues, missing, state, exit_proof_id, exit_code, exit_source,
            order_state_before, order_state_after, content_hash, recorded_by, recorded_at
       FROM closure_reports
      WHERE project_id = $1 AND id = $2`,
    [projectId, closureId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("找不到这份结单");
  return rowToClosure(row);
}

function rowToClosure(row: Record<string, unknown>): ClosureReport {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const discrepancy = (row.path_discrepancy ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    workOrderId: String(row.work_order_id),
    attempt: Number(row.attempt),
    fence: String(row.fence),
    workerId: String(row.worker_id),
    outcome: row.outcome as ClosureReport["outcome"],
    summary: String(row.summary),
    noCodeReason: (row.no_code_reason as string | null) ?? null,
    baseSha: (row.base_sha as string | null) ?? null,
    candidateSha: (row.candidate_sha as string | null) ?? null,
    bundleArtifactId: (row.bundle_artifact_id as string | null) ?? null,
    reportArtifactId: (row.report_artifact_id as string | null) ?? null,
    evidence: Array.isArray(row.evidence) ? (row.evidence as ClosureReport["evidence"]) : [],
    verification: (row.verification ?? {}) as Record<string, unknown>,
    implementationSummary:
      row.implementation_summary === null
        ? null
        : ((row.implementation_summary ?? null) as Record<string, unknown> | null),
    claimedPaths: strings(row.claimed_paths),
    observedPaths: strings(row.observed_paths),
    pathDiscrepancy: {
      confirmed: strings(discrepancy.confirmed),
      claimedOnly: strings(discrepancy.claimedOnly),
      observedOnly: strings(discrepancy.observedOnly),
    },
    openIssues: strings(row.open_issues),
    missing: strings(row.missing),
    state: row.state as ClosureReport["state"],
    exitProofId: (row.exit_proof_id as string | null) ?? null,
    exitCode: (row.exit_code as number | null) ?? null,
    exitSource: (row.exit_source as string | null) ?? null,
    orderStateBefore: row.order_state_before as ClosureReport["orderStateBefore"],
    orderStateAfter: row.order_state_after as ClosureReport["orderStateAfter"],
    contentHash: String(row.content_hash),
    recordedBy: String(row.recorded_by),
    recordedAt: (row.recorded_at as Date).toISOString(),
  };
}

/**
 * 问签署端口。
 *
 * 三类返回：端口没注入（验收门必然阻塞）、端口报错、端口给出结论。端口报错
 * 不能当成「没有签署」——那会让一个挂掉的服务悄悄把验收卡死而原因不可见，
 * 也不能当成「有签署」，那更糟。所以原样抛出，带上是哪一步出的错。
 */
async function lookupSignature(
  deps: ReviewDeps,
  input: {
    projectId: string;
    workOrderId: string;
    candidateSha: string | null;
    workOrderType: WorkOrderType;
  },
): Promise<SignatureFact | null> {
  if (input.workOrderType !== "acceptance") return null;
  if (deps.signatures === undefined) return null;
  try {
    return await deps.signatures.findSignature({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      candidateSha: input.candidateSha,
    });
  } catch (error) {
    throw new ApiError(
      "DEPENDENCY_NOT_READY",
      `签署查询失败，无法判断这张验收单是否已被签署：${
        error instanceof Error ? error.message : String(error)
      }`,
      { workOrderId: input.workOrderId },
    );
  }
}

