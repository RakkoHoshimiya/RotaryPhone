/**
 * 一次验证跑出来的结果长什么样。
 *
 * 这个模块是纯粹的「形状」：数据进、数据出。写的一方（runner 的独立测试
 * 工作区）与读的一方（V03 的审核页、V04 的测试记录、V07 的验收报告）共用
 * 同一个校验器，所以**能显示的记录一定是当时会被接受的记录**——不会出现
 * 「页面上看着通过，回头一查字段是坏的」。
 *
 * 四条规则，每条都对应一次真实的翻车：
 *
 * 1. **状态是一个词，不是一堆布尔。** 「跑完了但退出码非零」「跑超时了」
 *    「根本没跑」是三种完全不同的结论，用 `passed: false` 表达的话，
 *    审核人分不清「被测代码坏了」还是「我们的机器坏了」。所以状态是枚举：
 *    `passed / failed / errored / timed-out / uncovered / refused`。
 *
 * 2. **没命中就是没命中。** 批准方案里列了必选断言，验证跑完却一条都没
 *    报出来——这不是通过，这是 `uncovered`。把它当通过，等于允许一个
 *    什么都不检查的用例集拿到绿灯。
 *
 * 3. **自报不算数。** 结果里的每个数字都来自受信执行者的观察：退出码是
 *    进程给的，断言结果是那套受信用例吐出来的，日志摘要是我们自己算的。
 *    `selfReported` 字段是留给人看的备注，永远不参与判定。
 *
 * 4. **同一个候选，同一份结论。** 除了时间戳与耗时，两次验证的结果应当逐
 *    字段相同。`diffVerification` 就是为此存在的：它指出差异字段，而不是
 *    让人对着两份 JSON 一个字一个字比。
 */

/* ------------------------------------------------------------------ */
/* 词汇表                                                             */
/* ------------------------------------------------------------------ */

/**
 * 一次验证能给出的结论。
 *
 * - `passed`　—— 受信用例跑完、退出码 0、必选断言全部命中。
 * - `failed`　—— 用例跑完了并明确报告不通过（退出码非零，或某条断言失败）。
 * - `errored`　—— 执行环境本身出了问题（命令起不来、工作区建不出来）。
 * - `timed-out` —— 到了期限还没跑完。**与 `failed` 分开**：超时说明不了
 *   被测代码对错，只说明我们等不起。
 * - `uncovered` —— 跑完了、也没报错，但必选断言里有一条没出现。
 * - `refused`　—— 根本不该跑（篡改的 profile、错的 SHA、缺前提）。
 */
export const VERIFICATION_STATUSES = [
  "passed",
  "failed",
  "errored",
  "timed-out",
  "uncovered",
  "refused",
] as const;

export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/** 一条必选断言的去向。`missing` 与 `failed` 不同：没跑 ≠ 跑坏了。 */
export const ASSERTION_OUTCOMES = ["passed", "failed", "missing"] as const;

export type AssertionOutcome = (typeof ASSERTION_OUTCOMES)[number];

/**
 * 拒绝执行的原因码。
 *
 * 这些是「没跑」的全部理由。写成一个封闭集合是为了让 V03 的审核页能穷举
 * 排列，而不是把一句中文当机器可读的结论。
 */
export const VERIFICATION_REFUSALS = [
  "invalid-input",
  "profile-mismatch",
  "suite-digest-mismatch",
  "candidate-not-in-bundle",
  "candidate-sha-mismatch",
  "workspace-not-free",
  "command-not-approved",
  "offline-network",
  "io-failed",
] as const;

export type VerificationRefusal = (typeof VERIFICATION_REFUSALS)[number];

/* ------------------------------------------------------------------ */
/* 上限                                                               */
/* ------------------------------------------------------------------ */

/** 断言标识的长度上限。标准 ID 形如 `AC-01`，留足余量。 */
export const MAX_ASSERTION_ID_LENGTH = 200;

/** 一次验证里最多能报多少条断言。超出即拒，而不是截断——截断会静默丢证据。 */
export const MAX_ASSERTIONS = 500;

/** argv 的长度上限。命令来自发布包，超长基本说明 profile 写坏了。 */
export const MAX_COMMAND_ARGS = 64;

