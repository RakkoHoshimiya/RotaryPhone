/**
 * The closing declaration a run hands back: what the agent says it did.
 *
 * This module is the *shape* of `out/result.json`, shared by the runner that
 * reads it (RP-R08) and the API that turns it into a closing candidate (RP-R05).
 * Both sides must agree on the same keys and the same limits, or a file the
 * runner accepts is a file the API rejects — and nobody finds out until a run
 * has already finished.
 *
 * Three rules shape everything below:
 *
 * 1. **Every field that could be mistaken for fact says so in its name.**
 *    `verificationClaim`, `changedPathsClaim`. The agent runs the commands and
 *    sees the files; the runner sees the workspace and the Git objects. Where
 *    those two can disagree, the field name has to tell the reader which one
 *    they are looking at. A claim that overwrites an observation is how a run
 *    that changed eleven files reports changing two.
 *
 * 2. **A gap is data, not a failure.** An older result file predating
 *    `implementationSummary` is still readable; the reader records
 *    `awaiting: ["implementationSummary"]` and the report says plainly that this
 *    part has not been filled in. Refusing the whole file would throw away the
 *    parts that *are* answered, and the older report would vanish from history —
 *    the boundary contract explicitly forbids that.
 *
 * 3. **Malformed is different from missing.** A missing field means "the agent
 *    was not asked"; a string where an array belongs means "the agent was asked
 *    and answered something we cannot read". The first is a to-do, the second is
 *    a defect, and they get different treatment.
 *
 * Nothing about credentials or coarse run metadata belongs in this file
 * (implemented constraint of RP-R08): those come from the lease and the run row,
 * never from a document the agent wrote.
 */

/** Top-level keys, in the order the prompt lists them. */
export const RESULT_DECLARATION_KEYS = [
  "completed",
  "summary",
  "verificationClaim",
  "changedPathsClaim",
  "openIssues",
  "implementationSummary",
] as const;

export type ResultDeclarationKey = (typeof RESULT_DECLARATION_KEYS)[number];

/**
 * The keys a well-formed modern result carries.
 *
 * `implementationSummary` is deliberately absent: it was added after the first
 * results existed, so its absence must stay readable rather than fatal.
 */
export const REQUIRED_RESULT_KEYS = [
  "completed",
  "summary",
  "verificationClaim",
  "changedPathsClaim",
  "openIssues",
] as const;

/** The one field RP-R05 depends on and older results do not have. */
export const SUMMARY_BLOCK_KEY = "implementationSummary" as const;

/** What the agent says it ran. `not-run` is a first-class answer, not a blank. */
export const VERIFICATION_OUTCOMES = ["passed", "failed", "not-run"] as const;
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

/** The value `libraries[].name` takes when nothing beyond the runtime was used. */
export const STANDARD_LIBRARY_MARKER = "标准库";

/** Bounds. A closing declaration is a summary, not a transcript. */
export const RESULT_LIMITS = {
  summary: 2000,
  item: 500,
  commands: 50,
  changedPaths: 200,
  openIssues: 20,
  libraries: 20,
  steps: 40,
  entryPaths: 40,
  deviations: 20,
} as const;

/** Per-field problems, keyed by a dotted path so a form or a report can point at one. */
export type ResultFieldErrors = Record<string, string>;

/** One dependency the implementation ended up using, and what for. */
export interface ImplementationLibrary {
  /** Package or component name. `标准库` is the explicit "nothing added" value. */
  name: string;
  /** Version, tag or commit — whatever pins it. Free text on purpose. */
  versionOrRef: string;
  /** One line: what this was used for. */
  usage: string;
}

/**
 * The implementation summary block (RP-R08's boundary contract).
 *
 * `deviations` is the field that makes this block worth having: a developer who
 * used a different library than the plan named can say so here, with the reason,
 * instead of quietly diverging from an approved plan and leaving the plan lying.
 */
export interface ImplementationSummary {
  libraries: ImplementationLibrary[];
  steps: string[];
  entryPaths: string[];
  deviations: string[];
}

export interface VerificationClaim {
  /** Commands as they were actually run, verbatim. */
  commands: string[];
  outcome: VerificationOutcome;
}

/** The parsed declaration, with nothing added and nothing inferred. */
export interface ResultDeclaration {
  readonly completed: boolean;
  readonly summary: string;
  readonly verificationClaim: VerificationClaim;
  /**
   * Paths the agent believes it touched.
   *
   * A claim. The reader must never merge this into the set Git reported — it is
   * returned separately and compared, never substituted.
   */
  readonly changedPathsClaim: string[];
  readonly openIssues: string[];
  /** Present only when the file actually carried a well-formed block. */
  readonly implementationSummary?: ImplementationSummary;
}

