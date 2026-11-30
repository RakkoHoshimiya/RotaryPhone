/**
 * 独立测试工作区：拿一个候选提交，在一个干净的目录里跑受信的验证用例。
 *
 * 这一单的关键词是**独立**。写代码的那个容器、那个 agent、那个工作区，到
 * 这里全部作废；验证跑在另一个目录里，跑的是从发布包取来的用例，结论只
 * 记在别人能复核的地方。
 *
 * 五条规则，每条都对应一次真实的翻车：
 *
 * 1. **命令与用例只来自发布包。** 候选提交里同名的 profile 文件一律不读。
 *    一个能把 `expect(x).toBe(1)` 改成 `expect(true).toBe(true)` 的作者，
 *    同样能把自己那份「必选断言清单」删空——只要我们从候选里读配置。
 *    所以 profile 带一个来源标记，非 `published` 直接拒。
 *
 * 2. **用例放在候选路径之外。** 受信用例从 `suiteRoot` 读，工作树里那份
 *    是同名文件的另一份拷贝，与判定无关。用例树的摘要要跟发布包里记的
 *    `suiteDigest` 对得上，否则「受信」两个字没有内容。
 *
 * 3. **待测 SHA 是钉子。** 克隆、取 bundle、checkout 之后各核一次
 *    `rev-parse`；跑完再核一次。跑了之后 HEAD 变了，说明这个测试进程改写了
 *    历史——那这次的观测定性为环境错误，不是被测代码的对错。
 *
 * 4. **超时与退出码分开报。** 被期限杀掉的进程退出码常常是 137；把它记成
 *    「失败」等于把「我们等不起」说成「代码坏了」。
 *
 * 5. **自报不算数。** 断言结果只认受信用例按固定行协议打出来的那几行
 *    （`ASSERT <ID> <outcome> [detail]`），别的输出一律进日志。仓库自带的
 *    测试作为辅助结果单列，从不参与判定。
 *
 * Git 与进程全程走 argv 数组、清理过的环境、硬超时，`core.hooksPath=/dev/null`，
 * 因此候选里提交的 hook 一行也跑不起来。
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";

import {
  MAX_ASSERTIONS,
  MAX_ASSERTION_ID_LENGTH,
  assertVerificationRecord,
  commandFingerprint,
  judgeVerification,
  normaliseAssertionId,
  profileFingerprint,
  sha256Hex,
  uncoveredAssertions,
  type AssertionResult,
  type RepositoryCheck,
  type VerificationProfile,
  type VerificationRecord,
  type VerificationRefusal,
} from "@rotaryphone/contracts/quality/verification-result";

import { SEAL_REF } from "../git/seal-candidate.ts";

/* ------------------------------------------------------------------ */
/* 词汇表                                                             */
/* ------------------------------------------------------------------ */

/** 拒绝执行或执行中断的理由。前八个是「没跑」，后两个是「跑了但没法信」。 */
export const INDEPENDENT_TEST_FAILURES = [
  "invalid-input",
  "profile-mismatch",
  "suite-digest-mismatch",
  "candidate-not-in-bundle",
  "candidate-sha-mismatch",
  "workspace-not-free",
  "command-not-approved",
  "offline-network",
  "head-drift",
  "io-failed",
] as const;

export type IndependentTestFailure = (typeof INDEPENDENT_TEST_FAILURES)[number];

export class IndependentTestError extends Error {
  readonly reason: IndependentTestFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: IndependentTestFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "IndependentTestError";
    this.reason = reason;
    this.details = details;
  }
}

/** 测试跑目录下的三个子目录。名字写死，运维不必猜。 */
export const WORKSPACE_LAYOUT = {
  work: "work",
  logs: "logs",
  task: "task",
} as const;

/** 默认期限。验证用例跑十分钟还没完，基本上说明它挂住了。 */
export const DEFAULT_TEST_TIMEOUT_MS = 10 * 60 * 1000;

/** 仓库自测的期限短一些：它只是辅助信息。 */
export const DEFAULT_REPOSITORY_TIMEOUT_MS = 5 * 60 * 1000;