/** 单个参数的长度上限。 */
export const MAX_ARG_LENGTH = 4096;

/** 计时字段的合理性上界（24 小时）。超过它说明时钟坏了。 */
export const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* 输入：发布包里的验证配置                                            */
/* ------------------------------------------------------------------ */

/**
 * 发布包随附的验证配置。
 *
 * **它只来自发布包。** 候选提交里同名的文件一律不读：一个能把测试脚本
 * 改成恒成功的作者，同样能把自己那一份 profile 改成「不需要断言」。
 * 字段与 `apps/api/src/packages/publish.ts` 的 `PublicationVerification`
 * 一一对应，多一个都没有。
 */
export interface VerificationProfile {
  readonly profileRev: number;
  readonly imageDigest: string;
  readonly suiteRef: string;
  readonly suiteDigest: string;
  readonly trustedEntry: string;
  readonly requiredAssertions: readonly string[];
  readonly auxiliaryCommands: readonly string[];
}

/* ------------------------------------------------------------------ */
/* 输出                                                               */
/* ------------------------------------------------------------------ */

/** 一条必选断言的去向，带一句给人看的说明。 */
export interface AssertionResult {
  readonly id: string;
  readonly outcome: AssertionOutcome;
  readonly detail?: string;
}

/**
 * 一次验证的完整记录。
 *
 * `startedAt` / `finishedAt` / `durationMs` 是**唯一允许在两次验证之间
 * 不同**的字段，`diffVerification` 会跳过它们——否则「重复验证输出一致」
 * 这条验收永远无法成立。
 */
export interface VerificationRecord {
  readonly status: VerificationStatus;
  readonly testRunId: string;
  /** 实际被 checkout 并跑测试的那个提交。它是这条记录的主语。 */
  readonly candidateSha: string;
  /** 候选的前提提交；bundle 只带 `base..candidate` 这一段。 */
  readonly baseSha: string;
  /** profile 的指印：改了任何一项配置，两次验证就不再可比。 */
  readonly profileDigest: string;
  readonly profileRev: number;
  readonly imageDigest: string;
  readonly suiteDigest: string;
  readonly trustedEntry: string;
  /** 实际执行的 argv。审核人要能照着复现，所以它必须落库。 */
  readonly argv: readonly string[];
  /** 进程退出码；没跑起来、或超时被杀时为 null。 */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly assertions: readonly AssertionResult[];
  /** 必选断言里去向为 `missing` 的那些标识，按批准顺序排列。 */
  readonly uncovered: readonly string[];
  /** 日志摘要与长度；日志正文由 G09 的制品流程另存。 */
  readonly logSha256: string;
  readonly logBytes: number;
  /** 仓库自带测试的结果。**辅助**，从不参与判定。 */
  readonly repositoryCheck: RepositoryCheck | null;
  /** 拒绝时的原因码与说明；其余情况为 null。 */
  readonly refusal: VerificationRefusal | null;
  readonly refusalDetail: string | null;
  /** 人写的备注。永不参与判定。 */
  readonly note: string | null;
}

/** 候选仓库自带的测试。它由候选决定，所以只能当参考。 */
export interface RepositoryCheck {
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/* ------------------------------------------------------------------ */
/* 校验                                                               */
/* ------------------------------------------------------------------ */

export type VerificationFieldErrors = Record<string, string>;

export class VerificationResultError extends Error {
  readonly errors: VerificationFieldErrors;

