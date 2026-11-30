/**
 * Reading the closing declaration a run left behind.
 *
 * The agent writes `out/result.json`. This module is the only thing allowed to
 * turn that file into data, and everything it does is shaped by one question:
 * *what could make this file say something that is not true?*
 *
 * Four answers, and each has a defence:
 *
 * 1. **It could be somewhere else.** A path that resolves outside the run's
 *    output directory is not this run's result, whatever it contains. The check
 *    is done on `realpath`, not on the string, because `out/../../etc/x.json`
 *    looks fine character by character and resolves nowhere near `out/`.
 * 2. **It could be a link.** A symlink is refused even when it points *inside*
 *    the root. The file we validate must be the file the harness wrote; a link is
 *    an indirection we did not create and cannot vouch for, and "it happens to
 *    point somewhere allowed today" is not the same as "this is the result".
 * 3. **It could be huge.** A 200 MB "result" is either an accident or an attack
 *    on the closing step. The size is checked before the bytes are read, so the
 *    refusal costs one `stat` rather than a read of the whole file.
 * 4. **It could be unreadable.** Bad JSON, wrong types, an array where an object
 *    belongs. That is a *defect*, and it is reported as one — never silently
 *    repaired into an empty declaration, because an empty declaration reads like
 *    "the agent finished and had nothing to report".
 *
 * The other half of the job is the opposite: **not** refusing what is merely old.
 * A result written before `implementationSummary` existed still answers five of
 * the six questions, and throwing it away would erase the history the boundary
 * contract says must stay readable. So a file that is *readable but incomplete*
 * comes back as `awaiting` with a list of what is missing — a to-do, phrased as
 * one — while a file that is *unreadable* comes back as `rejected`.
 *
 * Self-reported paths are never merged into Git's answer. `reconcileClaimedPaths`
 * (in `@rotaryphone/contracts`) returns three buckets, and this module passes the
 * observed set through untouched so the caller cannot accidentally prefer the
 * claim.
 */

import { isAbsolute, join, resolve, sep } from "node:path";

import {
  RESULT_LIMITS,
  SUMMARY_BLOCK_KEY,
  normaliseClaimedPath,
  reconcileClaimedPaths,
  validateResultDeclaration,
  type PathReconciliation,
  type ResultFieldErrors,
  type ResultDeclaration,
} from "@rotaryphone/contracts/reporting/result";

/** Where the harness is told to write, relative to the run's output root. */
export const RESULT_RELATIVE_PATH = "out/result.json";

/**
 * The largest declaration we will read.
 *
 * Generous on purpose: a run legitimately lists dozens of changed paths, and a
 * limit that clips a real result would teach people to write shorter, less
 * useful ones. It is a ceiling against accidents, not a budget to fill.
 */
export const MAX_RESULT_BYTES = 512 * 1024;

/** Why a read did not produce a declaration. Sorted by where in the read it happens. */
export const RESULT_READ_FAILURES = [
  "path-escapes-output",
  "symlink-result",
  "not-a-file",
  "missing-file",
  "too-large",
  "unreadable",
  "bad-json",
] as const;

export type ResultReadFailure = (typeof RESULT_READ_FAILURES)[number];

/**
 * The minimum file-system surface this module needs.
 *
 * Injected rather than imported directly so the refusal paths — a symlink, an
 * oversized file, a directory where a file belongs — can be tested without
 * creating them, and so `lstat` and `realpath` cannot be accidentally swapped by
 * a caller using a newer Node.
 */
export interface ResultFs {
  /** Resolves every link and returns the canonical absolute path. */
  realpath(path: string): Promise<string>;
  /** Does not follow the final component — this is what makes symlink detection possible. */
  lstat(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number }>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
}

export interface ReadResultInput {
  /** The run's output directory, as the runner created it. */
  readonly outputRoot: string;
  /** Override for tests and for a future non-default result location. */
  readonly relativePath?: string;
  /** What Git actually saw change. Never merged with the claim. */
  readonly observedPaths?: readonly string[];
}

export interface ReadResultDeps {
  readonly fs?: ResultFs;
  readonly maxBytes?: number;
}

export interface ResultReadRefusal {
  readonly code: ResultReadFailure;
  /** A sentence a human can act on, not a stack message. */
  readonly detail: string;
  /** The path that was refused, after normalisation — useful in a report. */
  readonly path: string;
}

/**
 * A declaration is in one of three states.
 *
 * `awaiting` is the one worth stating loudly: it is *not* a failure. The run
 * finished, the file is readable, and some fields are not filled in yet.
 */
export type ResultStatus = "ready" | "awaiting" | "rejected";