/** 日志字节上限。超了只截尾，不丢结论——结论来自断言行，不来自日志正文。 */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** 受信用例的行协议。别的行一律是日志。 */
export const ASSERT_LINE_PATTERN = /^ASSERT\s+(\S+)\s+(passed|failed|missing)(?:\s+(.*))?$/;

/** 测试跑 id 会成为目录名，所以不能跑出根目录。 */
const TEST_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** 候选自带 profile 的常见位置。看到了也不读，只记下来。 */
const CANDIDATE_PROFILE_PATHS = [
  ".rotaryphone/verification-profile.json",
  ".rotaryphone-profile.json",
  "verification-profile.json",
] as const;

/* ------------------------------------------------------------------ */
/* 端口                                                               */
/* ------------------------------------------------------------------ */

export interface ProcessCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface ProcessResult {
  /** 进程自己给的退出码；被杀时为 null。 */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** 起不来的话的错误文本（ENOENT 之类）。 */
  readonly spawnError: string | null;
}

/** 跑一条命令。注入是为了让测试用真进程，而部署时可以换成一个受控执行器。 */
export type ProcessRunner = (command: ProcessCommand) => Promise<ProcessResult>;

/** 跑一条 Git 命令。与应用里其它模块同一形状。 */
export type GitRunner = (command: {
  readonly args: readonly string[];
  readonly cwd?: string;
}) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

export interface VerifyCandidateDeps {
  /** 受信用例所在的根目录（部署提供，候选看不到）。 */
  readonly suiteRoot: string;
  /** 已经含 base 的受信克隆目录。bundle 只带 `base..candidate` 这一段。 */
  readonly clonePath: string;
  /** 测试跑目录的根。每次测试跑在它下面拿一个新目录。 */
  readonly workspaceRoot: string;
  readonly run?: ProcessRunner;
  readonly git?: GitRunner;
  readonly now?: () => Date;
  readonly maxLogBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
}

/* ------------------------------------------------------------------ */
/* 输入与输出                                                         */
/* ------------------------------------------------------------------ */

/** 候选：一个 bundle 加上它声称的那两个提交。 */
export interface CandidateRef {
  readonly bundlePath: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  /** bundle 的摘要；会在读进来之后重新算一遍。 */
  readonly bundleSha256: string;
}

export interface VerifyCandidateInput {
  readonly testRunId: string;
  readonly candidateRef: CandidateRef;
  /** 批准过的验证配置，来自发布包。 */
  readonly profile: VerificationProfile;
  /** profile 从哪来。只接受 `published`；候选自带的会被拒。 */
  readonly profileSource: "published" | "candidate" | "job";
  /** 发布包里记的 profile 指印；给不出就在这一层算一个。 */
  readonly approvedProfileDigest?: string;
  /** 仓库自测的命令。**辅助**，不参与判定。 */
  readonly repositoryCommand?: readonly string[];
  readonly timeoutMs?: number;
  readonly repositoryTimeoutMs?: number;
  readonly note?: string;
}

export interface VerifyCandidateDetails {
  readonly testRunId: string;
  readonly workspace: string;
  readonly workingDirectory: string;
  readonly checkedOutSha: string | null;
  /** 跑完之后再读一次 HEAD；与候选不一致就是被改写过的历史。 */
  readonly headAfterRun: string | null;
  readonly headDrift: boolean;
  readonly profileDigest: string;
  readonly profileSource: string;
  /** 候选提交里那个同名 profile；只看存在性，从不读内容。 */
  readonly candidateProfileIgnored: readonly string[];
  readonly suiteDirectory: string;
  readonly suiteEntry: string;
  readonly suiteDigestActual: string;
  readonly bundleSha256Actual: string;
  readonly argvFingerprint: string;
  readonly auxiliaryResults: readonly AuxiliaryResult[];
  readonly repositoryCheck: RepositoryCheck | null;
  readonly logTail: string;
  readonly logTruncated: boolean;
  /** 输出里出现了明确的网络不可达迹象。 */
  readonly networkUnreachable: boolean;
}

