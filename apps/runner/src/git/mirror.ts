/**
 * Reads the trusted Git mirror for a registered repository and resolves an
 * approved ref to an immutable commit id.
 *
 * Everything in this module assumes the mirror is *ours*: it lives under a
 * runner-owned root, carries no project-supplied configuration, and is read
 * with an isolated Git identity. The two rules that keep that true are
 * enforced here rather than trusted from callers:
 *
 *   1. Only refs listed in `repository.allowedRefs` are ever resolved. A ref
 *      that is not on the list never reaches a Git command, so a project
 *      cannot talk the runner into fetching or reading something else.
 *   2. Only the registered mirror is read. No command in this module reaches
 *      the network, so a repository cannot make the runner connect anywhere.
 *
 * Command execution is array-based (never a shell string), the environment is
 * rebuilt from scratch, and credentials travel through the environment of a
 * single child process — never through argv, where they would land in `ps`.
 */

import { isAbsolute, join, normalize, sep } from "node:path";

/** Reasons a mirror read can fail. Kept narrow so callers can branch on them. */
export const MIRROR_FAILURES = [
  "invalid-repository",
  "ref-not-allowed",
  "mirror-missing",
  "unknown-ref",
  "not-a-commit",
  "command-failed",
  "output-limit",
  "timeout",
] as const;

export type MirrorFailure = (typeof MIRROR_FAILURES)[number];

/** A registered repository, as far as the runner is allowed to know it. */
export interface MirrorRepository {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  /** Scheme and authority only used to pick transport; never dialled here. */
  readonly sourceRef: string;
  readonly allowedRefs: readonly string[];
  /** Name of a credential entry in the runner's store; never the secret. */
  readonly credentialRef?: string | null;
}

export interface GitCommand {
  readonly args: readonly string[];
  readonly cwd?: string;
  /** Only set for the credential helper; never a user-controlled value. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type GitRunner = (command: GitCommand) => Promise<GitResult>;

export interface MirrorOptions {
  /** Runner-owned directory holding one bare mirror per repository id. */
  readonly root: string;
  /** Isolated HOME so a host `.gitconfig` cannot influence the read. */
  readonly gitHome?: string;
  readonly runner?: GitRunner;
  /** Refuse to buffer more than this many bytes of stdout/stderr. */
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface ResolvedRef {
  readonly repositoryId: string;
  readonly projectId: string;
  readonly ref: string;
  readonly sha: string;
  readonly mirrorPath: string;
  readonly observedAt: string;
}

/** Optional sink so a caller can record the observation (RP-F13). */
export interface BaselineSink {
  register(input: {
    readonly projectId: string;
    readonly repositoryId: string;
    readonly ref: string;
    readonly sha: string;
    readonly observedAt: string;
  }): Promise<unknown>;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class GitMirrorError extends Error {
  readonly reason: MirrorFailure;

  constructor(reason: MirrorFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitMirrorError";
    this.reason = reason;
  }
}

/**
 * Rejects any ref that is not on the repository's allow list.
 *
 * The allow list is checked with exact string equality, not a glob: a pattern
 * like `release/*` would widen to refs the reviewer never saw, and the whole
 * point of the list is that a human wrote down these exact names.
 */
export function assertAllowedRef(repository: MirrorRepository, ref: unknown): string {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 200) {
    throw new GitMirrorError("ref-not-allowed", "ref 不合法：必须是 1 到 200 个字符的字符串");
  }
  if (ref.trim() !== ref) {
    throw new GitMirrorError("ref-not-allowed", `ref 不能带首尾空白：${JSON.stringify(ref)}`);
  }
  if (ref.startsWith("-")) {
    throw new GitMirrorError("ref-not-allowed", `ref 不能以连字符开头，否则会被 Git 当成选项：${ref}`);
  }
  if (ref.includes("..") || ref.includes("@{")) {
    throw new GitMirrorError("ref-not-allowed", `ref 不能包含范围或回溯语法：${ref}`);
  }
  if (/[\s~^:*?[\]\\]/.test(ref)) {
    throw new GitMirrorError("ref-not-allowed", `ref 不能包含空白或 Git 特殊字符：${ref}`);
  }
  if (ref.toUpperCase() === "HEAD") {
    throw new GitMirrorError("ref-not-allowed", "不能用 HEAD 作为受信 ref；请指定具体分支或标签");
  }
  if (!repository.allowedRefs.includes(ref)) {
    const allowed = repository.allowedRefs.join(", ") || "（空）";
    throw new GitMirrorError("ref-not-allowed", `ref ${ref} 不在该仓库的受信清单内；允许的是：${allowed}`);
  }
  return ref;
}

export function assertRepository(repository: MirrorRepository): MirrorRepository {
  if (!repository || typeof repository.id !== "string" || repository.id.length === 0) {
    throw new GitMirrorError("invalid-repository", "仓库缺少 id，不能读取镜像");
  }
  if (!Array.isArray(repository.allowedRefs)) {
    throw new GitMirrorError("invalid-repository", "仓库缺少 allowedRefs 清单，不能读取镜像");
  }
  return repository;
}

/**
 * One bare mirror per repository, named by id.
 *
 * Deriving the path from the id (a UUID minted by the API) rather than from
 * the repository name or source URL means a project cannot rename a
 * repository into a path traversal or point it at another project's mirror.
 */
export function mirrorPathFor(root: string, repository: MirrorRepository): string {
  if (!isAbsolute(root)) {
    throw new GitMirrorError("invalid-repository", `镜像根目录必须是绝对路径：${root}`);
  }
  if (!/^[0-9a-fA-F-]{8,64}$/.test(repository.id)) {
    throw new GitMirrorError("invalid-repository", `仓库 id 形状异常，拒绝拼出镜像路径：${repository.id}`);
  }
  const path = normalize(join(root, `${repository.id}.git`));
  const prefix = normalize(root).endsWith(sep) ? normalize(root) : `${normalize(root)}${sep}`;
  if (!path.startsWith(prefix)) {
    throw new GitMirrorError("invalid-repository", `镜像路径逃出了根目录：${path}`);
  }
  return path;
}

/**
 * Rebuilds the environment for one Git invocation.
 *
 * The inherited environment is not passed through: `GIT_DIR`, `GIT_WORK_TREE`
 * and friends let a stray value redirect the read at an unrelated repository,
 * and a host-level `core.hooksPath` would let a template hook run. Only these
 * variables survive.
 */
export function buildEnvironment(
  options: { gitHome?: string; mirrorPath?: string; token?: string },
): Record<string, string> {
  const home = options.gitHome ?? "/var/empty/rotaryphone-git";
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    TZ: "UTC",
  };
  if (options.token !== undefined) {
    // Read by the credential helper below; never placed in argv.
    env["ROTARYPHONE_GIT_TOKEN"] = options.token;
  }
  return env;
}

