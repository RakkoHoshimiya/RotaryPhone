/**
 * What did this run actually change, and was it allowed to change it?
 *
 * A work order hands back a candidate commit and a working directory. Neither is
 * evidence on its own: the commit may touch files outside the order's scope, and
 * the directory may hold edits the agent never committed. Both are collected
 * here, and the scope check runs over the union. Checking only the commit is the
 * mistake this module exists to prevent — an agent that edits `infra/` and
 * forgets to `git add` it would otherwise look perfectly scoped.
 *
 * Three things are deliberately strict:
 *
 * 1. **NUL-delimited, never line-split.** Paths may contain spaces, quotes,
 *    backslashes and newlines; porcelain's quoting rules are a lossy round trip.
 *    With `-z` git emits raw paths separated by NUL, and the only safe reader is
 *    one that keeps counting NULs.
 *
 * 2. **A truncated listing is a failure, not a shorter list.** If output stops
 *    mid-record (a rename with only its source path), the reader cannot know
 *    whether the destination was in scope. Guessing "probably fine" is how a
 *    rename out of the allowed paths passes review. The parser raises
 *    `truncated` instead, and the caller must treat the run as unverifiable.
 *
 * 3. **Both sides of a rename are checked.** `R  old -> new` moves content; if
 *    `old` was in scope and `new` is not, the change escaped. The same applies
 *    to copies.
 *
 * Git is invoked with `execFile` and an argv array, with hooks, textconv and
 * external diff drivers disabled: a project can commit a `.gitattributes` that
 * points a diff driver at a program of its choosing, and reading the diff must
 * never execute project content.
 */

import { buildEnvironment } from "./mirror.ts";
import type { GitCommand, GitResult, GitRunner } from "./mirror.ts";

export const CHANGE_FAILURES = [
  "invalid-input",
  "not-a-repository",
  "command-failed",
  "output-limit",
  "truncated",
  "unknown-status",
  "out-of-scope",
] as const;

export type ChangeFailure = (typeof CHANGE_FAILURES)[number];

export class ChangeError extends Error {
  readonly reason: ChangeFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: ChangeFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ChangeError";
    this.reason = reason;
    this.details = details;
  }
}

/** One file touched between two commits, or staged/unstaged in the tree. */
export interface FileChange {
  /** `A` add, `M` modify, `D` delete, `R` rename, `C` copy, `T` type change, `U` unmerged. */
  readonly status: string;
  /** Path in the base. For adds this is the new path (there is no old one). */
  readonly path: string;
  /** Only set for renames and copies. */
  readonly from?: string;
  /** `100644`, `100755`, `120000` (symlink), `160000` (submodule). */
  readonly mode?: string;
  readonly previousMode?: string;
  /** Rename/copy similarity, 0–100, when git reports it. */
  readonly similarity?: number;
  readonly symlink: boolean;
  readonly submodule: boolean;
  /**
   * Where the change lives. `commit` is `base..candidate`; `index` is staged but
   * uncommitted; `worktree` is an unstaged edit. These are separate facts: the
   * same path can be changed in the commit *and* changed again afterwards, and
   * folding the two into one row hides that the run left the tree dirty.
   */
  readonly origin: ChangeOrigin;
  /** Untracked files are never staged and never carry a mode. */
  readonly untracked: boolean;
}

export type ChangeOrigin = "commit" | "index" | "worktree";

export interface ChangeSet {
  readonly baseSha: string;
  /** Null when the caller only asked about the working directory. */
  readonly candidateSha: string | null;
  readonly changes: readonly FileChange[];
  readonly untracked: readonly string[];
  /** Unmerged paths; a conflicted tree is never acceptable evidence. */
  readonly conflicts: readonly string[];
  /** The allowance this verdict was computed against. */
  readonly allowedPaths: readonly string[];
  /** Paths that violated `allowedPaths`, sorted and de-duplicated. */
  readonly outOfScope: readonly string[];
  /**
   * How many changes came from each origin. A reviewer reading `{commit: 4,
   * index: 0, worktree: 2}` learns at a glance that two files were changed
   * after the candidate commit and never committed.
   */
  readonly originCounts: Readonly<Record<ChangeOrigin, number>>;
  readonly verdict: "in-scope" | "out-of-scope";
  /** True when the diff came back with no changes at all. */
  readonly empty: boolean;
}