export interface ResultValidation {
  /** The declaration, or `null` when the shape cannot be read at all. */
  readonly result: ResultDeclaration | null;
  /** Every problem collected in one pass, keyed by dotted path. */
  readonly errors: ResultFieldErrors;
  /** Required keys the file did not carry — "待补", not "错误". */
  readonly missing: string[];
  /** True when the summary block is simply not there (an older result). */
  readonly awaitingSummary: boolean;
}

const PATH_SEGMENT_SAFE = /^[A-Za-z0-9._@+-]+$/;
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;
const SHELL_META = /[<>|&;$`*?{}!"'\n\r\t]/;

/**
 * Normalise one repository-relative path from a claim.
 *
 * Claims are the agent's, so they get the stricter treatment: a claim that
 * normalises to something outside the repository is not a path we can compare
 * against Git at all, and comparing it would quietly produce "unconfirmed" for a
 * file that was never a file.
 */
export function normaliseClaimedPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (trimmed === "") return null;
  if (trimmed.length > 400) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return null;
  if (WINDOWS_PATH.test(trimmed)) return null;
  if (trimmed.includes("\u0000")) return null;
  if (SHELL_META.test(trimmed)) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (segments.some((segment) => !PATH_SEGMENT_SAFE.test(segment))) return null;
  return trimmed;
}

function text(value: unknown, field: string, max: number, errors: ResultFieldErrors): string | null {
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
    errors[field] = `不能超过 ${max} 个字符`;
    return null;
  }
  return trimmed;
}

function textList(
  value: unknown,
  field: string,
  maxItems: number,
  errors: ResultFieldErrors,
  options: { required?: boolean; allowEmptyItems?: boolean } = {},
): string[] {
  if (value === undefined || value === null) {
    if (options.required === true) errors[field] = "缺少这个字段";
    return [];
  }
  if (!Array.isArray(value)) {
    errors[field] = "必须是字符串数组";
    return [];
  }
  if (value.length > maxItems) {
    errors[field] = `最多 ${maxItems} 项`;
    return [];
  }
  const out: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      errors[`${field}[${index}]`] = "必须是字符串";
      continue;
    }
    const trimmed = item.trim();
    if (trimmed === "") {
      if (options.allowEmptyItems === true) continue;
      errors[`${field}[${index}]`] = "不能为空";
      continue;
    }
    if (trimmed.length > RESULT_LIMITS.item) {
      errors[`${field}[${index}]`] = `不能超过 ${RESULT_LIMITS.item} 个字符`;
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

function verificationClaim(raw: unknown, errors: ResultFieldErrors): VerificationClaim | null {
  // Absent is a to-do, and `missing` already says so. Recording it here as well
  // would turn a fillable gap into a rejected result, which is exactly the
  // distinction this function's caller is built to preserve.
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.verificationClaim = "必须是 { commands, outcome } 对象";
    return null;
  }
  const record = raw as Record<string, unknown>;
  const commands = textList(record.commands, "verificationClaim.commands", RESULT_LIMITS.commands, errors, {
    required: true,
  });
  let outcome: VerificationOutcome | null = null;
  if (record.outcome === undefined || record.outcome === null) {
    errors["verificationClaim.outcome"] = "缺少这个字段";
  } else if (typeof record.outcome !== "string" || !(VERIFICATION_OUTCOMES as readonly string[]).includes(record.outcome)) {
    errors["verificationClaim.outcome"] = `必须是 ${VERIFICATION_OUTCOMES.join("/")} 之一`;
  } else {
    outcome = record.outcome as VerificationOutcome;
  }
  if (outcome === null) return null;
  return { commands, outcome };
}

function libraryList(raw: unknown, errors: ResultFieldErrors): ImplementationLibrary[] | null {
  if (raw === undefined || raw === null) {
    errors["implementationSummary.libraries"] = "缺少这个字段（只用标准库时也要显式写一条 {" +
      ` name: "${STANDARD_LIBRARY_MARKER}", … }）`;
    return null;
  }
  if (!Array.isArray(raw)) {
    errors["implementationSummary.libraries"] = "必须是数组";
    return null;
  }
  if (raw.length > RESULT_LIMITS.libraries) {
    errors["implementationSummary.libraries"] = `最多 ${RESULT_LIMITS.libraries} 项`;
    return null;
  }
  const out: ImplementationLibrary[] = [];
  for (const [index, item] of raw.entries()) {
    const at = `implementationSummary.libraries[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      // A bare string names a library but says nothing about what it was for;
      // "what for" is the whole reason the block exists.
      errors[at] = "必须是 { name, versionOrRef, usage } 对象";
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = text(record.name, `${at}.name`, 200, errors);
    // An empty version is a real answer: "standard library" has none to give.
    // Demanding one would push people to invent a version number.
    const versionOrRef = record.versionOrRef === undefined || record.versionOrRef === null
      ? ""
      : typeof record.versionOrRef !== "string"
        ? (errors[`${at}.versionOrRef`] = "必须是字符串", "")
        : record.versionOrRef.trim().slice(0, 200);
    const usage = text(record.usage, `${at}.usage`, RESULT_LIMITS.item, errors);
    if (name === null || usage === null) continue;
    out.push({ name, versionOrRef, usage });
  }
  // An empty list is a statement only when the marker says so; otherwise it is a
  // blank that reads like "no dependencies" while meaning "nobody filled this in".
  if (out.length === 0 && errors["implementationSummary.libraries"] === undefined) {
    errors["implementationSummary.libraries"] =
      `至少写一条；只用标准库时显式写 { name: "${STANDARD_LIBRARY_MARKER}", versionOrRef: "", usage: "…" }`;
  }
  return out;
}