/**
 * Credential helper config for HTTPS reads.
 *
 * The `-c` value is a shell snippet that only *names* the environment
 * variable, so the secret stays out of argv and out of `ps` output. It is
 * scoped to this single command because `-c` does not persist.
 */
export function credentialArgs(token: string): string[] {
  return [
    "-c",
    'credential.helper=!f() { echo "username=rotaryphone"; echo "password=$ROTARYPHONE_GIT_TOKEN"; }; f',
  ];
}

/**
 * The default runner: spawns Git with an argument array, a scrubbed
 * environment, a hard timeout and a byte cap on both output streams.
 */
export function createGitRunner(options: MirrorOptions): GitRunner {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async (command) => {
    const { execFile } = await import("node:child_process");
    return new Promise<GitResult>((resolve, reject) => {
      const child = execFile(
        "git",
        command.args as string[],
        {
          cwd: command.cwd,
          env: { ...buildEnvironment({ gitHome: options.gitHome }), ...(command.env ?? {}) },
          timeout: timeoutMs,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          if (error && (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(new GitMirrorError("output-limit", `Git 输出超过 ${maxOutputBytes} 字节，已终止`));
            return;
          }
          if (error && (error as { killed?: boolean }).killed === true) {
            reject(new GitMirrorError("timeout", `Git 命令在 ${timeoutMs} 毫秒内没有结束`));
            return;
          }
          if (error && typeof (error as { code?: unknown }).code === "string") {
            reject(new GitMirrorError("command-failed", `无法启动 Git：${String(error.message)}`, { cause: error }));
            return;
          }
          const exitCode = error ? Number((error as { code?: number }).code ?? 1) : 0;
          resolve({ stdout, stderr, exitCode });
        },
      );
      child.on("error", (error) => {
        reject(new GitMirrorError("command-failed", `无法启动 Git：${error.message}`, { cause: error }));
      });
    });
  };
}

/** Config flags applied to every read so no project content can hook in. */
export function isolationArgs(mirrorPath: string): string[] {
  return [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.directory=*",
    "-c",
    "protocol.version=2",
    // `--git-dir` is a *global option*, not a config entry. Prepending it with
    // `-c` made Git read `--git-dir=/path` as a config key, reject it as an
    // invalid key or silently ignore it depending on version, and then fall back
    // to the repository found at `cwd` — so every mirror read either failed or,
    // worse, answered from an unrelated host repository.
    `--git-dir=${mirrorPath}`,
    // Guard against a project-committed `.gitmodules` redirecting anything.
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.recurseSubmodules=false",
  ];
}

export class GitMirror {
  private readonly root: string;
  private readonly runner: GitRunner;
  private readonly maxOutputBytes: number;
  private readonly gitHome: string | undefined;
  private readonly now: () => Date;

  constructor(options: MirrorOptions) {
    this.root = options.root;
    this.runner = options.runner ?? createGitRunner(options);
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.gitHome = options.gitHome;
    this.now = options.now ?? (() => new Date());
  }

  private async git(repository: MirrorRepository, args: readonly string[], cwd?: string): Promise<string> {
    const mirrorPath = mirrorPathFor(this.root, repository);
    const result = await this.runner({
      args: [...isolationArgs(mirrorPath), ...args],
      cwd,
      env: this.gitHome ? { HOME: this.gitHome } : undefined,
    });
    if (Buffer.byteLength(result.stdout, "utf8") > this.maxOutputBytes) {
      throw new GitMirrorError("output-limit", `Git 输出超过 ${this.maxOutputBytes} 字节，已拒绝`);
    }
    if (result.exitCode !== 0) {
      throw new GitMirrorError(
        "command-failed",
        `Git 命令失败（退出码 ${result.exitCode}）：${result.stderr.trim().slice(0, 500) || "（无错误输出）"}`,
      );
    }
    return result.stdout;
  }

  /** Fails fast when the mirror was never provisioned, instead of pretending. */
  async assertMirrorPresent(repository: MirrorRepository): Promise<string> {
    const mirrorPath = mirrorPathFor(this.root, repository);
    const result = await this.runner({
      args: [...isolationArgs(mirrorPath), "rev-parse", "--git-dir"],
      env: this.gitHome ? { HOME: this.gitHome } : undefined,
    });
    // `rev-parse --git-dir` prints the directory it found; a missing mirror
    // fails here instead of surfacing later as a confusing ref error.
    if (result.exitCode !== 0) {
      throw new GitMirrorError(
        "mirror-missing",
        `受信镜像不可用：${mirrorPath}（${result.stderr.trim().slice(0, 300) || "未初始化"}）`,
      );
    }
    return mirrorPath;
  }

  /**
   * Resolves an approved ref to a commit id.
   *
   * `^{commit}` makes an annotated tag resolve to the commit it names and
   * rejects a ref that points at a tree or blob — "the ref exists" is not the
   * same claim as "there is a commit to run".
   */
  async resolveApprovedRef(
    repository: MirrorRepository,
    ref: string,
    sink?: BaselineSink,
  ): Promise<ResolvedRef> {
    assertRepository(repository);
    const allowed = assertAllowedRef(repository, ref);
    const mirrorPath = await this.assertMirrorPresent(repository);

    const result = await this.runner({
      args: [...isolationArgs(mirrorPath), "rev-parse", "--verify", "--quiet", `${allowed}^{commit}`],
      env: this.gitHome ? { HOME: this.gitHome } : undefined,
    });
    const sha = result.stdout.trim().toLowerCase();
    if (result.exitCode !== 0 || sha.length === 0) {
      throw new GitMirrorError(
        "unknown-ref",
        `受信清单里的 ref ${allowed} 在镜像中找不到可执行的 commit（可能还没有抓取，或该 ref 指向的不是提交）`,
      );
    }
    if (!SHA_PATTERN.test(sha)) {
      throw new GitMirrorError("not-a-commit", `ref ${allowed} 解析出的对象不是 commit：${sha.slice(0, 80)}`);
    }

    const observedAt = this.now().toISOString();
    if (sink) {
      await sink.register({
        projectId: repository.projectId,
        repositoryId: repository.id,
        ref: allowed,
        sha,
        observedAt,
      });
    }
    return { repositoryId: repository.id, projectId: repository.projectId, ref: allowed, sha, mirrorPath, observedAt };
  }

  /**
   * Confirms a previously resolved commit is still present.
   *
   * This is what makes "the ref was re-pointed" survivable: the run keeps a
   * commit id, and the mirror keeps the object even after the branch moves,
   * so a later reader can still prove which bytes ran.
   */
  async verifyResolvedCommit(repository: MirrorRepository, sha: string): Promise<string> {
    assertRepository(repository);
    const candidate = typeof sha === "string" ? sha.trim().toLowerCase() : "";
    if (!SHA_PATTERN.test(candidate)) {
      throw new GitMirrorError("not-a-commit", `不是完整的 commit 标识：${String(sha).slice(0, 80)}`);
    }
    const mirrorPath = await this.assertMirrorPresent(repository);
    const result = await this.runner({
      args: [...isolationArgs(mirrorPath), "cat-file", "-t", candidate],
      env: this.gitHome ? { HOME: this.gitHome } : undefined,
    });
    const type = result.stdout.trim();
    if (result.exitCode !== 0 || type.length === 0) {
      throw new GitMirrorError("not-a-commit", `镜像中已没有 commit ${candidate}（可能被清理）`);
    }
    if (type !== "commit") {
      throw new GitMirrorError("not-a-commit", `对象 ${candidate} 的类型是 ${type}，不是 commit`);
    }
    return candidate;
  }

  /**
   * Lists the refs actually present in the mirror, for diagnostics only.
   *
   * Never used to widen what may be resolved: the allow list is the contract,
   * and this is what an operator compares it against when something 404s.
   */
  async listMirrorRefs(repository: MirrorRepository): Promise<Array<{ ref: string; sha: string }>> {
    assertRepository(repository);
    const output = await this.git(repository, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    const refs: Array<{ ref: string; sha: string }> = [];
    for (const line of output.split("\n")) {
      const [ref, sha] = line.trim().split(" ");
      if (ref && sha && SHA_PATTERN.test(sha.toLowerCase())) {
        refs.push({ ref, sha: sha.toLowerCase() });
      }
    }
    return refs;
  }
}

export function createGitMirror(options: MirrorOptions): GitMirror {
  return new GitMirror(options);
}