  constructor(errors: VerificationFieldErrors) {
    super(`验证结果不合法：${Object.keys(errors).join(", ")}`);
    this.name = "VerificationResultError";
    this.errors = errors;
  }
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/**
 * `sha256:<hex>` or the immutable `repo/path@sha256:<hex>` reference form. A
 * bare 64-hex digest is also accepted because the runner's `assertProfile`
 * stores it that way (`verification-profile.json` carries the hex directly).
 */
const IMAGE_DIGEST_PATTERN =
  /^(?:[0-9a-f]{64}|sha256:[0-9a-f]{64}|[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The entry point runs inside the suite directory, so it must name something
 * inside it. Same rule the runner applies in `assertProfile`: no absolute path
 * and no segment that walks up.
 */
function isSafeRelativeEntry(value: string): boolean {
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return !value.split(/[\\/]+/).includes("..");
}

function text(value: unknown, field: string, max: number, errors: VerificationFieldErrors): string | null {
  if (typeof value !== "string") {
    errors[field] = "必须是字符串";
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    errors[field] = "不能为空";
    return null;
  }
  if (trimmed.length > max) {
    errors[field] = `最多 ${max} 个字符`;
    return null;
  }
  return trimmed;
}

/**
 * 一个断言标识。
 *
 * 用 `normaliseAssertionId` 归一：`AC-01`、` ac-01 `、`AC_01` 是同一个
 * 标准，允许它们算三条会让「必选断言命中」这件事取决于拼写。
 */
export function normaliseAssertionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase().replace(/[\s_]+/g, "-");
  if (trimmed === "" || trimmed.length > MAX_ASSERTION_ID_LENGTH) return null;
  if (!/^[A-Z0-9][A-Z0-9.\-]*$/.test(trimmed)) return null;
  return trimmed;
}

/** profile 的指印：任何一项配置改动都会换一个值。 */
export function profileFingerprint(profile: VerificationProfile): string {
  const material = [
    `rev=${profile.profileRev}`,
    `image=${profile.imageDigest}`,
    `suite-ref=${profile.suiteRef}`,
    `suite-digest=${profile.suiteDigest}`,
    `entry=${profile.trustedEntry}`,
    `required=${[...profile.requiredAssertions].sort().join(",")}`,
    `aux=${[...profile.auxiliaryCommands].join("|")}`,
  ].join("\n");
  return sha256Hex(material);
}

/**
 * 校验一份验证结果。
 *
 * 一次收集全部问题，键是点号路径——审核页可以逐字段标红，而不是只告诉人
 * 「有一条不对」。
 */
export function validateVerificationRecord(input: unknown): {
  record: VerificationRecord | null;
  errors: VerificationFieldErrors;
} {
  const errors: VerificationFieldErrors = {};
  if (!isPlainObject(input)) {
    return { record: null, errors: { $: "必须是一个对象" } };
  }

  const status = input["status"];
  if (typeof status !== "string" || !(VERIFICATION_STATUSES as readonly string[]).includes(status)) {
    errors["status"] = `必须是 ${VERIFICATION_STATUSES.join(" / ")} 之一`;
  }

  const testRunId = text(input["testRunId"], "testRunId", 200, errors);
  const candidateSha = text(input["candidateSha"], "candidateSha", 64, errors);
  if (candidateSha !== null && !SHA_PATTERN.test(candidateSha)) {
    errors["candidateSha"] = "必须是完整的 40 位或 64 位十六进制提交标识";
  }
  const baseSha = text(input["baseSha"], "baseSha", 64, errors);
  if (baseSha !== null && !SHA_PATTERN.test(baseSha)) {
    errors["baseSha"] = "必须是完整的 40 位或 64 位十六进制提交标识";
  }
  const profileDigest = text(input["profileDigest"], "profileDigest", 64, errors);
  if (profileDigest !== null && !SHA256_PATTERN.test(profileDigest)) {
    errors["profileDigest"] = "必须是 64 位十六进制";
  }
  const logSha256 = text(input["logSha256"], "logSha256", 64, errors);
  if (logSha256 !== null && !SHA256_PATTERN.test(logSha256)) {
    errors["logSha256"] = "必须是 64 位十六进制";
  }

  const profileRev = input["profileRev"];
  if (typeof profileRev !== "number" || !Number.isInteger(profileRev) || profileRev < 1) {
    errors["profileRev"] = "必须是正整数";
  }

  const durationMs = input["durationMs"];
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    errors["durationMs"] = "必须是非负数字";
  } else if (durationMs > MAX_DURATION_MS) {
    errors["durationMs"] = `不能超过 ${MAX_DURATION_MS} 毫秒`;
  }

  const logBytes = input["logBytes"];
  if (typeof logBytes !== "number" || !Number.isInteger(logBytes) || logBytes < 0) {
    errors["logBytes"] = "必须是非负整数";
  }

  const exitCode = input["exitCode"];
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
    errors["exitCode"] = "必须是整数或 null";
  }