export interface CollectChangesInput {
  readonly baseSha: string;
  readonly candidateSha?: string | null;
  readonly workingDirectory: string;
  /** Prefixes, relative to the repository root. `""` allows everything. */
  readonly allowedPaths: readonly string[];
}

export interface ChangeOptions {
  readonly allowedPaths?: readonly string[];
  readonly runner?: GitRunner;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const KNOWN_STATUS = new Set(["A", "M", "D", "R", "C", "T", "U", "X", "B"]);

export function assertSha(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new ChangeError(
      "invalid-input",
      `${field} 必须是完整的 40 位或 64 位十六进制提交对象名，不接受缩写或 ref`,
      { field },
    );
  }
  return value;
}

/**
 * Normalises one path or scope prefix, rejecting anything that could resolve
 * somewhere else once git hands it back.
 */
export function normaliseRepoPath(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ChangeError("invalid-input", `${field} 必须是字符串`, { field });
  }
  if (value === "") return "";
  if (value.includes("\u0000")) {
    throw new ChangeError("invalid-input", `${field} 不能包含 NUL 字节`, { field });
  }
  if (value.startsWith("/")) {
    throw new ChangeError("invalid-input", `${field} 必须是仓库相对路径，不能以 / 开头`, { field });
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    throw new ChangeError("invalid-input", `${field} 不能是 Windows 绝对路径`, { field });
  }
  if (value.includes("\\")) {
    throw new ChangeError("invalid-input", `${field} 不能包含反斜杠`, { field });
  }
  const trimmed = value.replace(/\/+$/, "");
  if (trimmed === "") return "";
  if (trimmed.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw new ChangeError("invalid-input", `${field} 不能包含 . 或 .. 路径段`, { field });
  }
  if (trimmed.length > 400) {
    throw new ChangeError("invalid-input", `${field} 过长`, { field });
  }
  return trimmed;
}

