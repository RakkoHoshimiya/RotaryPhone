/**
 * One clean working directory per run, cut from the trusted mirror.
 *
 * Three properties make a run auditable, and each one costs something to keep:
 *
 * 1. **Every run gets its own directory, named after the run.** Sharing a
 *    directory between two runs of the same work order means the second one
 *    inherits the first one's leftovers — a half-applied edit, a build cache, a
 *    file the agent forgot to delete. "It passed locally" then stops meaning
 *    anything. Directories are therefore never reused, and a re-run with the same
 *    id is a refusal rather than an overwrite.
 *
 * 2. **The base is a commit id, never a ref.** A ref can move between the moment
 *    someone approved `main` and the moment we clone it. Only a full 40- or
 *    64-character object name is accepted, and the checkout is verified to have
 *    landed on exactly that commit.
 *
 * 3. **The result is checked, not assumed.** `git status --porcelain` after the
 *    checkout must be empty, and `HEAD` must equal the requested base. A clone
 *    that silently fell back to a different commit would otherwise look fine
 *    until the diff review, hours later.
 *
 * Git metadata is isolated: each workspace is a *clone* (not a worktree of the
 * shared bare mirror), so the mirror cannot be mutated by anything the job runs,
 * and a project-supplied `.git/config` cannot redirect the runner's reads.
 *
 * Layout of one run directory — the split exists so the job can write results
 * without being able to rewrite its own instructions:
 *
 *     <root>/<runId>/work   the clone; the working directory handed to the harness
 *     <root>/<runId>/task   read-only instructions (mode 0555)
 *     <root>/<runId>/out    writable output area for test artefacts
 *     <root>/<runId>/manifest.json  what this run was cut from (mode 0444)
 */

import { chmod, lstat, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";

import type { GitCommand, GitResult, GitRunner } from "./mirror.ts";
import { GitMirrorError, createGitRunner, isolationArgs, mirrorPathFor, type MirrorRepository } from "./mirror.ts";

export const WORKSPACE_FAILURES = [
  "invalid-input",
  "path-not-empty",
  "unresolved-sha",
  "mirror-missing",
  "clone-failed",
  "checkout-failed",
  "head-mismatch",
  "dirty-workspace",
  "io-failed",
] as const;

export type WorkspaceFailure = (typeof WORKSPACE_FAILURES)[number];

export class WorkspaceError extends Error {
  readonly reason: WorkspaceFailure;

  constructor(reason: WorkspaceFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WorkspaceError";
    this.reason = reason;
  }
}

/** What a run needs to be reproducible later. */
export interface WorkspaceManifest {
  runId: string;
  repositoryId: string;
  baseSha: string;
  /** The commit `HEAD` actually pointed at after the checkout. */
  headSha: string;
  mirrorPath: string;
  workingDirectory: string;
  taskDirectory: string;
  outputDirectory: string;
  createdAt: string;
}

export interface PreparedWorkspace {
  workingDirectory: string;
  baseSha: string;
  manifest: WorkspaceManifest;
}

export interface PrepareWorkspaceInput {
  runId: string;
  baseSha: string;
  repositoryId: string;
  /** Optional branch name to record alongside the sha, for human reading only. */
  ref?: string;
}

export interface WorkspaceOptions {
  /** Absolute runner-owned root; each run gets one directory below it. */
  root: string;
  /** Directory holding the bare mirror for this repository (RP-G01 layout). */
  mirrorRoot: string;
  repository: MirrorRepository;
  gitHome?: string;
  runner?: GitRunner;
  now?: () => Date;
  maxOutputBytes?: number;
  /** Skip the post-checkout cleanliness check. Only for diagnosing a broken host. */
  skipCleanlinessCheck?: boolean;
}

/** Run ids become directory names, so they must not be able to leave the root. */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MANIFEST_NAME = "manifest.json";

function assertRunId(raw: unknown): string {
  if (typeof raw !== "string" || !RUN_ID_PATTERN.test(raw)) {
    // `.` and `..` pass the character class but are not names: reject them here
    // rather than letting the path join produce the root itself.
    throw new WorkspaceError(
      "invalid-input",
      `runId 只能是 1 到 64 个字母、数字、点、下划线或连字符，且不能以符号开头：${String(raw).slice(0, 80)}`,
    );
  }
  if (raw === "." || raw === "..") {
    throw new WorkspaceError("invalid-input", `runId 不能是 ${raw}`);
  }
  return raw;
}

/**
 * Only a resolved commit id is accepted.
 *
 * Abbreviations are rejected on purpose: `abc1234` is ambiguous in a repository
 * that grows, and "the run used abc1234" is not something you can check later.
 * A ref name (even a well-known one) is rejected for the same reason a moving
 * target is a bad base.
 */
function assertBaseSha(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new WorkspaceError("unresolved-sha", "baseSha 必须是已解析的 commit 标识");
  }
  const candidate = raw.trim().toLowerCase();
  if (!SHA_PATTERN.test(candidate)) {
    throw new WorkspaceError(
      "unresolved-sha",
      `baseSha 必须是完整的 40 位或 64 位十六进制 commit 标识；不接受缩写或 ref：${candidate.slice(0, 80) || "(空)"}`,
    );
  }
  return candidate;
}