  const timedOut = input["timedOut"];
  if (typeof timedOut !== "boolean") {
    errors["timedOut"] = "必须是布尔值";
  }

  const argvRaw = input["argv"];
  let argv: string[] = [];
  if (!Array.isArray(argvRaw) || argvRaw.length === 0) {
    errors["argv"] = "必须是至少含一项的字符串数组";
  } else if (argvRaw.length > MAX_COMMAND_ARGS) {
    errors["argv"] = `最多 ${MAX_COMMAND_ARGS} 项`;
  } else {
    for (const [index, entry] of argvRaw.entries()) {
      if (typeof entry !== "string") {
        errors[`argv[${index}]`] = "必须是字符串";
        continue;
      }
      if (entry.length > MAX_ARG_LENGTH) {
        errors[`argv[${index}]`] = `最多 ${MAX_ARG_LENGTH} 个字符`;
      }
      if (entry.includes("\u0000")) {
        errors[`argv[${index}]`] = "不能包含 NUL 字节";
      }
      argv.push(entry);
    }
  }

  const assertionsRaw = input["assertions"];
  const assertions: AssertionResult[] = [];
  if (!Array.isArray(assertionsRaw)) {
    errors["assertions"] = "必须是数组";
  } else if (assertionsRaw.length > MAX_ASSERTIONS) {
    errors["assertions"] = `最多 ${MAX_ASSERTIONS} 条`;
  } else {
    const seen = new Set<string>();
    for (const [index, entry] of assertionsRaw.entries()) {
      if (!isPlainObject(entry)) {
        errors[`assertions[${index}]`] = "必须是对象";
        continue;
      }
      const id = normaliseAssertionId(entry["id"]);
      if (id === null) {
        errors[`assertions[${index}].id`] = "不是合法的断言标识";
        continue;
      }
      if (seen.has(id)) {
        // 同一标识报两次，等于让人自己挑一条信。定死一条。
        errors[`assertions[${index}].id`] = `重复的断言标识：${id}`;
        continue;
      }
      seen.add(id);
      const outcome = entry["outcome"];
      if (
        typeof outcome !== "string" ||
        !(ASSERTION_OUTCOMES as readonly string[]).includes(outcome)
      ) {
        errors[`assertions[${index}].outcome`] = `必须是 ${ASSERTION_OUTCOMES.join(" / ")} 之一`;
        continue;
      }
      const detail =
        entry["detail"] === undefined || entry["detail"] === null
          ? undefined
          : text(entry["detail"], `assertions[${index}].detail`, 500, errors) ?? undefined;
      assertions.push({ id, outcome: outcome as AssertionOutcome, ...(detail === undefined ? {} : { detail }) });
    }
  }

  const uncoveredRaw = input["uncovered"];
  const uncovered: string[] = [];
  if (!Array.isArray(uncoveredRaw)) {
    errors["uncovered"] = "必须是数组";
  } else {
    for (const [index, entry] of uncoveredRaw.entries()) {
      const id = normaliseAssertionId(entry);
      if (id === null) {
        errors[`uncovered[${index}]`] = "不是合法的断言标识";
        continue;
      }
      uncovered.push(id);
    }
  }

  const startedAt = text(input["startedAt"], "startedAt", 40, errors);
  const finishedAt = text(input["finishedAt"], "finishedAt", 40, errors);
  // A record is a claim about a run that happened, so both ends must be parseable
  // instants and the run must not finish before it starts. Unvalidated strings
  // here used to flow straight into the review pages.
  const startedMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
  if (startedAt !== null && !Number.isFinite(startedMs)) {
    errors["startedAt"] = "必须是可解析的 ISO 时间";
  }
  const finishedMs = finishedAt === null ? Number.NaN : Date.parse(finishedAt);
  if (finishedAt !== null && !Number.isFinite(finishedMs)) {
    errors["finishedAt"] = "必须是可解析的 ISO 时间";
  }
  if (Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs < startedMs) {
    errors["finishedAt"] = "结束时间不能早于开始时间";
  }