export interface ResultReadOutcome {
  readonly status: ResultStatus;
  /** Present for `ready` and `awaiting`; `null` when the file could not be read. */
  readonly declaration: ResultDeclaration | null;
  /** Canonical path of the file that was read, for the audit line. */
  readonly path: string;
  readonly bytes: number;
  /** Required fields that were not there. A to-do list, in the same words as the prompt. */
  readonly awaiting: readonly string[];
  /** Field-level problems: the file said something we cannot read. */
  readonly errors: ResultFieldErrors;
  /** Non-null only when `status === "rejected"`. */
  readonly refusal: ResultReadRefusal | null;
  /** True when the file predates the summary block and simply does not have one. */
  readonly awaitingSummary: boolean;
  /** Claim versus observation, in three separate buckets. Never merged. */
  readonly reconciliation: PathReconciliation | null;
}

/**
 * Plain-language prompts for the fields an older result is missing.
 *
 * Deliberately phrased as instructions rather than field names: the list is
 * shown to whoever is looking at a stalled run, and `changedPathsClaim` tells
 * them nothing about what to do.
 */
export const AWAITING_PROMPTS: Readonly<Record<string, string>> = {
  completed: "还没说明这次是否完成了全部验收标准",
  summary: "还没写这次改了什么（一到三句话）",
  verificationClaim: "还没写实际运行过的命令和结果",
  changedPathsClaim: "还没列出你改动过的文件",
  openIssues: "还没写遗留问题；没有就写空数组",
  [SUMMARY_BLOCK_KEY]: "还没写 implementationSummary（用了哪些库、实施步骤、入口文件、与方案的偏差）",
};

function defaultFs(): ResultFs {
  return {
    realpath: async (path) => {
      const { realpath } = await import("node:fs/promises");
      return realpath(path);
    },
    lstat: async (path) => {
      const { lstat } = await import("node:fs/promises");
      const info = await lstat(path);
      return {
        isFile: () => info.isFile(),
        isSymbolicLink: () => info.isSymbolicLink(),
        size: info.size,
      };
    },
    readFile: async (path, encoding) => {
      const { readFile } = await import("node:fs/promises");
      return readFile(path, encoding);
    },
  };
}

