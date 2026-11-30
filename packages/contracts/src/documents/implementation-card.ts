/**
 * The implementation card: what a plan says it is going to do.
 *
 * A requirement says *what* changes for the user; a card says *how* it will be
 * built — the libraries, the flow, the entry points, the tests, and how to back
 * it out. It lives inside a document revision (`structured.implementationCard`),
 * so it is versioned by the same mechanism as the prose: there is no second
 * card-version table to keep in step.
 *
 * This module is the shape itself: pure data in, pure data out. Both the writer
 * (which rejects a bad card with 422) and the reader (which renders it) use the
 * same validator, so a card that displays is a card that would have been
 * accepted.
 *
 * The one rule that shapes the rest: a plan path is a *promise*. It has to stay
 * inside the repository, it has to be a path rather than a shell fragment, and it
 * has to be comparable — `apps/api/src/x.ts` and `./apps//api/src/x.ts` are the
 * same promise, so they normalise to the same string before we store it.
 */

/** Every field a card may carry. `libraries` and `flow` are the only required ones. */
export const IMPLEMENTATION_CARD_FIELDS = [
  "summary",
  "libraries",
  "libraryRationale",
  "flow",
  "pseudocode",
  "plannedPaths",
  "tests",
  "rollback",
  "risks",
] as const;

export type ImplementationCardField = (typeof IMPLEMENTATION_CARD_FIELDS)[number];

/** A library and, in one line, why it was chosen over the alternatives. */
export interface PlannedLibrary {
  name: string;
  purpose: string;
}

export interface ImplementationCard {
  /** One sentence a non-author can repeat: what this plan does. */
  summary?: string;
  libraries: PlannedLibrary[];
  /** Why these libraries rather than the obvious alternatives. */
  libraryRationale?: string;
  /** Ordered steps of the intended implementation. */
  flow: string[];
  /** Language-neutral pseudocode; required by the acceptance criteria. */
  pseudocode: string;
  /** Repository-relative paths the plan expects to touch. */
  plannedPaths: string[];
  /** Test cases the plan expects to write. */
  tests?: string[];
  /** How to undo this if it goes wrong in production. */
  rollback?: string;
  risks?: string[];
}

/** Per-field problems, keyed by a dotted path so a form can show them inline. */
export type ImplementationCardErrors = Record<string, string>;

export const MAX_LIBRARIES = 20;
export const MAX_FLOW_STEPS = 40;
export const MAX_PATHS = 40;
export const MAX_TESTS = 40;
export const MAX_RISKS = 20;
export const MAX_SHORT_TEXT = 500;
export const MAX_LONG_TEXT = 4000;
export const MAX_PSEUDOCODE = 8000;
export const MAX_PATH_LENGTH = 200;

