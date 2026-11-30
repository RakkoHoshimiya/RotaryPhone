/**
 * 把一次运行的成果封成「可独立复核」的候选提交和一个 Git bundle。
 *
 * 这一单站在两道门之间：G07 已经数清了改了什么，G05 的看门狗已经证明了
 * 容器停了。本模块做的是**取证**——在证明停稳之后，把工作树变成一条确定
 * 的提交，再打成一个脱离本机也能重建的包。
 *
 * 四条规则，每条都对应一次真实的翻车：
 *
 * 1. **没有退出证明就没有候选。** 容器还在跑的时候 `git add` 进来的内容，
 *    可能只是写到一半的产物；`git commit` 之后它看起来就跟完成品一模一样。
 *    所以 `sealCandidate` 只认宿主侧的退出观察（与 RP-Q06 同一组受信来源），
 *    而且要求退出码在手——只有「退出了，退出码是 3」才排除了被外部杀掉。
 *
 * 2. **提交之后再验一次工作树是干净的。** 这是本模块最便宜也最有效的一道
 *    自检：如果 commit 之后 `git status` 又有改动，说明有别的东西还在写
 *    （后台进程、编辑器、agent 残留）。这种情况下打出来的 bundle 只包含
 *    提交那一刻的内容，而报告里写的却是「全部改动」——两者对不上，比不封
 *    存更糟。
 *
 * 3. **bundle 用固定 base 作前提，不用 `--all`。** `base..candidate` 的包
 *    只带这一段历史，前提是 `base` 已经在那台机器上（由 G01 的镜像提供）。
 *    这样包的体积跟本次改动成正比，而不是跟仓库年龄成正比；同时
 *    `git bundle verify` 会亲手检查前提是否齐备，缺了它就不敢说「可重建」。
 *
 * 4. **提交身份与时间来自退出证明，不来自本机时钟。** 同一份 base、同一份
 *    改动、同一份退出证明，重封一次应当得到同一个 SHA。用 `new Date()` 会
 *    让每次重封都变成一条新提交，复核方也就无从确认他看到的就是当初那条。
 *
 * Git 全程走 `execFile` + argv 数组，`core.hooksPath=/dev/null`（G07 的
 * `readArgs` 已经写好），因此项目里提交的 hook 一行也跑不起来。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { collectChanges, readArgs } from "./changes.ts";
import type { GitCommand, GitResult, GitRunner } from "./mirror.ts";

export type { GitCommand, GitResult, GitRunner } from "./mirror.ts";

export const SEAL_FAILURES = [
  "invalid-input",
  "not-a-repository",
  "exit-proof-missing",
  "exit-proof-refused",
  "workspace-still-open",
  "nothing-to-seal",
  "command-failed",
  "dirty-after-seal",
  "bundle-failed",
  "io-failed",
] as const;

export type SealFailure = (typeof SEAL_FAILURES)[number];

export class SealError extends Error {
  readonly reason: SealFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: SealFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SealError";
    this.reason = reason;
    this.details = details;
  }
}

/**
 * 受信的退出观察来源。
 *
 * 与 RP-Q06 的 `DEFINITIVE_SOURCES` 是同一组，理由也同一句话：`runner-reported`
 * 是那个已经死掉的 worker 最后说的话，恰恰最不该拿来给它的产物背书。
 */
export const SEAL_TRUSTED_SOURCES = ["native-oci-exit", "supervisor-observed"] as const;

export type SealTrustedSource = (typeof SEAL_TRUSTED_SOURCES)[number];

export const DEFAULT_SEAL_BUNDLE_NAME = "candidate.bundle";
/**
 * 打包时临时指向候选的引用名。
 *
 * `git bundle create` 只接受 ref；给裸对象名会报 "Refusing to create empty
 * bundle"。用一条 `refs/rotaryphone/` 下的引用既满足它，又不会跟人用的
 * 分支/tag 撞名，打完立刻删。
 */