  // These three identify *what* ran. Defaulting a missing one to `""` made an
  // unattributable record indistinguishable from a real one downstream.
  const imageDigest = text(input["imageDigest"], "imageDigest", 200, errors);
  if (imageDigest !== null && !IMAGE_DIGEST_PATTERN.test(imageDigest)) {
    errors["imageDigest"] = "必须是 64 位十六进制摘要，或 repo@sha256:<64 位十六进制>";
  }
  const suiteDigest = text(input["suiteDigest"], "suiteDigest", 64, errors);
  if (suiteDigest !== null && !SHA256_PATTERN.test(suiteDigest)) {
    errors["suiteDigest"] = "必须是 64 位十六进制";
  }
  const trustedEntry = text(input["trustedEntry"], "trustedEntry", 200, errors);
  if (trustedEntry !== null && !isSafeRelativeEntry(trustedEntry)) {
    errors["trustedEntry"] = "必须是套件目录内的相对路径";
  }

  const refusal =
    input["refusal"] === null || input["refusal"] === undefined ? null : input["refusal"];
  if (
    refusal !== null &&
    (typeof refusal !== "string" || !(VERIFICATION_REFUSALS as readonly string[]).includes(refusal))
  ) {
    errors["refusal"] = `必须是 ${VERIFICATION_REFUSALS.join(" / ")} 之一，或 null`;
  }

  // 跨字段：状态与观测必须自洽。这些是「一条记录能不能被读成它自己声称的
  // 那种结论」的底线，坏掉了比缺字段更危险——它看起来是对的。
  if (status === "passed") {
    if (exitCode !== 0) errors["exitCode"] = "通过的验证退出码必须是 0";
    if (timedOut === true) errors["timedOut"] = "通过的验证不能是超时";
    if (uncovered.length > 0) errors["uncovered"] = "通过的验证不能有未覆盖的必选断言";
    if (assertions.some((entry) => entry.outcome === "failed")) {
      errors["assertions"] = "通过的验证不能含失败的断言";
    }
    // Symmetrical with `failed`: a required assertion reported as `missing` is
    // "we did not do this one", which is exactly what a pass may not carry.
    if (assertions.some((entry) => entry.outcome === "missing")) {
      errors["assertions"] = "通过的验证不能含未执行的断言";
    }
  }
  if (status === "timed-out" && timedOut !== true) {
    errors["timedOut"] = "结论是超时但记录说没超时";
  }
  if (status === "refused" && refusal === null) {
    errors["refusal"] = "拒绝的记录必须带原因码";
  }
  if (status !== "refused" && refusal !== null) {
    errors["refusal"] = "非拒绝的记录不能带原因码";
  }

  // Read *before* the early return. Building it inside the record literal meant an
  // invalid `repositoryCheck` only appended to `errors` after the return had
  // already been skipped, so `assertVerificationRecord` let it through.
  const repositoryCheck = readRepositoryCheck(input["repositoryCheck"], errors);

  if (Object.keys(errors).length > 0) return { record: null, errors };