/** True when `child` is `parent` or lives under it, comparing whole segments. */
export function isInside(parent: string, child: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

function refusal(code: ResultReadFailure, detail: string, path: string): ResultReadRefusal {
  return { code, detail, path };
}

/**
 * Read `out/result.json` under `outputRoot`.
 *
 * Never throws for a bad result: a closing step that crashes tells the operator
 * nothing about what the agent left behind, and the caller has to distinguish
 * "no file" from "our code broke". Every failure is a `rejected` outcome.
 */
export async function readResult(deps: ReadResultDeps, input: ReadResultInput): Promise<ResultReadOutcome> {
  const fs = deps.fs ?? defaultFs();
  const maxBytes = deps.maxBytes ?? MAX_RESULT_BYTES;
  const relative = input.relativePath ?? RESULT_RELATIVE_PATH;

  const declaredPath = isAbsolute(relative) ? relative : join(input.outputRoot, relative);
  const displayPath = declaredPath;

  const closing = (): ResultReadOutcome => ({
    status: "rejected",
    declaration: null,
    path: displayPath,
    bytes: 0,
    awaiting: [],
    errors: {},
    refusal: refusalReason,
    awaitingSummary: false,
    reconciliation: null,
  });
  let refusalReason = refusal("missing-file", "没有读到结果文件", displayPath);

  // The relative path itself is checked before anything touches the disk: a
  // caller passing `../../etc/passwd` should be refused by name, not by whether
  // that file happens to exist.
  // An absolute path is refused outright rather than folded under the root: a
  // caller that says `/etc/passwd` means it, and quietly reading
  // `<root>/etc/passwd` instead would answer a different question.
  const normalisedRelative = isAbsolute(relative) ? null : normaliseClaimedPath(relative);
  if (normalisedRelative === null) {
    refusalReason = refusal("path-escapes-output", `结果路径越出了输出目录：${relative}`, displayPath);
    return closing();
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(input.outputRoot);
  } catch {
    refusalReason = refusal("missing-file", `输出目录不存在：${input.outputRoot}`, displayPath);
    return closing();
  }

  let info: { isFile(): boolean; isSymbolicLink(): boolean; size: number };
  try {
    info = await fs.lstat(declaredPath);
  } catch {
    refusalReason = refusal(
      "missing-file",
      `没有读到结果文件：${relative}（运行结束却没有写，或写到了别处）`,
      displayPath,
    );
    return closing();
  }

  // Refuse the link even when it points inside: we can only vouch for the file
  // the harness itself wrote.
  if (info.isSymbolicLink()) {
    refusalReason = refusal(
      "symlink-result",
      `结果文件是一个符号链接，无法确认它指向的就是这次运行的产物：${relative}`,
      displayPath,
    );
    return closing();
  }
  if (!info.isFile()) {
    refusalReason = refusal("not-a-file", `结果路径不是普通文件：${relative}`, displayPath);
    return closing();
  }
  if (info.size > maxBytes) {
    refusalReason = refusal(
      "too-large",
      `结果文件有 ${info.size} 字节，超过 ${maxBytes} 字节上限；结单声明不该这么大`,
      displayPath,
    );
    return closing();
  }
  if (info.size === 0) {
    refusalReason = refusal("unreadable", `结果文件是空的：${relative}`, displayPath);
    return closing();
  }

  let canonicalFile: string;
  try {
    canonicalFile = await fs.realpath(declaredPath);
  } catch {
    refusalReason = refusal("unreadable", `结果文件无法解析真实路径：${relative}`, displayPath);
    return closing();
  }
  // Directory-level escapes: `out` may itself be a link chain, and only the
  // resolved comparison catches that.
  if (!isInside(canonicalRoot, canonicalFile)) {
    refusalReason = refusal(
      "path-escapes-output",
      `结果文件的真实路径落在输出目录之外：${canonicalFile}`,
      canonicalFile,
    );
    return closing();
  }
  if (canonicalFile === resolve(canonicalRoot)) {
    refusalReason = refusal("not-a-file", `结果路径指向输出目录本身：${relative}`, canonicalFile);
    return closing();
  }

  let text: string;
  try {
    text = await fs.readFile(canonicalFile, "utf8");
  } catch {
    refusalReason = refusal("unreadable", `结果文件读取失败：${relative}`, canonicalFile);
    return closing();
  }
  const bytes = Buffer.byteLength(text, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refusalReason = refusal("bad-json", `结果文件不是合法 JSON：${message}`, canonicalFile);
    return closing();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    refusalReason = refusal("bad-json", "结果文件的最外层必须是一个 JSON 对象", canonicalFile);
    return closing();
  }

  const validation = validateResultDeclaration(parsed);
  const reconciliation =
    input.observedPaths === undefined
      ? null
      : reconcileClaimedPaths(
          validation.result?.changedPathsClaim ?? claimedPathsOf(parsed),
          input.observedPaths,
        );

  const awaiting = validation.missing
    .concat(validation.awaitingSummary ? [SUMMARY_BLOCK_KEY] : [])
    .map((key) => AWAITING_PROMPTS[key] ?? `缺少字段 ${key}`);

  if (validation.result === null) {
    // Readable JSON, wrong shape: a defect, not a to-do.
    if (Object.keys(validation.errors).length > 0) {
      return {
        status: "rejected",
        declaration: null,
        path: canonicalFile,
        bytes,
        awaiting,
        errors: validation.errors,
        refusal: refusal(
          "bad-json",
          `结果文件的结构读不懂：${Object.keys(validation.errors).slice(0, 5).join(", ")}`,
          canonicalFile,
        ),
        awaitingSummary: validation.awaitingSummary,
        reconciliation,
      };
    }
    return {
      status: "awaiting",
      declaration: null,
      path: canonicalFile,
      bytes,
      awaiting,
      errors: {},
      refusal: null,
      awaitingSummary: validation.awaitingSummary,
      reconciliation,
    };
  }

  return {
    status: validation.awaitingSummary || awaiting.length > 0 ? "awaiting" : "ready",
    declaration: validation.result,
    path: canonicalFile,
    bytes,
    awaiting,
    errors: {},
    refusal: null,
    awaitingSummary: validation.awaitingSummary,
    reconciliation,
  };
}

/**
 * Best-effort claim extraction for a result that did not validate.
 *
 * Only used to compute a reconciliation a reviewer can look at while the run is
 * still incomplete. It deliberately does not normalise or repair: a path we
 * cannot read is simply not part of the comparison.
 */
function claimedPathsOf(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null) return [];
  const value = (raw as Record<string, unknown>).changedPathsClaim;
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value.slice(0, RESULT_LIMITS.changedPaths)) {
    const normalised = normaliseClaimedPath(item);
    if (normalised !== null && !out.includes(normalised)) out.push(normalised);
  }
  return out;
}

/**
 * Whether a run may be closed on this declaration.
 *
 * A small function on purpose: the rules belong next to the data they judge, and
 * "why can't I close this?" is a question the operator will ask at exactly the
 * worst moment.
 */
export function closingBlocker(outcome: ResultReadOutcome): string | null {
  if (outcome.status === "rejected") {
    return outcome.refusal?.detail ?? "结果文件读不出来";
  }
  if (outcome.status === "awaiting") {
    return outcome.awaiting[0] ?? "结果声明还没写完";
  }
  const declaration = outcome.declaration;
  if (declaration === null) return "结果声明读不出来";
  if (!declaration.completed) return "Agent 自述没有完成全部验收标准";
  if (declaration.verificationClaim.outcome === "failed") return "Agent 自述验证失败";
  if (declaration.verificationClaim.outcome === "not-run") return "Agent 自述没有运行验证命令";
  if (declaration.verificationClaim.commands.length === 0) return "没有记录任何验证命令";
  return null;
}