export const SEAL_REF = "refs/rotaryphone/seal/candidate";
export const MAX_COMMIT_COUNT = 10_000;
export const MAX_COMMIT_MESSAGE_LENGTH = 2000;

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertSha(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new SealError(
      "invalid-input",
      `${field} 必须是完整的 40 位或 64 位十六进制提交对象名，不接受缩写或 ref`,
      { field },
    );
  }
  return value;
}

function assertDirectory(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new SealError("invalid-input", `${field} 必须是非空路径`, { field });
  }
  if (!isAbsolute(value)) {
    // 相对路径会随调用者的 cwd 飘，封存结果就不可重建了。
    throw new SealError("invalid-input", `${field} 必须是绝对路径`, { field, value });
  }
  return value;
}

function assertRunId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) {
    throw new SealError("invalid-input", "runId 必须是 1–64 位字母数字与 . _ -", { field: "runId" });
  }
  return value;
}

/** 本机时钟只用来记录「封存发生在这个时刻」，不参与任何判定。 */
function asDate(value: unknown, field: string): Date {
  if (value === undefined || value === null) {
    throw new SealError("invalid-input", `${field} 缺失`, { field });
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new SealError("invalid-input", `${field} 不是可解析的时间点`, { field, value });
  }
  return date;
}

/**
 * 宿主侧交来的退出证明。
 *
 * 这里只取封存需要的那几项：G05 的 `ExitProof` 原样传进来即可，多出来的
 * 字段（`graceUsedMs`、`pidSuspected` 等）会被忽略而不是被拒绝——封存不该
 * 因为看门狗多记了一个诊断字段就罢工。
 */
export interface SealExitProof {
  readonly status: string;
  readonly exitCode: number | null;
  readonly source: string;
  readonly observedAt?: string | Date;
  readonly jobId?: string;
  readonly containerId?: string;
  readonly fence?: string | number;
}

export interface SealWorkspace {
  /** 运行的工作树根目录（G02 建的那个）。绝对路径。 */
  readonly workingDirectory: string;
  /** bundle 落盘目录；默认放在工作树旁边而不是里面（放里面有被 `git add` 收进去的风险）。 */
  readonly bundleDirectory?: string;
  /** bundle 文件名；默认 `candidate.bundle`。 */
  readonly bundleName?: string;
  readonly runId?: string;
  /**
   * 容器是否还在写这份工作树。`true` 直接拒绝——这是「已停止后台写入」
   * 那条要求最直接的表达。`undefined` 视为「调用方已经从退出证明上确认过」。
   */
  readonly jobStillRunning?: boolean;
}

export interface SealChange {
  readonly status: string;
  readonly path: string;
  readonly from?: string;
  /** `commit` 是本次运行提交进去的；`index` / `worktree` 是提交之后又被改的。 */
  readonly origin?: string;
  readonly untracked?: boolean;
}

export interface SealedCandidate {
  readonly runId: string | null;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly bundlePath: string;
  readonly bundleSha256: string;
  readonly bundleBytes: number;
  /** bundle 需要哪些前提提交才能导入；永远是 `[baseSha]`。 */
  readonly prerequisites: readonly string[];
  /** 封存这一下新增的提交数；0 表示工作树本来就已提交。 */
  readonly commitsSealed: number;
  /** `base..candidate` 范围内的提交数（含本次封存的）。 */
  readonly commitCount: number;
  readonly changeCount: number;
  readonly changes: readonly SealChange[];
  readonly sealedAt: string;
  readonly exitSource: string;
  readonly exitObservedAt: string;
}

export interface SealDeps {
  readonly runner?: GitRunner;
  readonly now?: () => Date;
  readonly gitHome?: string;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  /** 最多允许 `base..candidate` 有多少条提交；超了多半是 base 给错了。 */
  readonly maxCommits?: number;
}

/* ================================================================== */
/* Git 调用                                                            */
/* ================================================================== */