  const record: VerificationRecord = {
    status: status as VerificationStatus,
    testRunId: testRunId as string,
    candidateSha: candidateSha as string,
    baseSha: baseSha as string,
    profileDigest: profileDigest as string,
    profileRev: profileRev as number,
    imageDigest: String(input["imageDigest"] ?? ""),
    suiteDigest: String(input["suiteDigest"] ?? ""),
    trustedEntry: String(input["trustedEntry"] ?? ""),
    argv,
    exitCode: (exitCode as number | null) ?? null,
    timedOut: timedOut as boolean,
    startedAt: startedAt as string,
    finishedAt: finishedAt as string,
    durationMs: durationMs as number,
    assertions,
    uncovered,
    logSha256: logSha256 as string,
    logBytes: logBytes as number,
    repositoryCheck,
    refusal: (refusal as VerificationRefusal | null) ?? null,
    refusalDetail:
      input["refusalDetail"] === null || input["refusalDetail"] === undefined
        ? null
        : String(input["refusalDetail"]).slice(0, 1000),
    note:
      input["note"] === null || input["note"] === undefined
        ? null
        : String(input["note"]).slice(0, 1000),
  };
  return { record, errors };
}

function readRepositoryCheck(value: unknown, errors: VerificationFieldErrors): RepositoryCheck | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) {
    errors["repositoryCheck"] = "必须是对象或 null";
    return null;
  }
  const argvRaw = value["argv"];
  if (!Array.isArray(argvRaw) || argvRaw.length === 0) {
    errors["repositoryCheck.argv"] = "必须是至少含一项的字符串数组";
    return null;
  }
  if (argvRaw.length > MAX_COMMAND_ARGS) {
    errors["repositoryCheck.argv"] = `最多 ${MAX_COMMAND_ARGS} 项`;
    return null;
  }
  const argv: string[] = [];
  for (const [index, entry] of argvRaw.entries()) {
    if (typeof entry !== "string") {
      errors[`repositoryCheck.argv[${index}]`] = "必须是字符串";
      return null;
    }
    if (entry.length > MAX_ARG_LENGTH) {
      errors[`repositoryCheck.argv[${index}]`] = `最多 ${MAX_ARG_LENGTH} 个字符`;
      return null;
    }
    if (entry.includes("\u0000")) {
      errors[`repositoryCheck.argv[${index}]`] = "不能包含 NUL 字节";
      return null;
    }
    argv.push(entry);
  }
  const rawExitCode = value["exitCode"];
  if (rawExitCode !== null && rawExitCode !== undefined) {
    if (typeof rawExitCode !== "number" || !Number.isInteger(rawExitCode)) {
      errors["repositoryCheck.exitCode"] = "必须是整数或 null";
      return null;
    }
  }
  const rawDuration = value["durationMs"] ?? 0;
  if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration) || rawDuration < 0) {
    errors["repositoryCheck.durationMs"] = "必须是非负有限数字";
    return null;
  }
  if (rawDuration > MAX_DURATION_MS) {
    errors["repositoryCheck.durationMs"] = `不能超过 ${MAX_DURATION_MS} 毫秒`;
    return null;
  }
  return {
    argv,
    exitCode: rawExitCode === null || rawExitCode === undefined ? null : rawExitCode,
    timedOut: value["timedOut"] === true,
    durationMs: rawDuration,
  };
}

export function assertVerificationRecord(input: unknown): VerificationRecord {
  const { record, errors } = validateVerificationRecord(input);
  if (record === null) throw new VerificationResultError(errors);
  return record;
}

/* ------------------------------------------------------------------ */
/* 判定                                                               */
/* ------------------------------------------------------------------ */

export interface VerificationJudgement {
  readonly status: VerificationStatus;
  readonly passer: boolean;
  readonly reasons: readonly string[];
}

/**
 * 从观测推出结论。
 *
 * 顺序就是优先级：没跑起来 → 拒绝；超时 → 超时；退出码非零 → 失败；
 * 必选断言没命中 → 未覆盖；有断言失败 → 失败；否则通过。
 *
 * 「先判超时再判退出码」不是随意的：被超时杀掉的进程退出码常常是 137，
 * 如果先看退出码，一次「我们的期限太短」会被记成「被测代码坏了」。
 */