function summaryBlock(raw: unknown, errors: ResultFieldErrors): ImplementationSummary | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.implementationSummary = "必须是 { libraries, steps, entryPaths, deviations } 对象";
    return null;
  }
  const record = raw as Record<string, unknown>;
  const libraries = libraryList(record.libraries, errors);
  const steps = textList(record.steps, "implementationSummary.steps", RESULT_LIMITS.steps, errors);
  const deviations = textList(
    record.deviations,
    "implementationSummary.deviations",
    RESULT_LIMITS.deviations,
    errors,
  );

  const entryPaths: string[] = [];
  const rawEntryPaths = record.entryPaths;
  if (rawEntryPaths !== undefined && rawEntryPaths !== null) {
    if (!Array.isArray(rawEntryPaths)) {
      errors["implementationSummary.entryPaths"] = "必须是字符串数组";
    } else if (rawEntryPaths.length > RESULT_LIMITS.entryPaths) {
      errors["implementationSummary.entryPaths"] = `最多 ${RESULT_LIMITS.entryPaths} 项`;
    } else {
      for (const [index, item] of rawEntryPaths.entries()) {
        const normalised = normaliseClaimedPath(item);
        if (normalised === null) {
          errors[`implementationSummary.entryPaths[${index}]`] =
            "必须是仓库内的相对路径（不能是绝对路径、不能含 ..、不能含通配符或命令字符）";
          continue;
        }
        if (!entryPaths.includes(normalised)) entryPaths.push(normalised);
      }
    }
  }

  if (libraries === null) return null;
  return { libraries, steps, entryPaths, deviations };
}

/**
 * Validate a result declaration.
 *
 * Every problem is collected in one pass: a run that hands back five problems
 * should hear about five, not discover them one call at a time as the closing
 * step re-runs.
 *
 * `missing` and `errors` are kept apart on purpose. `missing` is the to-do list
 * an older result produces; `errors` is a statement that the file said something
 * we cannot read, which is a defect in the run and not something to fill in
 * later.
 */
export function validateResultDeclaration(input: unknown): ResultValidation {
  const errors: ResultFieldErrors = {};
  const missing: string[] = [];

  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) {
    return {
      result: null,
      errors: { _: "结果声明必须是一个 JSON 对象" },
      missing,
      awaitingSummary: false,
    };
  }
  const raw = input as Record<string, unknown>;

  for (const key of REQUIRED_RESULT_KEYS) {
    if (raw[key] === undefined || raw[key] === null) missing.push(key);
  }

  let completed: boolean | null = null;
  if (raw.completed === undefined || raw.completed === null) {
    missing.push("completed");
  } else if (typeof raw.completed !== "boolean") {
    errors.completed = "必须是 true 或 false";
  } else {
    completed = raw.completed;
  }

  // A present-but-non-string `summary` used to fall through both branches: it was
  // not `undefined`/`null` (so it was not recorded as missing) and it was not a
  // string (so `text()` never ran and never recorded an error). The caller got
  // `{ result: null, errors: {}, missing: [] }` — a failure with no reason at all.
  const summary =
    raw.summary === undefined || raw.summary === null
      ? null
      : typeof raw.summary === "string"
        ? text(raw.summary, "summary", RESULT_LIMITS.summary, errors)
        : null;
  if (raw.summary === undefined || raw.summary === null) {
    missing.push("summary");
  } else if (typeof raw.summary !== "string") {
    errors.summary = "必须是字符串";
  }

  const claim = verificationClaim(raw.verificationClaim, errors);
  const changedPathsClaim = pathClaimList(raw.changedPathsClaim, errors);
  if (raw.changedPathsClaim === undefined || raw.changedPathsClaim === null) missing.push("changedPathsClaim");
  const openIssues = textList(raw.openIssues, "openIssues", RESULT_LIMITS.openIssues, errors);
  if (raw.openIssues === undefined || raw.openIssues === null) missing.push("openIssues");

  const awaitingSummary = raw[SUMMARY_BLOCK_KEY] === undefined || raw[SUMMARY_BLOCK_KEY] === null;
  const implementationSummary = summaryBlock(raw[SUMMARY_BLOCK_KEY], errors);

  if (Object.keys(errors).length > 0) {
    return { result: null, errors, missing: dedupe(missing), awaitingSummary };
  }
  if (completed === null || summary === null || claim === null) {
    // Only reachable when a required key was absent: the shape is fine, the
    // content is not there yet. That is a to-do, so it goes in `missing`.
    return { result: null, errors, missing: dedupe(missing), awaitingSummary };
  }

  const result: ResultDeclaration = {
    completed,
    summary,
    verificationClaim: claim,
    changedPathsClaim,
    openIssues,
    ...(implementationSummary === null ? {} : { implementationSummary }),
  };
  return { result, errors, missing: dedupe(missing), awaitingSummary };
}