/**
 * 与 G07 同一套安全带：`--no-optional-locks`、禁用 hook、禁用 fsmonitor、
 * `--literal-pathspecs`。封存会写对象库，所以这里比只读那边更要紧：
 * `core.hooksPath` 一旦生效，项目里提交的 `pre-commit` 就能在容器之外跑起来。
 */
function sealArgs(workingDirectory: string, args: readonly string[]): GitCommand {
  return readArgs(workingDirectory, args);
}

async function invoke(
  runner: GitRunner,
  workingDirectory: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): Promise<GitResult> {
  const base = sealArgs(workingDirectory, args);
  return runner(env === undefined ? base : { ...base, env });
}

async function gitText(
  runner: GitRunner,
  workingDirectory: string,
  args: readonly string[],
  label: string,
  env?: Readonly<Record<string, string>>,
): Promise<string> {
  const result = await invoke(runner, workingDirectory, args, env);
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim().slice(0, 2000);
    const notRepo = /not a git repository/i.test(stderr);
    throw new SealError(
      notRepo ? "not-a-repository" : "command-failed",
      `git ${label} 失败（退出码 ${result.exitCode}）：${stderr}`,
      { exitCode: result.exitCode, stderr, args: [...args] },
    );
  }
  return result.stdout;
}

async function headSha(runner: GitRunner, workingDirectory: string): Promise<string> {
  const raw = (await gitText(runner, workingDirectory, ["rev-parse", "HEAD"], "rev-parse HEAD")).trim();
  if (!SHA_PATTERN.test(raw)) {
    throw new SealError("not-a-repository", `HEAD 没有指向一个提交对象：${raw}`, { head: raw });
  }
  return raw;
}

async function commitCount(
  runner: GitRunner,
  workingDirectory: string,
  from: string,
  to: string,
): Promise<number> {
  const raw = (
    await gitText(runner, workingDirectory, ["rev-list", "--count", `${from}..${to}`], "rev-list --count")
  ).trim();
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new SealError("command-failed", `git rev-list 给出的提交数无法解析：${raw}`, { raw });
  }
  return count;
}

async function assertAncestor(
  runner: GitRunner,
  workingDirectory: string,
  ancestor: string,
  descendant: string,
): Promise<void> {
  const result = await invoke(runner, workingDirectory, [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.exitCode === 0) return;
  if (result.exitCode === 1) {
    throw new SealError(
      "invalid-input",
      `base ${ancestor} 不是 ${descendant} 的祖先；两者的差集不是「本次运行改了什么」`,
      { baseSha: ancestor, headSha: descendant },
    );
  }
  throw new SealError("command-failed", `git merge-base 失败（退出码 ${result.exitCode}）`, {
    stderr: result.stderr.trim().slice(0, 2000),
  });
}

/* ================================================================== */
/* 退出证明                                                            */
/* ================================================================== */

interface ProofVerdict {
  readonly source: SealTrustedSource;
  readonly exitCode: number;
  readonly observedAt: Date;
}

/**
 * 退出证明的三道检查，顺序即语义：
 *
 * 1. 有没有——没有就是 `exit-proof-missing`。缺证明意味着调用方跳过了 G05，
 *    而不是「恰好没记」。
 * 2. 是不是真的退了——`status !== "exited"` 或没有退出码都算没证明。
 * 3. 那句「退了」是谁说的——只认宿主侧来源。
 */
function readExitProof(raw: unknown, fallbackNow: Date): ProofVerdict {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    throw new SealError(
      "exit-proof-missing",
      "缺少退出证明：容器没有确认停止之前不能封存候选",
      { field: "exitProof" },
    );
  }
  const proof = raw as Partial<SealExitProof>;
  if (typeof proof.source !== "string" || !(SEAL_TRUSTED_SOURCES as readonly string[]).includes(proof.source)) {
    throw new SealError(
      "exit-proof-refused",
      `只有宿主侧的观察（${SEAL_TRUSTED_SOURCES.join("、")}）能证明容器停了；收到的是 ${String(proof.source)}`,
      { reason: "untrusted-source", source: proof.source ?? null },
    );
  }
  if (proof.status !== "exited") {
    throw new SealError(
      "exit-proof-refused",
      `容器状态是 ${String(proof.status)}，不是 exited；没停下来的工作树不能封存`,
      { reason: "not-exited", status: proof.status ?? null },
    );
  }
  if (proof.exitCode === null || proof.exitCode === undefined) {
    throw new SealError(
      "exit-proof-refused",
      "退出证明里没有退出码：「它退出了」与「它自己退的」是两件事",
      { reason: "exit-code-missing", status: proof.status },
    );
  }
  if (
    typeof proof.exitCode !== "number" ||
    !Number.isInteger(proof.exitCode) ||
    proof.exitCode < 0 ||
    proof.exitCode > 255
  ) {
    throw new SealError("invalid-input", "exitCode 必须是 0–255 之间的整数", {
      field: "exitCode",
      value: proof.exitCode,
    });
  }
  const observedAt =
    proof.observedAt === undefined || proof.observedAt === null
      ? fallbackNow
      : asDate(proof.observedAt, "exitProof.observedAt");
  return {
    source: proof.source as SealTrustedSource,
    exitCode: proof.exitCode,
    observedAt,
  };
}