export function judgeVerification(input: {
  readonly refused: VerificationRefusal | null;
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly assertions: readonly AssertionResult[];
  readonly requiredAssertions: readonly string[];
}): VerificationJudgement {
  const reasons: string[] = [];
  if (input.refused !== null) {
    return { status: "refused", passer: false, reasons: [`refused:${input.refused}`] };
  }
  if (input.timedOut) {
    reasons.push("timed-out");
    return { status: "timed-out", passer: false, reasons };
  }
  if (input.exitCode === null) {
    reasons.push("no-exit-code");
    return { status: "errored", passer: false, reasons };
  }
  if (input.exitCode !== 0) {
    reasons.push(`exit-code:${input.exitCode}`);
    return { status: "failed", passer: false, reasons };
  }
  const byId = new Map(
    input.assertions.map((entry) => [normaliseAssertionId(entry.id) ?? entry.id, entry]),
  );
  const required = input.requiredAssertions.map((id) => normaliseAssertionId(id) ?? id);
  // `missing` is not absence of a report, it is a report that the assertion was
  // not exercised. Counting only `!byId.has(id)` let a caller satisfy a
  // required assertion by admitting it never ran.
  const uncovered = required.filter(
    (id) => !byId.has(id) || byId.get(id)?.outcome === "missing",
  );
  if (uncovered.length > 0) {
    reasons.push(`uncovered:${uncovered.join(",")}`);
    return { status: "uncovered", passer: false, reasons };
  }
  // Any failed assertion fails the run, required or not: `validateVerificationRecord`
  // refuses a `passed` record that carries one, so judging on the required subset
  // alone produced judgements the record validator would immediately reject.
  const failed = input.assertions
    .filter((entry) => entry.outcome === "failed")
    .map((entry) => normaliseAssertionId(entry.id) ?? entry.id);
  if (failed.length > 0) {
    reasons.push(`assertions-failed:${failed.join(",")}`);
    return { status: "failed", passer: false, reasons };
  }
  return { status: "passed", passer: true, reasons: ["all-required-assertions-passed"] };
}

/** 必选断言里没被报告的那些，按批准顺序（不是字典序）。 */
export function uncoveredAssertions(
  required: readonly string[],
  reported: readonly AssertionResult[],
): string[] {
  const seen = new Set(reported.map((entry) => normaliseAssertionId(entry.id) ?? entry.id));
  return required
    .map((raw) => normaliseAssertionId(raw) ?? raw)
    .filter((id) => !seen.has(id));
}

/* ------------------------------------------------------------------ */
/* 可比性                                                             */
/* ------------------------------------------------------------------ */

/** 两次验证之间允许不同、因而不参与比较的字段。 */
export const VOLATILE_VERIFICATION_FIELDS = ["startedAt", "finishedAt", "durationMs"] as const;

export type VerificationField = keyof VerificationRecord;

/**
 * 指出两次验证之间的差异字段。
 *
 * 「同一候选重复验证输出一致」这条验收，如果只写成一个 `expect(a).toEqual(b)`
 * 的断言，失败时只会告诉你「不一样」；这个函数给出的是「哪几个字段不一样」，
 * 那才是复核方真正要的信息。
 *
 * 时间字段与耗时天然不同，永远跳过——它们不是结论的一部分。
 */
export function diffVerification(
  left: VerificationRecord,
  right: VerificationRecord,
): VerificationField[] {
  const fields = Object.keys(left) as VerificationField[];
  const volatile = new Set<string>(VOLATILE_VERIFICATION_FIELDS);
  const differing: VerificationField[] = [];
  for (const field of fields) {
    if (volatile.has(field)) continue;
    if (!sameValue(left[field], right[field])) differing.push(field);
  }
  return differing;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((entry, index) => sameValue(entry, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.join("\u0000") !== rightKeys.join("\u0000")) return false;
    return leftKeys.every((key) => sameValue(left[key], right[key]));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 摘要                                                               */
/* ------------------------------------------------------------------ */

/**
 * SHA-256。
 *
 * 契约包不依赖 Node 的 `crypto`——它同时被浏览器端读——所以这里用纯
 * TypeScript 实现。只吃字节数组，长度与编码都固定。
 */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? utf8Bytes(input) : input;
  return bytesToHex(sha256(bytes));
}

function utf8Bytes(text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(message: Uint8Array): Uint8Array {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const length = message.length;
  const bitLength = length * 8;
  // `0x80` (1 byte) + the 64-bit length (8 bytes) is 9 bytes of overhead, but a
  // message that already leaves room for those 9 bytes in its final block must
  // not gain another one. `length + 8` (not `+ 9`) is the count that decides how
  // many blocks are needed: at `length % 64 === 55` the old `+ 9` allocated an
  // extra all-zero block and produced a digest that matched no other SHA-256.
  const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
  padded.set(message);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!;
    let e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, h[i]!);
  return out;
}

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** argv 的指印：让人能引用「跑的是哪条命令」而不必贴一整个数组。 */
export function commandFingerprint(argv: readonly string[]): string {
  return sha256Hex(argv.join("\u0000"));
}