export interface AuxiliaryResult {
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export interface VerifyCandidateResult {
  readonly status: VerificationRecord["status"];
  readonly record: VerificationRecord;
  readonly details: VerifyCandidateDetails;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                             */
/* ------------------------------------------------------------------ */

function assertTestRunId(raw: unknown): string {
  if (typeof raw !== "string" || !TEST_RUN_ID_PATTERN.test(raw)) {
    throw new IndependentTestError(
      "invalid-input",
      `testRunId 只能是 1 到 64 个字母、数字、点、下划线或连字符，且不能以符号开头：${String(raw).slice(0, 80)}`,
    );
  }
  if (raw === "." || raw === "..") {
    throw new IndependentTestError("invalid-input", `testRunId 不能是 ${raw}`);
  }
  return raw;
}

function assertSha(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    throw new IndependentTestError("candidate-sha-mismatch", `${field} 必须是已解析的提交标识`);
  }
  const candidate = raw.trim().toLowerCase();
  if (!SHA_PATTERN.test(candidate)) {
    throw new IndependentTestError(
      "candidate-sha-mismatch",
      `${field} 必须是完整的 40 位或 64 位十六进制提交标识；不接受缩写或 ref：${candidate.slice(0, 80) || "(空)"}`,
    );
  }
  return candidate;
}

function assertAbsolute(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !isAbsolute(raw)) {
    throw new IndependentTestError("invalid-input", `${field} 必须是绝对路径：${String(raw)}`);
  }
  return normalize(raw);
}

function insideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return normalize(candidate).startsWith(prefix);
}

/* ------------------------------------------------------------------ */
/* 默认执行器                                                         */
/* ------------------------------------------------------------------ */

/**
 * 默认的进程执行器。
 *
 * 环境变量是**白名单重建**而不是继承：`NODE_OPTIONS`、`LD_PRELOAD`、
 * `PNPM_HOME` 这些只要有一个还留着，受信用例就跑在别人布置的舞台上。
 * 网络的关断由部署（容器 profile 的 `network` 字段）保证，这里只负责不
 * 把它打开：`HTTP(S)_PROXY` 一类一律不传。
 */
export function createProcessRunner(): ProcessRunner {
  return async (command) => {
    const started = Date.now();
    return new Promise<ProcessResult>((resolve) => {
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      const child = execFile(
        command.command,
        command.args as string[],
        {
          cwd: command.cwd,
          env: command.env as NodeJS.ProcessEnv,
          timeout: command.timeoutMs,
          maxBuffer: MAX_LOG_BYTES,
          windowsHide: true,
          shell: false,
        },
        (error, out, err) => {
          stdout = typeof out === "string" ? out : String(out ?? "");
          stderr = typeof err === "string" ? err : String(err ?? "");
          const killed = (error as { killed?: boolean } | null)?.killed === true;
          const code = (error as { code?: unknown } | null)?.code;
          const spawnError = error !== null && typeof code === "string" ? String((error as Error).message) : null;
          if (killed) timedOut = true;
          const exitCode = error === null ? 0 : typeof code === "number" ? code : null;
          resolve({
            exitCode: timedOut ? null : exitCode,
            stdout,
            stderr,
            timedOut,
            durationMs: Date.now() - started,
            spawnError,
          });
        },
      );
      child.on("error", (error) => {
        resolve({
          exitCode: null,
          stdout,
          stderr,
          timedOut,
          durationMs: Date.now() - started,
          spawnError: error.message,
        });
      });
    });
  };
}

/** 默认的 Git 执行器：argv 数组、清理过的环境、硬超时。 */
export function createGitRunnerProcess(): GitRunner {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/var/empty/rotaryphone-git",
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
  };
  return async (command) =>
    new Promise((resolve, reject) => {
      execFile(
        "git",
        command.args as string[],
        {
          cwd: command.cwd,
          env,
          timeout: 60_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          if (error !== null && typeof (error as { code?: unknown }).code === "string") {
            reject(
              new IndependentTestError("io-failed", `无法启动 Git：${String((error as Error).message)}`),
            );
            return;
          }
          const exitCode = error === null ? 0 : Number((error as { code?: number }).code ?? 1);
          resolve({ stdout, stderr, exitCode });
        },
      );
    });
}