/* ================================================================== */
/* bundle                                                              */
/* ================================================================== */

export interface SealFs {
  readFile(path: string): Promise<Uint8Array>;
  stat(path: string): Promise<{ size: number }>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const defaultFs: SealFs = {
  readFile: (path) => readFile(path),
  stat: async (path) => ({ size: (await stat(path)).size }),
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
};

export function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * `git bundle verify` 的退出码就是答案。
 *
 * 不解析它的输出：那几行文案在 Git 各版本之间改过措辞，而「前提齐不齐」
 * 这件事 Git 已经用退出码回答过了。解析文案只会带来一种失败模式——把
 * 好包判成坏的。
 */
async function verifyBundle(
  runner: GitRunner,
  workingDirectory: string,
  bundlePath: string,
): Promise<void> {
  const result = await invoke(runner, workingDirectory, ["bundle", "verify", bundlePath]);
  if (result.exitCode === 0) return;
  throw new SealError("bundle-failed", `git bundle verify 拒绝了刚打出来的包：${result.stderr.trim().slice(0, 2000)}`, {
    bundlePath,
    exitCode: result.exitCode,
  });
}

/**
 * 打一个「候选 + 前提」的 bundle。
 *
 * 这里必须绕一下：`git bundle create <file> <sha>` 在**只给对象名**时会被
 * Git 判成「空 bundle」并拒绝（"Refusing to create empty bundle"），哪怕
 * 那个对象确实存在、确实是 HEAD。它要的是一个 *ref*——bundle 是给人搬运
 * 引用用的，不是搬对象用的。
 *
 * 所以先建一条临时引用指向候选，打完包立刻删掉。这样：
 * - 包里只有一条 ref，就是候选本身；
 * - `--not <base>` 让 base 变成包的前提（prerequisite），体积只跟改动成正比；
 * - 仓库里不留任何多余引用——封存不该改变仓库的可观察状态。
 */
async function bundleCandidate(
  runner: GitRunner,
  workingDirectory: string,
  bundlePath: string,
  candidateSha: string,
  baseSha: string,
): Promise<void> {
  const ref = SEAL_REF;
  await gitText(runner, workingDirectory, ["update-ref", ref, candidateSha], "update-ref");
  try {
    await gitText(
      runner,
      workingDirectory,
      ["bundle", "create", bundlePath, ref, "--not", baseSha],
      "bundle create",
    );
  } finally {
    // 删引用失败不该让封存失败：包已经写好了，多余的引用只是噪音。
    await invoke(runner, workingDirectory, ["update-ref", "-d", ref]);
  }
}

/* ================================================================== */
/* 提交前后各采集一次                                                  */
/* ================================================================== */

/**
 * `collectChanges` 把 Git 的失败包成它自己的 `ChangeError`。封存这一层要是
 * 原样放出去，调用方就得同时认识两套错误类型——所以在这里统一收编成
 * `SealError`，理由字段带上原来的 `reason`，排查时不会丢信息。
 */
async function changesFor(
  input: Parameters<typeof collectChanges>[0],
  options: Parameters<typeof collectChanges>[1],
): Promise<Awaited<ReturnType<typeof collectChanges>>> {
  try {
    return await collectChanges(input, options);
  } catch (error) {
    if (error instanceof SealError) throw error;
    const failure = error as { reason?: unknown; details?: unknown; message?: string };
    const reason = typeof failure.reason === "string" ? failure.reason : "command-failed";
    throw new SealError(
      reason === "not-a-repository" ? "not-a-repository" : "command-failed",
      `读取工作树变更失败：${failure.message ?? String(error)}`,
      { changeReason: reason, changeDetails: failure.details ?? null },
    );
  }
}

/* ================================================================== */
/* 封存                                                                */
/* ================================================================== */

function commitMessage(runId: string | null, exitCode: number, exitSource: string): string {
  const head = runId === null ? "rotaryphone: sealed candidate" : `rotaryphone: sealed candidate for ${runId}`;
  const body = [
    "",
    `封存来自宿主侧退出证明（${exitSource}，退出码 ${exitCode}）。`,
    "它与 base 的差集就是这次运行的全部改动。",
  ].join("\n");
  return `${head}\n${body}`.slice(0, MAX_COMMIT_MESSAGE_LENGTH);
}

/**
 * 把工作树变成候选提交，并打成一个可独立导入的 bundle。
 *
 * 调用方拿到 `candidateSha` 与 `bundleSha256` 之后应当立刻把它们记进结果
 * 声明（RP-R08）与制品（RP-G09）；本模块不写任何控制面数据，它只造证据。
 */
export async function sealCandidate(
  deps: SealDeps,
  workspace: SealWorkspace,
  baseShaInput: string,
  exitProof: SealExitProof | null | undefined,
): Promise<SealedCandidate> {
  const workingDirectory = assertDirectory(workspace.workingDirectory, "workspace.workingDirectory");
  const baseSha = assertSha(baseShaInput, "baseSha");
  const runId = assertRunId(workspace.runId);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw new SealError("invalid-input", "now 不是有效的时间点");

  if (workspace.jobStillRunning === true) {
    throw new SealError(
      "workspace-still-open",
      "作业容器仍在运行：工作树还可能被写入，现在取证只会取到半成品",
      { workingDirectory, runId },
    );
  }

  const verdict = readExitProof(exitProof, now);

  const fs = defaultFs;
  const runner: GitRunner = deps.runner ?? createSealRunner(deps);
  const maxCommits = deps.maxCommits ?? MAX_COMMIT_COUNT;
  if (!Number.isSafeInteger(maxCommits) || maxCommits < 1) {
    throw new SealError("invalid-input", "maxCommits 必须是正整数", { maxCommits });
  }

  // 先把落地位置算出来并验完，再动工作树：参数错了不该已经留下一条提交。
  const bundleDirectory = workspace.bundleDirectory ?? join(dirname(workingDirectory), "bundles");
  const bundleName = workspace.bundleName ?? DEFAULT_SEAL_BUNDLE_NAME;
  if (bundleName.includes("/") || bundleName.includes("\\") || bundleName === "." || bundleName === "..") {
    throw new SealError("invalid-input", "bundleName 必须是单个文件名，不能含路径分隔符", {
      field: "bundleName",
      bundleName,
    });
  }
  const bundlePath = join(bundleDirectory, bundleName);

  /* --- 1. 工作树必须就是那个仓库，且 base 在它的历史里 ------ */

  const startHead = await headSha(runner, workingDirectory);
  await assertAncestor(runner, workingDirectory, baseSha, startHead);
  const startCount = await commitCount(runner, workingDirectory, baseSha, startHead);
  if (startCount > maxCommits) {
    throw new SealError(
      "invalid-input",
      `base 到 HEAD 之间已有 ${startCount} 条提交，超过上限 ${maxCommits}；多半是 base 给错了`,
      { baseSha, headSha: startHead, commitCount: startCount, maxCommits },
    );
  }

  /* --- 2. 提交之前先看清楚改了什么 -------------------------- */

  const changeOptions = { runner, maxOutputBytes: deps.maxOutputBytes, timeoutMs: deps.timeoutMs };
  const before = await changesFor(
    {
      baseSha,
      candidateSha: startHead,
      workingDirectory,
      allowedPaths: [""],
    },
    changeOptions,
  );

  if (before.conflicts.length > 0) {
    throw new SealError(
      "dirty-after-seal",
      `工作树里有未解决的冲突（${before.conflicts.slice(0, 5).join("、")}），不能作为候选`,
      { conflicts: [...before.conflicts] },
    );
  }

  /* --- 3. 没改动就显式说不，而不是封一个空候选 --------------- */

  if (before.empty && startCount === 0) {
    throw new SealError(
      "nothing-to-seal",
      "这次运行没有产生任何改动：base 与工作树完全一致，没有可封存的候选",
      { reason: "no-changes", baseSha, headSha: startHead, workingDirectory },
    );
  }

  /* --- 4. 把未提交的改动变成一条提交 ------------------------ */

  let commitsSealed = 0;
  let candidateSha = startHead;

  const dirtyIndex = before.originCounts.index > 0;
  const dirtyWorktree = before.originCounts.worktree > 0 || before.untracked.length > 0;

  if (dirtyIndex || dirtyWorktree) {
    await gitText(runner, workingDirectory, ["add", "--all", "--", "."], "add --all");
    // `--quiet` 的退出码就是「有没有东西要提交」：1 表示没有。
    const staged = await invoke(runner, workingDirectory, ["diff", "--cached", "--quiet"]);
    if (staged.exitCode === 1) {
      const env = {
        GIT_AUTHOR_NAME: "RotaryPhone Runner",
        GIT_AUTHOR_EMAIL: "runner@rotaryphone.invalid",
        GIT_COMMITTER_NAME: "RotaryPhone Runner",
        GIT_COMMITTER_EMAIL: "runner@rotaryphone.invalid",
        GIT_AUTHOR_DATE: verdict.observedAt.toISOString(),
        GIT_COMMITTER_DATE: verdict.observedAt.toISOString(),
      };
      await gitText(
        runner,
        workingDirectory,
        ["commit", "--no-verify", "--no-gpg-sign", "-m", commitMessage(runId, verdict.exitCode, verdict.source)],
        "commit",
        env,
      );
      candidateSha = await headSha(runner, workingDirectory);
      commitsSealed = 1;
    } else if (staged.exitCode !== 0) {
      throw new SealError("command-failed", `git diff --cached 失败（退出码 ${staged.exitCode}）`, {
        stderr: staged.stderr.trim().slice(0, 2000),
      });
    }
  }

  /* --- 5. 提交之后工作树必须还是干净的 ---------------------- */

  const after = await changesFor(
    { baseSha, candidateSha, workingDirectory, allowedPaths: [""] },
    changeOptions,
  );

  if (after.originCounts.index > 0 || after.originCounts.worktree > 0 || after.untracked.length > 0) {
    // 刚提交完又有改动，只可能是别的东西还在写这份树。这种时候打出来的
    // bundle 只包含提交那一刻的内容，而报告里写的是「全部改动」。
    throw new SealError(
      "dirty-after-seal",
      "封存提交之后工作树又出现了改动：有别的东西仍在写入，候选不可信",
      {
        indexCount: after.originCounts.index,
        worktreeCount: after.originCounts.worktree,
        untracked: [...after.untracked],
      },
    );
  }

  const totalCommits = await commitCount(runner, workingDirectory, baseSha, candidateSha);
  if (totalCommits > maxCommits) {
    throw new SealError(
      "invalid-input",
      `base 到候选之间共有 ${totalCommits} 条提交，超过上限 ${maxCommits}`,
      { baseSha, candidateSha, commitCount: totalCommits, maxCommits },
    );
  }

  /* --- 6. 打包：只需要 base..candidate 这一段 ---------------- */

  try {
    await fs.mkdir(bundleDirectory);
  } catch (error) {
    throw new SealError("io-failed", `无法创建 bundle 目录 ${bundleDirectory}：${(error as Error).message}`, {
      bundleDirectory,
    });
  }

  // 先写到 .partial 再改名：半截的 bundle 一旦被别人看到就会被当成证据。
  const partial = `${bundlePath}.partial`;
  await bundleCandidate(runner, workingDirectory, partial, candidateSha, baseSha);
  await verifyBundle(runner, workingDirectory, partial);

  let bytes: Uint8Array;
  let size: number;
  try {
    bytes = await fs.readFile(partial);
    size = (await fs.stat(partial)).size;
  } catch (error) {
    throw new SealError("io-failed", `无法读取刚生成的 bundle：${(error as Error).message}`, { partial });
  }
  if (bytes.byteLength !== size) {
    throw new SealError("io-failed", `bundle 大小前后不一致（读到 ${bytes.byteLength}，stat 说 ${size}）`, {
      partial,
    });
  }

  try {
    await fs.rename(partial, bundlePath);
  } catch (error) {
    throw new SealError("io-failed", `无法把 bundle 落到位：${(error as Error).message}`, {
      partial,
      bundlePath,
    });
  }

  // 变更清单来自提交后的那次采集：`commit` 起源的行就是这次运行的全部改动，
  // `index` / `worktree` 的行在上面已经被判成「还有东西在写」并拦下了。
  const changes: SealChange[] = after.changes
    .filter((change) => change.origin === "commit")
    .map((change) => {
      const base = { status: change.status, path: change.path };
      return change.from === undefined
        ? { ...base, origin: change.origin, untracked: false }
        : { ...base, from: change.from, origin: change.origin, untracked: false };
    });

  return {
    runId,
    baseSha,
    candidateSha,
    bundlePath,
    bundleSha256: sha256Of(bytes),
    bundleBytes: size,
    prerequisites: [baseSha],
    commitsSealed,
    commitCount: totalCommits,
    changeCount: changes.length,
    changes,
    sealedAt: now.toISOString(),
    exitSource: verdict.source,
    exitObservedAt: verdict.observedAt.toISOString(),
  };
}

/**
 * 默认的 Git 启动器：参数数组、清理过的环境、硬超时与输出上限。
 *
 * 与 G07 的实现是同一种写法，但**不注入 `--literal-pathspecs` 之外的任何
 * 项目可控配置**：封存会写对象库，任何一条来自仓库的配置都可能改变写进去
 * 的东西。
 */
export function createSealRunner(deps: SealDeps): GitRunner {
  const maxOutputBytes = deps.maxOutputBytes ?? 4 * 1024 * 1024;
  const timeoutMs = deps.timeoutMs ?? 60_000;
  const gitHome = deps.gitHome ?? "/var/empty/rotaryphone-git";
  return async (command): Promise<GitResult> => {
    const { execFile } = await import("node:child_process");
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: gitHome,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      SSH_ASKPASS: "/bin/false",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      PAGER: "cat",
      TZ: "UTC",
      ...(command.env ?? {}),
    };
    return new Promise<GitResult>((resolvePromise, reject) => {
      const child = execFile(
        "git",
        command.args as string[],
        {
          cwd: command.cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          if (error !== null && (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(new SealError("command-failed", `Git 输出超过 ${maxOutputBytes} 字节，已终止`));
            return;
          }
          if (error !== null && typeof (error as { code?: unknown }).code === "string") {
            reject(new SealError("command-failed", `无法启动 Git：${String((error as Error).message)}`));
            return;
          }
          const exitCode = error === null ? 0 : Number((error as { code?: number }).code ?? 1);
          resolvePromise({ stdout, stderr, exitCode });
        },
      );
      child.on("error", (error) => {
        reject(new SealError("command-failed", `无法启动 Git：${error.message}`));
      });
    });
  };
}

/* ================================================================== */
/* 复核                                                                */
/* ================================================================== */

export interface BundleInspection {
  readonly candidateSha: string;
  readonly baseSha: string;
  readonly bundleSha256: string;
  readonly bundleBytes: number;
  readonly commitCount: number;
  readonly changeCount: number;
}

/**
 * 拿一份 bundle 去一台「什么都没记住」的机器上复核。
 *
 * 步骤与复核方会做的事一模一样：克隆一份 base、把 bundle 取进来、核对
 * `FETCH_HEAD` 是不是那条候选、再数一遍 `base..candidate` 的改动。任何一步
 * 对不上都抛错——`SealedCandidate` 里的字段是自述，这里才是复核。
 *
 * 说明：这不是控制面的接口，是给 RP-V01 与运维脚本用的复核工具。
 */
export async function inspectBundle(
  deps: SealDeps,
  options: {
    readonly bundlePath: string;
    readonly baseSha: string;
    readonly candidateSha: string;
    /** 已经含 base 的本地克隆目录；由调用方准备好（通常来自 G01 的镜像）。 */
    readonly clonePath: string;
  },
): Promise<BundleInspection> {
  const runner: GitRunner = deps.runner ?? createSealRunner(deps);
  const baseSha = assertSha(options.baseSha, "baseSha");
  const candidateSha = assertSha(options.candidateSha, "candidateSha");
  const bundlePath = assertDirectory(options.bundlePath, "bundlePath");
  const clonePath = assertDirectory(options.clonePath, "clonePath");

  await verifyBundle(runner, clonePath, bundlePath);
  await gitText(
    runner,
    clonePath,
    ["fetch", "--quiet", "--no-tags", bundlePath, SEAL_REF],
    "fetch",
  );
  const fetched = (await gitText(runner, clonePath, ["rev-parse", "FETCH_HEAD"], "rev-parse FETCH_HEAD")).trim();
  if (fetched !== candidateSha) {
    throw new SealError(
      "bundle-failed",
      `bundle 里的顶端提交是 ${fetched}，与声明的候选 ${candidateSha} 不一致`,
      { expected: candidateSha, actual: fetched },
    );
  }

  const resolvedBase = (await gitText(runner, clonePath, ["rev-parse", `${baseSha}^{commit}`], "rev-parse base")).trim();
  if (resolvedBase !== baseSha) {
    throw new SealError("bundle-failed", `bundle 的 base 前提 ${baseSha} 无法解析`, {
      expected: baseSha,
      actual: resolvedBase,
    });
  }

  const bytes = await readFile(bundlePath);
  const count = await commitCount(runner, clonePath, baseSha, candidateSha);
  const diff = await gitText(
    runner,
    clonePath,
    ["diff", "--name-status", "-z", "--no-renames", baseSha, candidateSha],
    "diff --name-status",
  );
  const fields = diff.split("\0").filter((entry) => entry !== "");
  const changeCount = Math.floor(fields.length / 2);

  return {
    candidateSha,
    baseSha,
    bundleSha256: sha256Of(bytes),
    bundleBytes: bytes.byteLength,
    commitCount: count,
    changeCount,
  };
}