function pathClaimList(raw: unknown, errors: ResultFieldErrors): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.changedPathsClaim = "必须是字符串数组";
    return [];
  }
  if (raw.length > RESULT_LIMITS.changedPaths) {
    errors.changedPathsClaim = `最多 ${RESULT_LIMITS.changedPaths} 项`;
    return [];
  }
  const out: string[] = [];
  for (const [index, item] of raw.entries()) {
    const normalised = normaliseClaimedPath(item);
    if (normalised === null) {
      errors[`changedPathsClaim[${index}]`] = "必须是仓库内的相对路径（不能是绝对路径、不能含 ..、不能含通配符）";
      continue;
    }
    if (!out.includes(normalised)) out.push(normalised);
  }
  return out;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Throwing form for call sites that already report their own problems. */
export class ResultDeclarationError extends Error {
  readonly errors: ResultFieldErrors;
  constructor(errors: ResultFieldErrors) {
    super(`结果声明不合法：${Object.keys(errors).join(", ")}`);
    this.name = "ResultDeclarationError";
    this.errors = errors;
  }
}

export function assertResultDeclaration(input: unknown): ResultDeclaration {
  const { result, errors, missing } = validateResultDeclaration(input);
  // A strict assertion means "this declaration is complete", so the fields that
  // were merely absent have to fail too. They used to satisfy `result !== null`
  // by being auto-filled with `[]`/`""`, so a declaration missing
  // `changedPathsClaim` or `openIssues` passed silently.
  if (result === null || missing.length > 0) {
    // Name each absent field on its own key, so the thrown message lists them the
    // same way it lists malformed ones.
    const named: ResultFieldErrors = { ...errors };
    for (const key of missing) {
      if (named[key] === undefined) named[key] = "缺少必填字段";
    }
    throw new ResultDeclarationError(named);
  }
  return result;
}

/**
 * Compare what the agent claimed with what Git observed.
 *
 * **Nothing is merged.** The three buckets are returned separately because each
 * one means something different to a reviewer:
 *
 * - `confirmed` — the agent said it changed this and Git agrees.
 * - `claimedOnly` — the agent said so and Git disagrees. Either the change was
 *   reverted, or the claim is wrong. Git wins; the claim is kept visible.
 * - `observedOnly` — Git saw a change the agent did not mention. This is the
 *   interesting one: it is how "I only touched two files" turns out to be five.
 */
export interface PathReconciliation {
  readonly confirmed: string[];
  readonly claimedOnly: string[];
  readonly observedOnly: string[];
}

export function reconcileClaimedPaths(
  claimed: readonly string[],
  observed: readonly string[],
): PathReconciliation {
  const observedSet = new Set(observed);
  const claimedSet = new Set(claimed);
  const confirmed: string[] = [];
  const claimedOnly: string[] = [];
  const observedOnly: string[] = [];
  for (const path of claimedSet) {
    if (observedSet.has(path)) confirmed.push(path);
    else claimedOnly.push(path);
  }
  for (const path of observedSet) {
    if (!claimedSet.has(path)) observedOnly.push(path);
  }
  return { confirmed: confirmed.sort(), claimedOnly: claimedOnly.sort(), observedOnly: observedOnly.sort() };
}