/* ------------------------------------------------------------------ */
/* 受信用例树                                                         */
/* ------------------------------------------------------------------ */

export interface SuiteTree {
  readonly relativePaths: readonly string[];
  readonly digest: string;
  readonly bytes: number;
}

/**
 * 算一棵用例树的摘要。
 *
 * 输入是「相对路径 + 内容」按路径排序拼起来：用 `mtime` 或目录项顺序都会
 * 让同一份用例在两次部署上算出不同值，那样摘要就没有意义了。
 */
export async function suiteTreeDigest(root: string): Promise<SuiteTree> {
  const files: { path: string; absolute: string }[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push({ path: relative, absolute });
      }
      // 符号链接直接跳过：一盏用例树里的链接只可能是别人塞进来的。
    }
  }
  await walk(root, "");
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of files) {
    const content = await readFile(file.absolute);
    bytes += content.byteLength;
    hash.update(file.path, "utf8");
    hash.update("\u0000", "utf8");
    hash.update(content);
    hash.update("\u0000", "utf8");
  }
  return {
    relativePaths: files.map((file) => file.path),
    digest: hash.digest("hex"),
    bytes,
  };
}

/* ------------------------------------------------------------------ */
/* 断言解析                                                           */
/* ------------------------------------------------------------------ */

/**
 * 从受信用例的输出里取断言行。
 *
 * 只认 `ASSERT <ID> <passed|failed|missing> [detail]`。别的行全部忽略——
 * 这是「自报不算数」的落点：被测进程可以让自己的输出里满是「都通过了」，
 * 但只要它不是用那套受信用例在说话，就一个字也进不了结论。
 */
export function parseAssertions(output: string): AssertionResult[] {
  const seen = new Map<string, AssertionResult>();
  for (const raw of output.split(/\r?\n/)) {
    const match = ASSERT_LINE_PATTERN.exec(raw.trim());
    if (match === null) continue;
    const id = normaliseAssertionId(match[1]);
    if (id === null || id.length > MAX_ASSERTION_ID_LENGTH) continue;
    if (seen.size >= MAX_ASSERTIONS && !seen.has(id)) continue;
    const outcome = match[2] as AssertionResult["outcome"];
    const detail = match[3]?.trim();
    // 同一标识先出现的为准：后面的行更可能是被测代码自己打出来的。
    if (seen.has(id)) continue;
    seen.set(id, detail === undefined || detail === "" ? { id, outcome } : { id, outcome, detail: detail.slice(0, 500) });
  }
  return [...seen.values()];
}

/* ------------------------------------------------------------------ */
/* 主体                                                               */
/* ------------------------------------------------------------------ */

/**
 * 在一个全新的目录里跑一次独立验证。
 *
 * 顺序是刻意的：先拒掉不该跑的东西（profile 来源、摘要、bundle），再动磁盘；
 * 先钉住 SHA，再跑命令；跑完再核一次 SHA。任何一步对不上都在留痕之后停，
 * 而不是把「大概跑过了」写成一条结果。
 */