function assertRoot(root: unknown): string {
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw new WorkspaceError("invalid-input", `工作区根目录必须是绝对路径：${String(root)}`);
  }
  return normalize(root);
}

function insideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return normalize(candidate).startsWith(prefix);
}

/**
 * A directory is "free" only if it does not exist or is completely empty.
 *
 * The empty check is not pedantry: `mkdir -p` on an existing directory succeeds,
 * and a clone into a directory that already holds files either fails halfway
 * (leaving a workspace that looks usable) or merges two runs' output. Refusing
 * up front is the only outcome that cannot be misread.
 */
async function assertPathFree(target: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (!info.isDirectory()) {
      throw new WorkspaceError("path-not-empty", `运行路径已存在且不是目录：${target}`);
    }
    const entries = await readdir(target);
    if (entries.length > 0) {
      throw new WorkspaceError(
        "path-not-empty",
        `运行路径已存在且非空（${entries.length} 项），拒绝在同一次运行上覆盖：${target}`,
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return;
    throw new WorkspaceError("io-failed", `无法检查运行路径：${target}（${(error as Error).message}）`, {
      cause: error,
    });
  }
}

export class WorkspacePreparer {
  private readonly options: WorkspaceOptions;
  private readonly root: string;
  private readonly runner: GitRunner;
  private readonly now: () => Date;

  constructor(options: WorkspaceOptions) {
    this.options = options;
    this.root = assertRoot(options.root);
    this.runner = options.runner ?? createGitRunner({ root: options.mirrorRoot, gitHome: options.gitHome });
    this.now = options.now ?? (() => new Date());
  }

  private runDirectory(runId: string): string {
    const candidate = normalize(join(this.root, runId));
    if (!insideRoot(this.root, candidate)) {
      throw new WorkspaceError("invalid-input", `运行路径逃出了根目录：${candidate}`);
    }
    return candidate;
  }

  private async git(args: readonly string[], cwd?: string): Promise<GitResult> {
    const command: GitCommand = {
      args,
      ...(cwd === undefined ? {} : { cwd }),
      ...(this.options.gitHome === undefined ? {} : { env: { HOME: this.options.gitHome } }),
    };
    const result = await this.runner(command);
    if (this.options.maxOutputBytes !== undefined) {
      const size = Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8");
      if (size > this.options.maxOutputBytes) {
        throw new WorkspaceError("io-failed", `Git 输出超过 ${this.options.maxOutputBytes} 字节，已拒绝`);
      }
    }
    return result;
  }

  /**
   * Cut a fresh workspace for one run.
   *
   * Order matters: the path is checked *before* anything is created, the clone is
   * made from the local mirror (never the network), and the checkout is verified
   * against the requested commit before the manifest is written. A manifest is
   * only written once the workspace is known good — a manifest for a workspace
   * that failed its checks would be a lie a later reader would trust.
   */
  async prepare(input: PrepareWorkspaceInput): Promise<PreparedWorkspace> {
    const runId = assertRunId(input?.runId);
    const baseSha = assertBaseSha(input?.baseSha);

    const mirrorPath = mirrorPathFor(this.options.mirrorRoot, this.options.repository);
    const runDirectory = this.runDirectory(runId);
    const workingDirectory = join(runDirectory, "work");
    const taskDirectory = join(runDirectory, "task");
    const outputDirectory = join(runDirectory, "out");
    // Git metadata lives *beside* the worktree, not inside it. The worktree is
    // bind-mounted read-write into the job container, so anything it can reach it
    // can rewrite — and `filter.<name>.clean` in `.git/config` plus a matching
    // `.gitattributes` makes the host run a shell command when it later stats or
    // stages the tree. Keeping `.git` outside the mount removes that whole class
    // of escape instead of trying to out-guess it with flags.
    const gitDirectory = join(runDirectory, "git");

    await assertPathFree(runDirectory);

    // Prove the mirror exists before creating anything: a run directory that
    // exists but has no repository is worse than no directory at all.
    const probe = await this.git([...isolationArgs(mirrorPath), "rev-parse", "--git-dir"]);
    if (probe.exitCode !== 0) {
      throw new WorkspaceError(
        "mirror-missing",
        `受信镜像不可用：${mirrorPath}（${probe.stderr.trim().slice(0, 300) || "未初始化"}）`,
      );
    }
    const commit = await this.git([...isolationArgs(mirrorPath), "cat-file", "-t", baseSha]);
    if (commit.exitCode !== 0 || commit.stdout.trim() !== "commit") {
      throw new WorkspaceError(
        "unresolved-sha",
        `镜像中没有这个 commit：${baseSha}（${commit.stderr.trim().slice(0, 200) || commit.stdout.trim() || "未知错误"}）`,
      );
    }

    try {
      await mkdir(runDirectory, { recursive: false });
      await mkdir(taskDirectory);
      await mkdir(outputDirectory);
    } catch (error) {
      throw new WorkspaceError("io-failed", `无法创建运行目录：${runDirectory}（${(error as Error).message}）`, {
        cause: error,
      });
    }

    try {
      // `--no-hardlinks` keeps the clone's objects independent of the mirror, so
      // nothing the job does can reach back into the shared bare repository.
      // `--no-checkout` lets the checkout be a separate, verifiable step.
      // `--separate-git-dir` leaves a one-line `gitdir:` pointer in the worktree
      // and keeps the actual repository outside the container's mount.
      const clone = await this.git([
        "clone",
        "--quiet",
        "--no-hardlinks",
        "--no-checkout",
        "--no-tags",
        "--config",
        "core.hooksPath=/dev/null",
        `--separate-git-dir=${gitDirectory}`,
        mirrorPath,
        workingDirectory,
      ]);
      if (clone.exitCode !== 0) {
        throw new WorkspaceError(
          "clone-failed",
          `从镜像克隆失败：${clone.stderr.trim().slice(0, 500) || `退出码 ${clone.exitCode}`}`,
        );
      }

      // `--detach` because a branch would let a later commit move the base out
      // from under the run; detached HEAD records exactly the commit that ran.
      const checkout = await this.git(["--no-pager", "checkout", "--quiet", "--detach", baseSha], workingDirectory);
      if (checkout.exitCode !== 0) {
        throw new WorkspaceError(
          "checkout-failed",
          `检出基线下失败：${baseSha}（${checkout.stderr.trim().slice(0, 500) || `退出码 ${checkout.exitCode}`}）`,
        );
      }

      const head = await this.git(["--no-pager", "rev-parse", "HEAD"], workingDirectory);
      const headSha = head.stdout.trim().toLowerCase();
      if (head.exitCode !== 0 || headSha !== baseSha) {
        throw new WorkspaceError(
          "head-mismatch",
          `检出后的 HEAD 与申请的基线不一致：期望 ${baseSha}，实际 ${headSha || "(未知)"}`,
        );
      }

      if (this.options.skipCleanlinessCheck !== true) {
        const status = await this.git(["--no-pager", "status", "--porcelain", "--untracked-files=normal"], workingDirectory);
        const dirty = status.stdout.trim();
        if (status.exitCode !== 0) {
          throw new WorkspaceError(
            "dirty-workspace",
            `无法确认工作区清洁状态：${status.stderr.trim().slice(0, 300) || `退出码 ${status.exitCode}`}`,
          );
        }
        if (dirty !== "") {
          // A dirty checkout means the tree does not match the commit anyone
          // approved. Continuing would produce a diff review of the wrong bytes.
          throw new WorkspaceError(
            "dirty-workspace",
            `检出后工作区不干净，基线 ${baseSha} 与磁盘内容不一致：\n${dirty.split("\n").slice(0, 20).join("\n")}`,
          );
        }
      }

      const manifest: WorkspaceManifest = {
        runId,
        repositoryId: this.options.repository.id,
        baseSha,
        headSha,
        mirrorPath,
        workingDirectory,
        taskDirectory,
        outputDirectory,
        createdAt: this.now().toISOString(),
      };

      await this.writeManifest(runDirectory, manifest);
      // Instructions are read-only to the job: it may read the task, not rewrite
      // it, and it may write results only in `out`.
      await chmod(taskDirectory, 0o555);

      return { workingDirectory, baseSha, manifest };
    } catch (error) {
      // A half-built workspace must not be left behind looking usable: the next
      // attempt with this run id would be refused, and a human would have to work
      // out from the files on disk whether the run actually happened.
      await rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async writeManifest(runDirectory: string, manifest: WorkspaceManifest): Promise<void> {
    const target = join(runDirectory, MANIFEST_NAME);
    try {
      await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o444 });
      await chmod(target, 0o444);
    } catch (error) {
      throw new WorkspaceError("io-failed", `无法写入运行清单：${target}（${(error as Error).message}）`, {
        cause: error,
      });
    }
  }

  /**
   * Re-check an existing workspace before handing it to a harness.
   *
   * Used when a run is resumed: the directory already exists, and the question is
   * no longer "is it clean?" but "is it still the workspace we think it is?" —
   * right commit, still clean, manifest intact.
   */
  async inspect(
    runId: string,
  ): Promise<{ manifest: WorkspaceManifest; clean: boolean; headSha: string; changes: string[] }> {
    const directory = this.runDirectory(assertRunId(runId));
    const manifestPath = join(directory, MANIFEST_NAME);
    let manifest: WorkspaceManifest;
    try {
      const raw = await import("node:fs/promises").then((fs) => fs.readFile(manifestPath, "utf8"));
      manifest = JSON.parse(raw) as WorkspaceManifest;
    } catch (error) {
      throw new WorkspaceError("io-failed", `运行清单缺失或不可读：${manifestPath}（${(error as Error).message}）`, {
        cause: error,
      });
    }

    const head = await this.git(["--no-pager", "rev-parse", "HEAD"], manifest.workingDirectory);
    const headSha = head.stdout.trim().toLowerCase();
    if (headSha !== manifest.baseSha) {
      throw new WorkspaceError(
        "head-mismatch",
        `工作区 HEAD 已偏离清单记录的基线：清单 ${manifest.baseSha}，实际 ${headSha || "(未知)"}`,
      );
    }

    const status = await this.git(["--no-pager", "status", "--porcelain"], manifest.workingDirectory);
    const changes = status.stdout
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line !== "");

    // `.git` must be a *file* pointing outside the worktree. A directory means
    // the metadata is inside the tree the container can write to, which is what
    // `--separate-git-dir` exists to prevent; a missing one means the workspace
    // is not a clone at all.
    const gitEntry = join(manifest.workingDirectory, ".git");
    const pointer = await import("node:fs/promises")
      .then((fs) => fs.readFile(gitEntry, "utf8"))
      .catch(() => null);
    if (pointer === null) {
      throw new WorkspaceError(
        "io-failed",
        `工作区缺少 .git 指针文件（元数据可能落在工作树内）：${gitEntry}`,
      );
    }
    const pointedAt = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim() ?? "";
    if (pointedAt === "") {
      throw new WorkspaceError("io-failed", `工作区的 .git 不是指向外部元数据目录的指针：${gitEntry}`);
    }
    const resolvedGitDir = isAbsolute(pointedAt) ? pointedAt : join(manifest.workingDirectory, pointedAt);
    if (!insideRoot(directory, normalize(resolvedGitDir))) {
      throw new WorkspaceError(
        "io-failed",
        `工作区的 Git 元数据落在运行目录之外：${resolvedGitDir}`,
      );
    }

    return { manifest, clean: changes.length === 0, headSha, changes };
  }
}

/** Re-exported so callers can construct a preparer without importing G01. */
export function createWorkspacePreparer(options: WorkspaceOptions): WorkspacePreparer {
  return new WorkspacePreparer(options);
}

export { GitMirrorError };