/** Windows drive paths and UNC paths are never valid in this repository. */
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;
/** Anything that would make a path a command, a glob or a URL. */
const SHELL_META = /[<>|&;$`*?{}!"'\n\r\t]/;
const PATH_SEGMENT_SAFE = /^[A-Za-z0-9._@+-]+$/;

/**
 * Normalise a planned path, or return `null` when it is not a project path.
 *
 * Rejects, in this order, everything that has bitten a plan review before:
 * absolute paths (they name the author's machine), `..` (the path escapes the
 * repository), shell metacharacters (a "path" that is really a command), and
 * trailing slashes (which make equal paths compare unequal).
 */
export function normalisePlanPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_PATH_LENGTH) return null;
  if (WINDOWS_PATH.test(trimmed)) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~")) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  if (SHELL_META.test(trimmed)) return null;

  const segments: string[] = [];
  for (const segment of trimmed.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    if (!PATH_SEGMENT_SAFE.test(segment)) return null;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  const joined = segments.join("/");
  return joined.length > MAX_PATH_LENGTH ? null : joined;
}

function shortText(field: string, raw: unknown, errors: ImplementationCardErrors, required = false): string | undefined {
  if (raw === undefined || raw === null) {
    if (required) errors[field] = "必填";
    return undefined;
  }
  if (typeof raw !== "string") {
    errors[field] = "必须是字符串";
    return undefined;
  }
  const value = raw.trim();
  if (value === "") {
    if (required) errors[field] = "必填";
    return undefined;
  }
  if (value.length > MAX_SHORT_TEXT) {
    errors[field] = `不能超过 ${MAX_SHORT_TEXT} 个字符`;
    return undefined;
  }
  return value;
}

function longText(field: string, raw: unknown, errors: ImplementationCardErrors, limit = MAX_LONG_TEXT): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    errors[field] = "必须是字符串";
    return undefined;
  }
  const value = raw.trim();
  if (value === "") return undefined;
  if (value.length > limit) {
    errors[field] = `不能超过 ${limit} 个字符`;
    return undefined;
  }
  return value;
}

function stringList(
  field: string,
  raw: unknown,
  errors: ImplementationCardErrors,
  limit: number,
  { required = false, itemLimit = MAX_SHORT_TEXT }: { required?: boolean; itemLimit?: number } = {},
): string[] | undefined {
  if (raw === undefined || raw === null) {
    if (required) errors[field] = "必填";
    return undefined;
  }
  if (!Array.isArray(raw)) {
    errors[field] = "必须是字符串数组";
    return undefined;
  }
  if (raw.length > limit) {
    errors[field] = `最多 ${limit} 项`;
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, item] of raw.entries()) {
    if (typeof item !== "string") {
      errors[`${field}[${index}]`] = "必须是字符串";
      continue;
    }
    const value = item.trim();
    if (value === "") {
      errors[`${field}[${index}]`] = "不能为空";
      continue;
    }
    if (value.length > itemLimit) {
      errors[`${field}[${index}]`] = `不能超过 ${itemLimit} 个字符`;
      continue;
    }
    if (seen.has(value)) {
      // A duplicated step or path is almost always a copy-paste slip, and it
      // makes "did we touch this?" answer twice.
      errors[`${field}[${index}]`] = "重复项";
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  if (required && out.length === 0) errors[field] = "至少需要一项";
  return out;
}

function libraryList(raw: unknown, errors: ImplementationCardErrors): PlannedLibrary[] {
  if (raw === undefined || raw === null) {
    errors.libraries = "必填";
    return [];
  }
  if (!Array.isArray(raw)) {
    errors.libraries = "必须是数组";
    return [];
  }
  if (raw.length > MAX_LIBRARIES) {
    errors.libraries = `最多 ${MAX_LIBRARIES} 项`;
    return [];
  }
  const seen = new Set<string>();
  const out: PlannedLibrary[] = [];
  for (const [index, item] of raw.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      // A bare string names a library but says nothing about why — and "why" is
      // the entire point of keeping the card next to the plan.
      errors[`libraries[${index}]`] = "必须是 { name, purpose } 对象";
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const purpose = typeof record.purpose === "string" ? record.purpose.trim() : "";
    if (name === "") {
      errors[`libraries[${index}].name`] = "必填";
      continue;
    }
    if (name.length > 120) {
      errors[`libraries[${index}].name`] = "不能超过 120 个字符";
      continue;
    }
    if (purpose === "") {
      errors[`libraries[${index}].purpose`] = "必填";
      continue;
    }
    if (purpose.length > MAX_SHORT_TEXT) {
      errors[`libraries[${index}].purpose`] = `不能超过 ${MAX_SHORT_TEXT} 个字符`;
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      errors[`libraries[${index}].name`] = "重复项";
      continue;
    }
    seen.add(key);
    out.push({ name, purpose });
  }
  if (out.length === 0) errors.libraries = "至少需要一个库或说明为何不需要";
  return out;
}

function pathList(raw: unknown, errors: ImplementationCardErrors): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.plannedPaths = "必须是字符串数组";
    return [];
  }
  if (raw.length > MAX_PATHS) {
    errors.plannedPaths = `最多 ${MAX_PATHS} 项`;
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, item] of raw.entries()) {
    const normalised = normalisePlanPath(item);
    if (normalised === null) {
      errors[`plannedPaths[${index}]`] =
        "必须是项目内相对路径（不能是绝对路径、不能含 ..、不能含通配符或命令字符）";
      continue;
    }
    if (seen.has(normalised)) {
      errors[`plannedPaths[${index}]`] = "重复项";
      continue;
    }
    seen.add(normalised);
    out.push(normalised);
  }
  return out;
}

/**
 * Validate a card and return its canonical form.
 *
 * Two behaviours are deliberate and worth stating:
 *
 * - **Every problem is collected at once.** A form that reports one error per
 *   round-trip makes authors fix the card five times; `errors` is a map so the
 *   UI can mark each field.
 * - **The canonical form is stable.** Arrays keep authoring order (a flow is
 *   ordered), object keys are dropped in favour of a fixed shape, paths are
 *   normalised. `cardFingerprint` can therefore be used to answer "did the card
 *   actually change?" without diffing prose.
 */
export function validateImplementationCard(input: unknown): {
  card: ImplementationCard | null;
  errors: ImplementationCardErrors;
} {
  const errors: ImplementationCardErrors = {};
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) {
    return { card: null, errors: { _: "实现卡必须是对象" } };
  }
  const raw = input as Record<string, unknown>;

  const summary = shortText("summary", raw.summary, errors);
  const libraries = libraryList(raw.libraries, errors);
  const libraryRationale = longText("libraryRationale", raw.libraryRationale, errors);
  const flow = stringList("flow", raw.flow, errors, MAX_FLOW_STEPS, { required: true }) ?? [];
  const pseudocode = typeof raw.pseudocode === "string" ? raw.pseudocode.trim() : "";
  if (typeof raw.pseudocode !== "string" || pseudocode === "") {
    errors.pseudocode = "必填：没有伪代码的实现卡无法被评审";
  } else if (pseudocode.length > MAX_PSEUDOCODE) {
    errors.pseudocode = `不能超过 ${MAX_PSEUDOCODE} 个字符`;
  }
  const plannedPaths = pathList(raw.plannedPaths, errors);
  const tests = stringList("tests", raw.tests, errors, MAX_TESTS);
  const rollback = longText("rollback", raw.rollback, errors);
  const risks = stringList("risks", raw.risks, errors, MAX_RISKS);

  if (Object.keys(errors).length > 0) return { card: null, errors };

  const card: ImplementationCard = {
    libraries,
    flow,
    pseudocode,
    plannedPaths,
    ...(summary === undefined ? {} : { summary }),
    ...(libraryRationale === undefined ? {} : { libraryRationale }),
    ...(tests === undefined ? {} : { tests }),
    ...(rollback === undefined ? {} : { rollback }),
    ...(risks === undefined ? {} : { risks }),
  };
  return { card, errors };
}

/** Throwing form for call sites that already report errors themselves. */
export class ImplementationCardError extends Error {
  readonly errors: ImplementationCardErrors;
  constructor(errors: ImplementationCardErrors) {
    super(`实现卡不合法：${Object.keys(errors).join(", ")}`);
    this.name = "ImplementationCardError";
    this.errors = errors;
  }
}

export function assertImplementationCard(input: unknown): ImplementationCard {
  const { card, errors } = validateImplementationCard(input);
  if (card === null) throw new ImplementationCardError(errors);
  return card;
}

/**
 * A stable fingerprint of the card's content.
 *
 * Independent of key order and of the fields being absent vs. empty, so it can be
 * stored next to the revision and compared later to answer "the plan says the
 * same thing it said last time". Not a security hash — use `hashDocument` for
 * that — this one exists to make "unchanged" cheap to detect.
 */
export function cardFingerprint(card: ImplementationCard): string {
  const parts = [
    `summary:${card.summary ?? ""}`,
    `libraries:${card.libraries.map((library) => `${library.name}=${library.purpose}`).join("|")}`,
    `rationale:${card.libraryRationale ?? ""}`,
    `flow:${card.flow.join("|")}`,
    `pseudocode:${card.pseudocode}`,
    `paths:${[...card.plannedPaths].sort().join("|")}`,
    `tests:${(card.tests ?? []).join("|")}`,
    `rollback:${card.rollback ?? ""}`,
    `risks:${(card.risks ?? []).join("|")}`,
  ];
  // FNV-1a: short, dependency-free, and enough to spot an edit.
  let hash = 0x811c9dc5;
  for (const part of parts.join("\u0001")) {
    hash ^= part.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The fields the reader fills in later (RP-V01 / closing evidence).
 *
 * Kept as a separate, explicitly non-authoritative list so nothing here can be
 * mistaken for a plan field: a plan says where code *should* live, evidence says
 * where it *does*. Conflating them is how "actual implementation location" ends
 * up being a guess.
 */
export const EVIDENCE_CARD_FIELDS = ["actualPaths", "candidateRef", "verifiedAt", "verifiedBy"] as const;
export type EvidenceCardField = (typeof EVIDENCE_CARD_FIELDS)[number];