export async function verifyCandidate(
  deps: VerifyCandidateDeps,
  input: VerifyCandidateInput,
): Promise<VerifyCandidateResult> {
  const now = deps.now ?? (() => new Date());
  const runner = deps.run ?? createProcessRunner();
  const git = deps.git ?? createGitRunnerProcess();
  const startedAt = now();

  const testRunId = assertTestRunId(input?.testRunId);
  const candidateRef = input?.candidateRef;
  if (candidateRef === null || typeof candidateRef !== "object") {
    throw new IndependentTestError("invalid-input", "candidateRef 必须是对象");
  }
  const baseSha = assertSha(candidateRef.baseSha, "baseSha");
  const candidateSha = assertSha(candidateRef.candidateSha, "candidateSha");
  if (!SHA256_PATTERN.test(String(candidateRef.bundleSha256))) {
    throw new IndependentTestError("invalid-input", "bundleSha256 必须是 64 位十六进制");
  }
  const profile = assertProfile(input.profile);

  const suiteRoot = assertAbsolute(deps.suiteRoot, "suiteRoot");
  const clonePath = assertAbsolute(deps.clonePath, "clonePath");
  const workspaceRoot = assertAbsolute(deps.workspaceRoot, "workspaceRoot");
  const bundlePath = assertAbsolute(candidateRef.bundlePath, "bundlePath");

  /* --- 1. profile 只能来自发布包 ------------------------------ */

  if (input.profileSource !== "published") {
    throw new IndependentTestError(
      "command-not-approved",
      `验证配置必须来自发布包，当前来源是 ${String(input.profileSource)}：作业与候选都不能改命令`,
      { profileSource: input.profileSource },
    );
  }
  const profileDigest = profileFingerprint(profile);
  if (input.approvedProfileDigest !== undefined && input.approvedProfileDigest !== profileDigest) {
    throw new IndependentTestError(
      "profile-mismatch",
      "这份验证配置与发布包里批准的那一份不一致",
      { approved: input.approvedProfileDigest, actual: profileDigest },
    );
  }

  /* --- 2. 受信用例树必须在，且摘要对得上 ---------------------- */

  const suiteDirectory = normalize(join(suiteRoot, profile.suiteRef));
  if (!insideRoot(suiteRoot, suiteDirectory)) {
    throw new IndependentTestError(
      "command-not-approved",
      `受信用例目录逃出了根目录：${suiteDirectory}`,
      { suiteRef: profile.suiteRef },
    );
  }
  const suiteEntry = normalize(join(suiteDirectory, profile.trustedEntry));
  if (!insideRoot(suiteDirectory, suiteEntry)) {
    throw new IndependentTestError(
      "command-not-approved",
      `受信入口逃出了用例目录：${suiteEntry}`,
      { trustedEntry: profile.trustedEntry },
    );
  }
  let suiteTree: SuiteTree;
  try {
    suiteTree = await suiteTreeDigest(suiteDirectory);
    const info = await stat(suiteEntry);
    if (!info.isFile()) {
      throw new IndependentTestError("command-not-approved", `受信入口不是文件：${suiteEntry}`);
    }
  } catch (error) {
    if (error instanceof IndependentTestError) throw error;
    throw new IndependentTestError(
      "command-not-approved",
      `受信用例不可用：${suiteDirectory}（${(error as Error).message}）`,
      { suiteDirectory },
    );
  }
  if (suiteTree.digest !== profile.suiteDigest) {
    throw new IndependentTestError(
      "suite-digest-mismatch",
      "受信用例树的摘要与发布包里批准的不一致，拒绝运行",
      { expected: profile.suiteDigest, actual: suiteTree.digest, files: suiteTree.relativePaths.length },
    );
  }

  /* --- 3. bundle 必须就是它自称的那一份 ----------------------- */

  let bundleBytes: Uint8Array;
  try {
    bundleBytes = await readFile(bundlePath);
  } catch (error) {
    throw new IndependentTestError(
      "candidate-not-in-bundle",
      `读不到候选 bundle：${bundlePath}（${(error as Error).message}）`,
      { bundlePath },
    );
  }
  const bundleSha256Actual = sha256Hex(new Uint8Array(bundleBytes));
  if (bundleSha256Actual !== candidateRef.bundleSha256) {
    throw new IndependentTestError(
      "candidate-not-in-bundle",
      "候选 bundle 的摘要与声明不一致",
      { expected: candidateRef.bundleSha256, actual: bundleSha256Actual },
    );
  }

  /* --- 4. 新目录：不存在或完全为空 ---------------------------- */

  const runDirectory = normalize(join(workspaceRoot, testRunId));
  if (!insideRoot(workspaceRoot, runDirectory)) {
    throw new IndependentTestError("invalid-input", `测试跑目录逃出了根：${runDirectory}`);
  }
  // 根目录本身可以不存在——它是我们自己的暂存区，不是要检查的对象。
  // 检查对象只有「这一次测试跑的目录」，它必须不存在或为空。
  await mkdir(workspaceRoot, { recursive: true });
  try {
    const info = await stat(runDirectory);
    const entries = info.isDirectory() ? await readdir(runDirectory) : [];
    if (!info.isDirectory() || entries.length > 0) {
      throw new IndependentTestError(
        "workspace-not-free",
        `测试跑目录已存在且非空，拒绝在同一次测试跑上覆盖：${runDirectory}`,
        { runDirectory, entries: entries.length },
      );
    }
  } catch (error) {
    if (error instanceof IndependentTestError) throw error;
    if ((error as { code?: string }).code !== "ENOENT") {
      throw new IndependentTestError(
        "io-failed",
        `无法检查测试跑目录：${runDirectory}（${(error as Error).message}）`,
      );
    }
  }
  const workingDirectory = join(runDirectory, WORKSPACE_LAYOUT.work);
  const logsDirectory = join(runDirectory, WORKSPACE_LAYOUT.logs);
  await mkdir(runDirectory, { recursive: false });
  await mkdir(logsDirectory);

  /* --- 5. 取候选：clone 受信副本 → fetch bundle → checkout ---- */

  const clone = await git({
    args: [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--no-tags",
      "--config",
      "core.hooksPath=/dev/null",
      clonePath,
      workingDirectory,
    ],
  });
  if (clone.exitCode !== 0) {
    throw new IndependentTestError(
      "io-failed",
      `无法从受信副本克隆：${clone.stderr.trim().slice(0, 300) || `退出码 ${clone.exitCode}`}`,
      { clonePath },
    );
  }

  const isolation = [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.directory=*",
    "-c",
    "submodule.recurse=false",
    "-c",
    "protocol.version=2",
  ];

  const fetched = await git({
    args: [...isolation, "fetch", "--quiet", "--no-tags", bundlePath, SEAL_REF],
    cwd: workingDirectory,
  });
  if (fetched.exitCode !== 0) {
    throw new IndependentTestError(
      "candidate-not-in-bundle",
      `无法从 bundle 取候选：${fetched.stderr.trim().slice(0, 300) || `退出码 ${fetched.exitCode}`}`,
      { bundlePath },
    );
  }
  const fetchedSha = (
    await git({ args: [...isolation, "rev-parse", "FETCH_HEAD"], cwd: workingDirectory })
  ).stdout
    .trim()
    .toLowerCase();
  if (fetchedSha !== candidateSha) {
    throw new IndependentTestError(
      "candidate-sha-mismatch",
      `bundle 里的顶端提交是 ${fetchedSha || "(空)"}，与声明的候选 ${candidateSha} 不一致`,
      { expected: candidateSha, actual: fetchedSha },
    );
  }

  const baseProbe = await git({
    args: [...isolation, "cat-file", "-t", baseSha],
    cwd: workingDirectory,
  });
  if (baseProbe.exitCode !== 0 || baseProbe.stdout.trim() !== "commit") {
    throw new IndependentTestError(
      "candidate-not-in-bundle",
      `受信副本里没有候选的前提提交 ${baseSha}，无法重建这一段历史`,
      { baseSha },
    );
  }

  const checkout = await git({
    args: [...isolation, "checkout", "--quiet", "--detach", candidateSha],
    cwd: workingDirectory,
  });
  if (checkout.exitCode !== 0) {
    throw new IndependentTestError(
      "candidate-sha-mismatch",
      `无法 checkout 候选 ${candidateSha}：${checkout.stderr.trim().slice(0, 300)}`,
      { candidateSha },
    );
  }
  const checkedOutSha = (
    await git({ args: [...isolation, "rev-parse", "HEAD"], cwd: workingDirectory })
  ).stdout
    .trim()
    .toLowerCase();
  if (checkedOutSha !== candidateSha) {
    throw new IndependentTestError(
      "candidate-sha-mismatch",
      `checkout 之后 HEAD 是 ${checkedOutSha || "(空)"}，不是候选 ${candidateSha}`,
      { expected: candidateSha, actual: checkedOutSha },
    );
  }

  /* --- 6. 候选自带 profile：只看存在性，从不读内容 ------------ */

  const candidateProfileIgnored: string[] = [];
  for (const relative of CANDIDATE_PROFILE_PATHS) {
    try {
      await stat(join(workingDirectory, relative));
      candidateProfileIgnored.push(relative);
    } catch {
      // 没有就是没有。这里不记任何东西。
    }
  }

  /* --- 7. 跑受信入口 ----------------------------------------- */

  const argv = [suiteEntry];
  const env = buildRunEnvironment(deps.env ?? {});
  const timeoutMs = input.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;

  const main = await runner({
    command: suiteEntry,
    args: [],
    cwd: workingDirectory,
    env,
    timeoutMs,
  });

  const log = `${main.stdout}${main.stderr}`;
  const logBytes = Buffer.byteLength(log, "utf8");
  const maxLog = deps.maxLogBytes ?? MAX_LOG_BYTES;
  const logTruncated = logBytes > maxLog;
  const logBody = logTruncated ? log.slice(0, maxLog) : log;
  const logTail = logBody.slice(-2000);
  const networkUnreachable = detectNetworkFailure(log);

  const assertions = parseAssertions(main.stdout);
  const required = profile.requiredAssertions;
  const uncovered =
    main.timedOut || main.exitCode === null
      ? [...required.map((id) => normaliseAssertionId(id) ?? id)]
      : uncoveredAssertions(required, assertions);

  /* --- 8. 跑完再核一次 SHA ----------------------------------- */

  const headAfterRunRaw = (
    await git({ args: [...isolation, "rev-parse", "HEAD"], cwd: workingDirectory })
  ).stdout
    .trim()
    .toLowerCase();
  const headAfterRun = headAfterRunRaw === "" ? null : headAfterRunRaw;
  const headDrift = headAfterRun !== null && headAfterRun !== candidateSha;

  /* --- 9. 辅助结果：仓库自测 --------------------------------- */

  const repositoryCheck =
    input.repositoryCommand === undefined || input.repositoryCommand.length === 0
      ? null
      : await runRepositoryCheck(runner, {
          argv: input.repositoryCommand,
          cwd: workingDirectory,
          env,
          timeoutMs: input.repositoryTimeoutMs ?? DEFAULT_REPOSITORY_TIMEOUT_MS,
        });

  const auxiliaryResults: AuxiliaryResult[] = (profile.auxiliaryCommands ?? []).map((command) => ({
    command,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
  }));

  /* --- 10. 出结论 -------------------------------------------- */

  const refusal: VerificationRefusal | null = headDrift ? "candidate-sha-mismatch" : null;
  const judgement = judgeVerification({
    refused: refusal,
    timedOut: main.timedOut,
    exitCode: main.exitCode,
    assertions,
    requiredAssertions: required,
  });

  const finishedAt = now();
  const record = assertVerificationRecord({
    status: headDrift ? "refused" : judgement.status,
    testRunId,
    candidateSha,
    baseSha,
    profileDigest,
    profileRev: profile.profileRev,
    imageDigest: profile.imageDigest,
    suiteDigest: profile.suiteDigest,
    trustedEntry: profile.trustedEntry,
    argv,
    exitCode: main.exitCode,
    timedOut: main.timedOut,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    assertions,
    uncovered,
    logSha256: sha256Hex(logBody),
    logBytes,
    repositoryCheck,
    refusal,
    refusalDetail: headDrift
      ? `跑完之后 HEAD 变成了 ${headAfterRun}，说明验证进程改写了候选历史`
      : null,
    note: input.note ?? null,
  });

  return {
    status: record.status,
    record,
    details: {
      testRunId,
      workspace: runDirectory,
      workingDirectory,
      checkedOutSha,
      headAfterRun,
      headDrift,
      profileDigest,
      profileSource: input.profileSource,
      candidateProfileIgnored,
      suiteDirectory,
      suiteEntry,
      suiteDigestActual: suiteTree.digest,
      bundleSha256Actual,
      argvFingerprint: commandFingerprint(argv),
      auxiliaryResults,
      repositoryCheck,
      logTail,
      logTruncated,
      networkUnreachable,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 内部                                                               */
/* ------------------------------------------------------------------ */

/**
 * 运行环境白名单。
 *
 * 部署可以把需要的东西（例如 `PNPM_HOME` 指向预装的依赖）经 `extra` 传进来，
 * 那是运维在发布配置里做的决定；候选通过任何途径都改不了它。代理变量**永远
 * 不传**：验证要证明的是「在不联网的机器上也能跑通」。
 */
function buildRunEnvironment(extra: Readonly<Record<string, string>>): Record<string, string> {
  const base: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/var/empty/rotaryphone-verify",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    CI: "1",
    NO_COLOR: "1",
    TERM: "dumb",
  };
  for (const [key, value] of Object.entries(extra)) {
    if (/^(https?|all|no)_proxy$/i.test(key)) continue;
    base[key] = value;
  }
  return base;
}

/** 「明确的网络失败」：命令行工具在容器断网时的几种典型说法。 */
const NETWORK_MARKERS = [
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "Could not resolve host",
  "getaddrinfo",
  "Network is unreachable",
  "Temporary failure in name resolution",
] as const;

export function detectNetworkFailure(output: string): boolean {
  return NETWORK_MARKERS.some((marker) => output.includes(marker));
}

async function runRepositoryCheck(
  runner: ProcessRunner,
  input: {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
): Promise<RepositoryCheck> {
  const [command, ...args] = input.argv;
  if (command === undefined) {
    return { argv: [...input.argv], exitCode: null, timedOut: false, durationMs: 0 };
  }
  const result = await runner({
    command,
    args,
    cwd: input.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
  });
  return {
    argv: [...input.argv],
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
  };
}

/**
 * 校验发布包里的验证配置。
 *
 * `requiredAssertions` 在这里做归一与去重：批准方案里写了 `AC-01` 与 `ac-01`
 * 两条，实际是同一个标准，不该指望用例报两次。
 */
export function assertProfile(raw: unknown): VerificationProfile {
  if (raw === null || typeof raw !== "object") {
    throw new IndependentTestError("invalid-input", "verificationProfile 必须是对象");
  }
  const value = raw as Record<string, unknown>;
  const profileRev = value["profileRev"];
  if (typeof profileRev !== "number" || !Number.isInteger(profileRev) || profileRev < 1) {
    throw new IndependentTestError("invalid-input", "verificationProfile.profileRev 必须是正整数");
  }
  const imageDigest = String(value["imageDigest"] ?? "").trim();
  if (!SHA256_PATTERN.test(imageDigest)) {
    throw new IndependentTestError("invalid-input", "verificationProfile.imageDigest 必须是 64 位十六进制");
  }
  const suiteRef = String(value["suiteRef"] ?? "").trim();
  if (suiteRef === "" || isAbsolute(suiteRef) || suiteRef.split("/").includes("..")) {
    throw new IndependentTestError("invalid-input", `verificationProfile.suiteRef 必须是相对路径：${suiteRef}`);
  }
  const suiteDigest = String(value["suiteDigest"] ?? "").trim().toLowerCase();
  if (!SHA256_PATTERN.test(suiteDigest)) {
    throw new IndependentTestError("invalid-input", "verificationProfile.suiteDigest 必须是 64 位十六进制");
  }
  const trustedEntry = String(value["trustedEntry"] ?? "").trim();
  if (trustedEntry === "" || isAbsolute(trustedEntry) || trustedEntry.split("/").includes("..")) {
    throw new IndependentTestError("invalid-input", `verificationProfile.trustedEntry 必须是相对路径：${trustedEntry}`);
  }
  const requiredRaw = value["requiredAssertions"];
  if (!Array.isArray(requiredRaw)) {
    throw new IndependentTestError("invalid-input", "verificationProfile.requiredAssertions 必须是数组");
  }
  const required: string[] = [];
  for (const [index, entry] of requiredRaw.entries()) {
    const id = normaliseAssertionId(entry);
    if (id === null) {
      throw new IndependentTestError(
        "invalid-input",
        `verificationProfile.requiredAssertions[${index}] 不是合法的断言标识`,
      );
    }
    if (!required.includes(id)) required.push(id);
  }
  const auxiliaryRaw = value["auxiliaryCommands"];
  const auxiliary = Array.isArray(auxiliaryRaw) ? auxiliaryRaw.map((entry) => String(entry)) : [];
  return {
    profileRev,
    imageDigest,
    suiteRef,
    suiteDigest,
    trustedEntry,
    requiredAssertions: required,
    auxiliaryCommands: auxiliary,
  };
}