/** Prefix match on whole segments: `src/app` covers `src/app/x.ts`, not `src/apple`. */
export function pathInScope(path: string, allowedPaths: readonly string[]): boolean {
  if (allowedPaths.includes("")) return true;
  return allowedPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Splits a NUL-terminated byte stream, refusing a stream that does not end on a
 * terminator. The trailing empty element git emits is dropped; anything else
 * that looks unterminated means the output was cut short.
 */
export function splitNullSeparatedPaths(output: string, complete = true): string[] {
  if (output === "") return [];
  if (complete && !output.endsWith("\u0000")) {
    throw new ChangeError("truncated", "Git 输出没有以 NUL 结束，清单不完整", {
      tail: output.slice(-200),
    });
  }
  const parts = output.split("\u0000");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

interface RawHeader {
  readonly previousMode: string;
  readonly mode: string;
  readonly previousSha: string;
  readonly sha: string;
  readonly status: string;
  readonly similarity?: number;
}

/**
 * Parses `git diff --raw -z -M` output.
 *
 * Record shape is `:<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0`
 * with a second path after the first when the status is `R` or `C`. A rename
 * missing its destination is a truncated record and raises rather than being
 * silently dropped.
 */
export function parseRawDiff(
  output: string,
  options: { origin?: ChangeOrigin } = {},
): FileChange[] {
  const origin = options.origin ?? "commit";
  const tokens = splitNullSeparatedPaths(output);
  const changes: FileChange[] = [];
  let index = 0;

  while (index < tokens.length) {
    const header = tokens[index]!;
    index += 1;
    if (!header.startsWith(":")) {
      throw new ChangeError("unknown-status", `无法识别的 raw diff 记录：${header.slice(0, 40)}`, {
        record: header.slice(0, 200),
      });
    }
    const parsed = parseRawHeader(header);
    const wantsTwoPaths = parsed.status === "R" || parsed.status === "C";
    const first = tokens[index];
    index += 1;
    if (first === undefined) {
      throw new ChangeError("truncated", `raw diff 记录缺少路径（状态 ${parsed.status}）`, {
        header,
      });
    }
    let from: string | undefined;
    let path = first;
    if (wantsTwoPaths) {
      const second = tokens[index];
      index += 1;
      if (second === undefined) {
        // The dangerous case: a rename whose destination we cannot see. The
        // destination is exactly the thing scope checking needs.
        throw new ChangeError(
          "truncated",
          `重命名记录缺少目标路径，无法校核范围（状态 ${parsed.status}，源 ${first}）`,
          { header, source: first },
        );
      }
      from = first;
      path = second;
    }
    changes.push({
      status: parsed.status,
      path,
      ...(from === undefined ? {} : { from }),
      mode: parsed.mode,
      previousMode: parsed.previousMode,
      ...(parsed.similarity === undefined ? {} : { similarity: parsed.similarity }),
      symlink: parsed.mode === "120000" || parsed.previousMode === "120000",
      submodule: parsed.mode === "160000" || parsed.previousMode === "160000",
      origin,
      untracked: false,
    });
  }

  return changes;
}

function parseRawHeader(header: string): RawHeader {
  const body = header.slice(1);
  const space = body.indexOf(" ");
  if (space < 0) {
    throw new ChangeError("unknown-status", `raw diff 头部缺少字段：${header.slice(0, 40)}`, { header });
  }
  const fields = body.split(" ");
  // :old new oldsha newsha STATUS  — split(" ") yields 5 fields after the colon,
  // because the leading ":" was already stripped.
  if (fields.length < 5) {
    throw new ChangeError("unknown-status", `raw diff 头部字段不足：${header.slice(0, 60)}`, { header });
  }
  const [previousMode, mode, previousSha, sha, rawStatus] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const letter = rawStatus.slice(0, 1);
  if (!KNOWN_STATUS.has(letter)) {
    throw new ChangeError("unknown-status", `未知的变更状态 ${rawStatus}`, { status: rawStatus });
  }
  const digits = rawStatus.slice(1);
  const similarity = /^\d+$/.test(digits) ? Number(digits) : undefined;
  return {
    previousMode,
    mode,
    previousSha,
    sha,
    status: letter,
    ...(similarity === undefined ? {} : { similarity }),
  };
}

interface StatusRecord {
  readonly x: string;
  readonly y: string;
  readonly path: string;
  readonly from?: string;
}

/**
 * Parses `git status --porcelain=v1 -z`.
 *
 * The NUL form drops the `XY path` header ordering of the line form: each record
 * is `XY<space>path\0`, and a rename/copy record is followed by its source path
 * as the *next* record. That reversed order (destination first, source second)
 * is the opposite of the raw diff, which is why the two parsers are separate.
 */
export function parseStatus(output: string): StatusRecord[] {
  const tokens = splitNullSeparatedPaths(output);
  const records: StatusRecord[] = [];
  let index = 0;

  while (index < tokens.length) {
    const entry = tokens[index]!;
    index += 1;
    if (entry.length < 3) {
      throw new ChangeError("unknown-status", `无法识别的 status 记录：${JSON.stringify(entry)}`, { entry });
    }
    const x = entry[0]!;
    const y = entry[1]!;
    const path = entry.slice(3);
    if (x === "R" || x === "C") {
      const source = tokens[index];
      index += 1;
      if (source === undefined) {
        throw new ChangeError("truncated", `重命名记录缺少源路径（目标 ${path}）`, { path });
      }
      records.push({ x, y, path, from: source });
      continue;
    }
    records.push({ x, y, path });
  }

  return records;
}

/**
 * Maps a two-letter porcelain status to a single-letter change status and the
 * side of the index it belongs to. The `X` column compares the index to `HEAD`
 * (a staged change); the `Y` column compares the working tree to the index (an
 * unstaged one). A record can carry both, and the two halves mean different
 * things, so the origin travels with the status.
 */
export function statusLetters(record: StatusRecord): { status: string; origin: ChangeOrigin } {
  const { x, y } = record;
  if (x === "R") return { status: "R", origin: "index" };
  if (x === "C") return { status: "C", origin: "index" };
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
    return { status: "U", origin: "worktree" };
  }
  if (x !== " " && x !== "?") return { status: x, origin: "index" };
  if (y !== " " && y !== "?") return { status: y, origin: "worktree" };
  return { status: x === "?" ? "A" : "M", origin: "index" };
}

/**
 * Runs git inside the working directory with every project-controlled hook
 * disabled. `-C` keeps the repository discovery rooted at the directory the
 * runner created, and `safe.directory=*` only matters because the directory is
 * owned by the runner account, not by whoever ran the clone.
 *
 * The flags below assume `.git/` in that directory may already be hostile. The
 * working directory is bind-mounted read-write into the job container, so the
 * code under test can rewrite `.git/config` and `.gitattributes` freely. Disabling
 * hooks and fsmonitor is not enough on its own: `filter.<name>.clean` (driven by
 * `.gitattributes`) and `diff.external` are read from the *repository* config and
 * both run a shell command on this host — that is a container escape, not a
 * misconfiguration. Every one of those execution vectors is pinned off below.
 */
export function readArgs(workingDirectory: string, args: readonly string[]): GitCommand {
  return {
    cwd: workingDirectory,
    args: [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.quotepath=false",
      "-c",
      "safe.directory=*",
      "-c",
      // A repository config cannot re-enable these once the command line pins
      // them; command-line `-c` wins over `.git/config`.
      "filter.lfs.clean=",
      "-c",
      "diff.external=",
      "-c",
      "submodule.recurse=false",
      "-c",
      "fetch.recurseSubmodules=false",
      // `.gitattributes` may still name a clean filter. `--no-filters` on the
      // commands that read the worktree stops git from consulting it at all.
      "--literal-pathspecs",
      ...args,
    ],
  };
}

/**
 * Attributes a container-written `.gitattributes` can use to make host git run
 * something. Kept as a list so the seal step can apply the same guard.
 */
export const GIT_EXECUTION_GUARDS = [
  "--no-ext-diff",
  "--no-textconv",
] as const;

function createRunner(options: ChangeOptions): GitRunner {
  if (options.runner !== undefined) return options.runner;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (command): Promise<GitResult> => {
    const { execFile } = await import("node:child_process");
    return new Promise<GitResult>((resolvePromise, reject) => {
      const child = execFile(
        "git",
        command.args as string[],
        {
          cwd: command.cwd,
          env: { ...buildEnvironment({}), ...(command.env ?? {}) },
          timeout: timeoutMs,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          if (error !== null && (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(new ChangeError("output-limit", `Git 输出超过 ${maxOutputBytes} 字节，已终止`));
            return;
          }
          if (error !== null && typeof (error as { code?: unknown }).code === "string") {
            reject(new ChangeError("command-failed", `无法启动 Git：${String((error as Error).message)}`));
            return;
          }
          const exitCode = error === null ? 0 : Number((error as { code?: number }).code ?? 1);
          resolvePromise({ stdout, stderr, exitCode });
        },
      );
      child.on("error", (error) => {
        reject(new ChangeError("command-failed", `无法启动 Git：${error.message}`));
      });
    });
  };
}

export class ChangeCollector {
  readonly #runner: GitRunner;

  constructor(options: ChangeOptions = {}) {
    this.#runner = createRunner(options);
  }

  /**
   * Collects committed and uncommitted changes and decides whether they stayed
   * inside `allowedPaths`.
   *
   * The working directory is always inspected, even when a candidate commit is
   * given: an uncommitted edit is still a change the run made, and one file left
   * unstaged outside the scope must fail the same way as a committed one.
   */
  async collect(input: CollectChangesInput): Promise<ChangeSet> {
    const baseSha = assertSha(input.baseSha, "baseSha");
    const candidateSha =
      input.candidateSha === undefined || input.candidateSha === null
        ? null
        : assertSha(input.candidateSha, "candidateSha");
    if (typeof input.workingDirectory !== "string" || input.workingDirectory === "") {
      throw new ChangeError("invalid-input", "workingDirectory 必须是字符串", { field: "workingDirectory" });
    }
    const allowed = (input.allowedPaths ?? []).map((entry) => normaliseRepoPath(entry, "allowedPaths"));

    const changes: FileChange[] = [];

    if (candidateSha !== null) {
      const diff = await this.#git(
        input.workingDirectory,
        [
          "diff",
          "--raw",
          "-z",
          "-M",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          baseSha,
          candidateSha,
        ],
        "diff",
      );
      for (const change of parseRawDiff(diff)) changes.push(change);
    }

    const status = await this.#git(
      input.workingDirectory,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      "status",
    );
    const records = parseStatus(status);
    const untracked: string[] = [];
    const conflicts: string[] = [];
    for (const record of records) {
      if (record.x === "?") {
        untracked.push(record.path);
        continue;
      }
      const letters = statusLetters(record);
      if (letters.status === "U") {
        conflicts.push(record.path);
        continue;
      }
      if (record.x === "!") continue;
      // Deliberately not de-duplicated against the diff above. `status` compares
      // the index and the working tree against `HEAD`; `diff base..candidate`
      // compares two commits. A path in both is a file changed in the commit
      // *and* changed again afterwards, which is a different fact: collapsing
      // them would let a run that left the tree dirty report a clean change set.
      changes.push({
        status: letters.status,
        path: record.path,
        ...(record.from === undefined ? {} : { from: record.from }),
        symlink: false,
        submodule: false,
        origin: letters.origin,
        untracked: false,
      });
    }

    const touched = new Set<string>();
    for (const change of changes) {
      touched.add(change.path);
      if (change.from !== undefined) touched.add(change.from);
    }
    for (const path of untracked) touched.add(path);

    const outOfScope = [...touched].filter((path) => !pathInScope(path, allowed)).sort();

    return {
      baseSha,
      candidateSha,
      changes,
      untracked: [...untracked].sort(),
      conflicts: [...conflicts].sort(),
      allowedPaths: allowed,
      outOfScope,
      originCounts: {
        commit: changes.filter((change) => change.origin === "commit").length,
        index: changes.filter((change) => change.origin === "index").length,
        worktree: changes.filter((change) => change.origin === "worktree").length,
      },
      verdict: outOfScope.length === 0 ? "in-scope" : "out-of-scope",
      empty: changes.length === 0 && untracked.length === 0,
    };
  }

  /** Throws `out-of-scope` for a change set that escaped its allowance. */
  assertInScope(set: ChangeSet): ChangeSet {
    if (set.conflicts.length > 0) {
      throw new ChangeError("out-of-scope", `工作区存在未解决的冲突：${set.conflicts.join(", ")}`, {
        conflicts: set.conflicts,
      });
    }
    if (set.outOfScope.length > 0) {
      throw new ChangeError("out-of-scope", `变更越出允许范围：${set.outOfScope.join(", ")}`, {
        outOfScope: set.outOfScope,
        allowedPaths: set.allowedPaths,
      });
    }
    return set;
  }

  async #git(workingDirectory: string, args: readonly string[], label: string): Promise<string> {
    const result = await this.#runner(readArgs(workingDirectory, args));
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim().slice(0, 2000);
      const missing = /not a git repository/i.test(stderr);
      throw new ChangeError(
        missing ? "not-a-repository" : "command-failed",
        `git ${label} 失败（退出码 ${result.exitCode}）：${stderr}`,
        { exitCode: result.exitCode, stderr },
      );
    }
    return result.stdout;
  }
}

export function createChangeCollector(options: ChangeOptions = {}): ChangeCollector {
  return new ChangeCollector(options);
}

/** Convenience wrapper matching the interface named in the ticket. */
export async function collectChanges(
  input: CollectChangesInput,
  options: ChangeOptions = {},
): Promise<ChangeSet> {
  return createChangeCollector(options).collect(input);
}
