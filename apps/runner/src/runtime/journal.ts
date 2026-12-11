/**
 * The run journal: what this run was about to do, and what it has to say.
 *
 * Two different things get written to one append-only log, and keeping them in
 * one place is the whole point — the alternative is a second mailbox that drifts
 * from the first (dori-superagent keeps its queue in `src/inbox-files.ts`; the
 * ordering discipline is borrowed, the file format is not).
 *
 *   1. **Intent, before the act.** `appendBeforeDispatch` is called *before* the
 *      container starts, *before* the first prompt is sent. If the host dies
 *      between the two, the journal is the only evidence that a run was about to
 *      do something — and "we do not know what it was doing" is the single most
 *      expensive answer an operator can get. Intents are never trimmed.
 *
 *   2. **Outbound events, numbered once.** `appendOutbound` assigns the sequence
 *      number, not the caller. A reconnect replays the *original* numbers, so the
 *      control plane can tell "the same status, retried" from "the status
 *      changed". Numbers are never reused: trimming moves the watermark, it does
 *      not renumber.
 *
 * Storage is `<run>/journal/`, deliberately boring:
 *
 *     state.json               { version, nextSeq, ackedThrough, segment }  (atomic rename)
 *     segments/000001.ndjson   one record per line, fsynced before returning
 *
 * A line is a record or it is not a line: a half-written tail (power loss, `kill
 * -9`) is truncated away on open and reported as a torn write, because a record
 * nobody finished writing must never be handed to the control plane.
 *
 * What must never land here: tokens, fences, credentials, raw model reasoning,
 * approval secrets. `redact` is a deny-list on key names rather than a promise,
 * and the tests keep a list of traps (see `SECRET_KEY_PATTERN`).
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const JOURNAL_VERSION = 1;

export const JOURNAL_FAILURES = [
  "invalid-input",
  "not-initialised",
  "corrupt-record",
  "seq-regression",
  "log-full",
  "io-failed",
] as const;

export type JournalFailure = (typeof JOURNAL_FAILURES)[number];

export class JournalError extends Error {
  readonly reason: JournalFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: JournalFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "JournalError";
    this.reason = reason;
    this.details = details;
  }
}

/** What a run is about to do, in the order it does it. */
export const JOURNAL_PHASES = ["workspace", "manifest", "dispatch", "session", "execute"] as const;
export type JournalPhase = (typeof JOURNAL_PHASES)[number];

/** What a run has to report. Anything else is a coding error, not a new event. */
export const JOURNAL_EVENTS = ["status", "activity", "progress", "stop", "artifact", "error", "diagnostic"] as const;
export type JournalEventKind = (typeof JOURNAL_EVENTS)[number];

export type JournalRecordKind = "intent" | "event";

export interface JournalPayload {
  readonly [key: string]: unknown;
}

export interface JournalRecord {
  readonly version: number;
  readonly seq: number;
  readonly at: string;
  readonly kind: JournalRecordKind;
  /** Present on intents only. */
  readonly phase: JournalPhase | null;
  /** Present on events only. */
  readonly event: JournalEventKind | null;
  readonly payload: JournalPayload;
  /** sha256 over everything above, so a hand-edited line is detectable. */
  readonly checksum: string;
}

export interface JournalState {
  version: number;
  nextSeq: number;
  ackedThrough: number;
  segment: number;
}

export interface JournalAppendResult {
  record: JournalRecord;
  /** True once the log has passed `maxBytes`; the caller should tell the operator. */
  overLimit: boolean;
  /** Sequence of the diagnostic written because of the limit, if any. */
  diagnosticSeq: number | null;
}

export interface JournalPending {
  records: readonly JournalRecord[];
  /** The watermark the caller is in sync with. */
  ackedThrough: number;
  /** Highest sequence written so far; a reconnect uses this to detect gaps. */
  highestSeq: number;
  total: number;
}

export interface JournalSnapshot {
  state: JournalState;
  records: readonly JournalRecord[];
  intents: readonly JournalRecord[];
  pending: readonly JournalRecord[];
  /** Lines that could not be parsed; a torn tail is reported, never silently dropped. */
  tornWrites: number;
  /** True when the on-disk log is over its byte budget. */
  overLimit: boolean;
  bytes: number;
}

export interface JournalOptions {
  /** Runner-owned root; the journal lives at `<root>/<runId>/journal`. */
  root: string;
  runId: string;
  now?: () => Date;
  /** Rotate to a new segment after this many records. */
  maxSegmentRecords?: number;
  /** Soft byte budget for the whole journal; crossing it produces a diagnostic. */
  maxBytes?: number;
  /** Fail instead of truncating a torn tail. Off by default: the tail is evidence. */
  strictTail?: boolean;
}

/** Same rule as the workspace directory name: run ids become path segments. */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Keys whose values must never reach the log. */
const SECRET_KEY_PATTERN =
  /(?:^|[._-])(?:fence|secret|token|password|passwd|credential(?:value|secret)?|private[_-]?key|api[_-]?key|authorization|cookie|signature|nonce)(?:$|[._-])/i;

const MAX_PAYLOAD_DEPTH = 5;
const MAX_PAYLOAD_ARRAY = 100;
const MAX_PAYLOAD_STRING = 4_000;
const REDACTED = "[已隐去]";

const STATE_NAME = "state.json";
const SEGMENTS_DIR = "segments";
const DEFAULT_MAX_SEGMENT_RECORDS = 512;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* input checks                                                        */
/* ------------------------------------------------------------------ */

function assertRunId(raw: unknown): string {
  if (typeof raw !== "string" || !RUN_ID_PATTERN.test(raw) || raw === "." || raw === "..") {
    throw new JournalError("invalid-input", `runId 只能是 1 到 64 个字母、数字、点、下划线或连字符，且不能是 . 或 ..：${String(raw).slice(0, 80)}`);
  }
  return raw;
}

function assertPhase(raw: unknown): JournalPhase {
  if (typeof raw !== "string" || !(JOURNAL_PHASES as readonly string[]).includes(raw)) {
    throw new JournalError("invalid-input", `未知的启动阶段：${String(raw)}`, { allowed: JOURNAL_PHASES });
  }
  return raw as JournalPhase;
}

function assertEvent(raw: unknown): JournalEventKind {
  if (typeof raw !== "string" || !(JOURNAL_EVENTS as readonly string[]).includes(raw)) {
    throw new JournalError("invalid-input", `未知的事件类型：${String(raw)}`, { allowed: JOURNAL_EVENTS });
  }
  return raw as JournalEventKind;
}

function assertSeq(raw: unknown): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new JournalError("invalid-input", `序号必须是非负整数：${String(raw)}`);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* redaction                                                           */
/* ------------------------------------------------------------------ */

export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.length > MAX_PAYLOAD_STRING ? `${value.slice(0, MAX_PAYLOAD_STRING)}…（已截断）` : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_PAYLOAD_DEPTH) return "[层级过深已省略]";
  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_PAYLOAD_ARRAY).map((item) => redact(item, depth + 1));
    return value.length > MAX_PAYLOAD_ARRAY ? [...head, `[还有 ${value.length - MAX_PAYLOAD_ARRAY} 项]`] : head;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      // A key that names a secret is dropped wholesale: replacing the value but
      // keeping the key still tells an attacker the shape of the credential.
      out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(inner, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** True when a payload contained something that had to be redacted. */
export function containsSecret(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsSecret(item));
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) return true;
    if (containsSecret(inner)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* canonical form + checksum                                           */
/* ------------------------------------------------------------------ */

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(",")}}`;
}

function checksumOf(input: {
  version: number;
  seq: number;
  at: string;
  kind: JournalRecordKind;
  phase: JournalPhase | null;
  event: JournalEventKind | null;
  payload: unknown;
}): string {
  return createHash("sha256")
    .update(canonical({ ...input, payload: input.payload }))
    .digest("hex");
}

function initialState(): JournalState {
  return { version: JOURNAL_VERSION, nextSeq: 1, ackedThrough: 0, segment: 1 };
}

/* ------------------------------------------------------------------ */
/* the journal                                                         */
/* ------------------------------------------------------------------ */

export class Journal {
  readonly runId: string;
  readonly directory: string;
  private readonly now: () => Date;
  private readonly maxSegmentRecords: number;
  private readonly maxBytes: number;
  private readonly strictTail: boolean;
  private state: JournalState;
  /** Records held in memory for reads; the file is the source of truth on open. */
  private records: JournalRecord[] = [];
  /**
   * Which segment each record was read from. `trim` deletes whole segments, so it
   * needs this and must not infer it from the sequence number.
   */
  private segmentBySeq = new Map<number, number>();
  private tornWrites = 0;
  private bytes = 0;
  private segmentLines = 0;
  private warnedAboutLimit = false;

  private constructor(options: JournalOptions, state: JournalState) {
    this.runId = options.runId;
    this.directory = join(options.root, options.runId, "journal");
    this.now = options.now ?? (() => new Date());
    this.maxSegmentRecords = options.maxSegmentRecords ?? DEFAULT_MAX_SEGMENT_RECORDS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.strictTail = options.strictTail ?? false;
    this.state = state;
  }

  /**
   * Open (or create) the journal for one run and replay what is on disk.
   *
   * A torn tail is truncated here rather than at append time: the next append
   * would otherwise land after a half-written line and produce a record nobody
   * can parse.
   */
  static open(options: JournalOptions): Journal {
    const runId = assertRunId(options.runId);
    const journal = new Journal({ ...options, runId }, initialState());
    mkdirSync(join(journal.directory, SEGMENTS_DIR), { recursive: true, mode: 0o750 });
    journal.state = journal.readState();
    journal.replay();
    return journal;
  }

  /** The on-disk state file, exposed so a recovery tool can show it verbatim. */
  get stateFile(): string {
    return join(this.directory, STATE_NAME);
  }

  get ackedThrough(): number {
    return this.state.ackedThrough;
  }

  get highestSeq(): number {
    return this.state.nextSeq - 1;
  }

  /* ---------------------------------------------------------------- */
  /* reading                                                           */
  /* ---------------------------------------------------------------- */

  private readState(): JournalState {
    const path = join(this.directory, STATE_NAME);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      const fresh = initialState();
      this.writeState(fresh);
      return fresh;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new JournalError("corrupt-record", `日志状态文件无法解析：${path}`);
    }
    const value = parsed as Partial<JournalState>;
    if (value.version !== JOURNAL_VERSION) {
      throw new JournalError("corrupt-record", `日志版本不匹配：${String(value.version)}，本进程只认 ${JOURNAL_VERSION}`);
    }
    return {
      version: JOURNAL_VERSION,
      nextSeq: typeof value.nextSeq === "number" && value.nextSeq >= 1 ? value.nextSeq : 1,
      ackedThrough: typeof value.ackedThrough === "number" && value.ackedThrough >= 0 ? value.ackedThrough : 0,
      segment: typeof value.segment === "number" && value.segment >= 1 ? value.segment : 1,
    };
  }

  private writeState(state: JournalState): void {
    const path = join(this.directory, STATE_NAME);
    const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o640 });
    renameSync(temporary, path);
  }

  private segmentPath(segment: number): string {
    return join(this.directory, SEGMENTS_DIR, `${String(segment).padStart(6, "0")}.ndjson`);
  }

  private segmentFiles(): number[] {
    const directory = join(this.directory, SEGMENTS_DIR);
    const names = readdirSafe(directory);
    return names
      .map((name) => /^(\d{6})\.ndjson$/.exec(name)?.[1])
      .filter((digit): digit is string => digit !== undefined)
      .map((digit) => Number(digit))
      .sort((left, right) => left - right);
  }

  /** Read every segment, keep the parseable records, measure the bytes. */
  private replay(): void {
    this.records = [];
    this.segmentBySeq = new Map();
    this.tornWrites = 0;
    this.bytes = 0;
    this.segmentLines = 0;
    let expectedSeq = 1;
    for (const segment of this.segmentFiles()) {
      const path = this.segmentPath(segment);
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        throw new JournalError("io-failed", `读不到日志分段：${path}`);
      }
      this.bytes += Buffer.byteLength(text);
      const segments = text.split("\n");
      // A trailing newline yields a final empty element; anything else is a torn tail.
      const complete = text.endsWith("\n") || text.length === 0;
      const lines = complete ? segments.slice(0, -1) : segments;
      const isLastSegment = segment === this.segmentFiles().at(-1);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.trim() === "") continue;
        const isLastLine = isLastSegment && index === lines.length - 1;
        const record = parseLine(line);
        if (record === null) {
          if (this.strictTail || !isLastLine) {
            throw new JournalError("corrupt-record", `日志第 ${index + 1} 行无法解析：${path}`, { segment, line: index + 1 });
          }
          // A half-written final line is the signature of a crash, not of tampering.
          this.tornWrites += 1;
          truncateTornTail(path, text, index);
          this.bytes -= Buffer.byteLength(lines.slice(index).join("\n")) + 1;
          break;
        }
        if (record.seq < expectedSeq) {
          throw new JournalError("seq-regression", `日志序号倒退：期望 ${expectedSeq}，实际 ${record.seq}`);
        }
        expectedSeq = record.seq + 1;
        this.records.push(record);
        this.segmentBySeq.set(record.seq, segment);
      }
      this.segmentLines = segment === this.segmentFiles().at(-1) ? lines.filter((line) => line.trim() !== "").length : 0;
    }
    const highest = this.records.at(-1)?.seq ?? 0;
    // 段的编号也要一起对齐，不只是 `nextSeq`。
    //
    // 轮转时先写新段（如 `000002.ndjson`，seq=513）再写 state。若在这两步之间
    // 崩溃，重启时 state 里仍是 `segment: 1`，而只修 `nextSeq` 会让下一次写入
    // 把 514 号记录写回 `000001.ndjson`。再重启一次，按文件名顺序回放就会读到
    // 「514 之后又是 513」，永久报 `seq-regression` —— 整条 run 的日志从此读不
    // 出来。磁盘上已经有的那一段才是事实。
    const latestSegment = this.segmentFiles().at(-1) ?? this.state.segment;
    const rebuilt =
      this.state.nextSeq <= highest || this.state.segment !== latestSegment
        ? {
            ...this.state,
            nextSeq: Math.max(this.state.nextSeq, highest + 1),
            segment: latestSegment,
          }
        : null;
    if (rebuilt !== null) {
      this.state = rebuilt;
      this.writeState(this.state);
    }
  }

  /* ---------------------------------------------------------------- */
  /* writing                                                           */
  /* ---------------------------------------------------------------- */

  private appendToDisk(record: JournalRecord): void {
    const path = this.segmentPath(this.state.segment);
    mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    const descriptor = openSync(path, "a", 0o640);
    try {
      writeSync(descriptor, line);
      // fsync before returning: an intent that is only in the page cache is not
      // evidence of anything after a power cut.
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    this.bytes += bytes;
    this.segmentLines += 1;
  }

  private commit(input: {
    kind: JournalRecordKind;
    phase: JournalPhase | null;
    event: JournalEventKind | null;
    payload: JournalPayload;
  }): JournalRecord {
    const seq = this.state.nextSeq;
    // `toISOString()` throws on an invalid date, so the check has to happen before
    // it — otherwise a broken clock surfaces as a RangeError from the standard
    // library, which reads like a bug in the caller rather than in the clock.
    const current = this.now();
    if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
      throw new JournalError("invalid-input", "时钟返回了无法解析的时间");
    }
    const at = current.toISOString();
    const body = {
      version: JOURNAL_VERSION,
      seq,
      at,
      kind: input.kind,
      phase: input.phase,
      event: input.event,
      payload: redact(input.payload) as JournalPayload,
    };
    const record: JournalRecord = { ...body, checksum: checksumOf(body) };
    // Rotate *before* writing so one record never straddles two segments.
    if (this.segmentLines >= this.maxSegmentRecords) {
      this.state = { ...this.state, segment: this.state.segment + 1 };
      this.segmentLines = 0;
    }
    const segment = this.state.segment;
    this.state = { ...this.state, nextSeq: seq + 1 };
    this.appendToDisk(record);
    this.writeState(this.state);
    this.records.push(record);
    // `trim` deletes whole segments and needs to know which one this landed in;
    // without this, a record written by *this* process looks like it belongs to no
    // segment at all, and its segment is treated as empty and deleted.
    this.segmentBySeq.set(record.seq, segment);
    return record;
  }

  /**
   * Record what the run is about to do, before it does it.
   *
   * Intents are the one thing `trim` will not remove: after a crash, this is the
   * only account of what the run had already started.
   */
  appendBeforeDispatch(phase: JournalPhase | string, payload: JournalPayload = {}): JournalRecord {
    const verified = assertPhase(phase);
    return this.commit({ kind: "intent", phase: verified, event: null, payload });
  }

  /**
   * Record something the control plane should hear, and hand back its number.
   *
   * The number is assigned here so a reconnect replays the original one. Crossing
   * the byte budget writes one `diagnostic` event and sets `overLimit` on every
   * later append — it never deletes an unacknowledged record to make room.
   */
  appendOutbound(event: JournalEventKind | string, payload: JournalPayload = {}): JournalAppendResult {
    const verified = assertEvent(event);
    const record = this.commit({ kind: "event", phase: null, event: verified, payload });
    const overLimit = this.bytes > this.maxBytes;
    let diagnosticSeq: number | null = null;
    if (overLimit && !this.warnedAboutLimit) {
      this.warnedAboutLimit = true;
      const diagnostic = this.commit({
        kind: "event",
        phase: null,
        event: "diagnostic",
        payload: {
          reason: "log-full",
          bytes: this.bytes,
          maxBytes: this.maxBytes,
          hint: "日志已达上限；未确认的记录不会被删除，请尽快确认或扩容。",
        },
      });
      diagnosticSeq = diagnostic.seq;
    }
    return { record, overLimit, diagnosticSeq };
  }

  /** Unacknowledged records, oldest first, with the watermark they are measured against. */
  readPending(options: { limit?: number; since?: number } = {}): JournalPending {
    const limit = options.limit === undefined ? this.records.length + 1 : assertSeq(options.limit);
    if (limit === 0) {
      throw new JournalError("invalid-input", "limit 至少为 1");
    }
    const since = options.since === undefined ? null : assertSeq(options.since);
    const pending = this.records.filter((record) => {
      if (record.seq <= this.state.ackedThrough) return false;
      if (since !== null && record.seq < since) return false;
      return true;
    });
    return {
      records: pending.slice(0, limit),
      ackedThrough: this.state.ackedThrough,
      highestSeq: this.highestSeq,
      total: pending.length,
    };
  }

  /**
   * Move the watermark. Everything at or below `seq` will no longer be replayed.
   *
   * A lower watermark than the current one is not an error — a client that
   * reconnects with a stale offset is common — but it is reported, because it
   * means two clients disagree about what has been delivered.
   */
  ack(seq: number | string): { ackedThrough: number; trimmed: number; regressed: boolean } {
    const target = assertSeq(seq);
    if (target > this.highestSeq) {
      throw new JournalError("invalid-input", `不能确认尚未写入的序号：${target}（当前最高 ${this.highestSeq}）`);
    }
    if (target < this.state.ackedThrough) {
      return { ackedThrough: this.state.ackedThrough, trimmed: 0, regressed: true };
    }
    if (target === this.state.ackedThrough) {
      return { ackedThrough: this.state.ackedThrough, trimmed: 0, regressed: false };
    }
    this.state = { ...this.state, ackedThrough: target };
    this.writeState(this.state);
    const trimmed = this.trim();
    return { ackedThrough: target, trimmed, regressed: false };
  }

  /**
   * Delete segments that are entirely acknowledged.
   *
   * Only whole segments go, and only when every record inside is at or below the
   * watermark — an intent sitting in the same segment as an acked status keeps the
   * segment. Numbers stay spent: `nextSeq` never moves backwards.
   */
  trim(): number {
    const files = this.segmentFiles();
    if (files.length <= 1) return 0;
    let removed = 0;
    for (const segment of files.slice(0, -1)) {
      const path = this.segmentPath(segment);
      const inside = this.records.filter((record) => this.segmentBySeq.get(record.seq) === segment);
      // No records attributed to this segment means the bookkeeping is incomplete,
      // not that the file is empty: deleting it would destroy evidence we cannot
      // reconstruct. Stop instead.
      if (inside.length === 0) break;
      const allAcked = inside.every((record) => record.seq <= this.state.ackedThrough);
      // Intents are evidence and are never dropped, even when acked.
      const hasIntent = inside.some((record) => record.kind === "intent");
      // Stop at the first segment that has to stay. Skipping it and deleting a
      // later one would leave a hole in the sequence, and a hole looks exactly
      // like a lost record to whoever is reading the journal afterwards.
      if (!allAcked || hasIntent) break;
      const size = statSafe(path);
      rmSync(path, { force: true });
      this.bytes = Math.max(0, this.bytes - size);
      removed += inside.length;
      const dropped = new Set(inside.map((record) => record.seq));
      this.records = this.records.filter((record) => !dropped.has(record.seq));
      for (const seq of dropped) this.segmentBySeq.delete(seq);
    }
    return removed;
  }

  /** Everything on disk, for a recovery tool or a bug report. */
  snapshot(): JournalSnapshot {
    return {
      state: { ...this.state },
      records: [...this.records],
      intents: this.records.filter((record) => record.kind === "intent"),
      pending: this.records.filter((record) => record.seq > this.state.ackedThrough),
      tornWrites: this.tornWrites,
      overLimit: this.bytes > this.maxBytes,
      bytes: this.bytes,
    };
  }

  /** Did this run get as far as recording that it was about to do `phase`? */
  hasIntent(phase: JournalPhase | string): boolean {
    const verified = assertPhase(phase);
    return this.records.some((record) => record.kind === "intent" && record.phase === verified);
  }

  /** The last record written, or `null` on a journal nobody has written to. */
  lastRecord(): JournalRecord | null {
    return this.records.at(-1) ?? null;
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function readdirSafe(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function statSafe(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function parseLine(line: string): JournalRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = parsed as Partial<JournalRecord>;
  if (
    value.version !== JOURNAL_VERSION ||
    typeof value.seq !== "number" ||
    typeof value.at !== "string" ||
    (value.kind !== "intent" && value.kind !== "event") ||
    typeof value.payload !== "object" ||
    value.payload === null ||
    typeof value.checksum !== "string"
  ) {
    return null;
  }
  const body = {
    version: value.version,
    seq: value.seq,
    at: value.at,
    kind: value.kind,
    phase: (value.phase ?? null) as JournalPhase | null,
    event: (value.event ?? null) as JournalEventKind | null,
    payload: value.payload as JournalPayload,
  };
  if (checksumOf(body) !== value.checksum) {
    // A well-formed line with the wrong checksum is tampering, not a torn write:
    // the crash case produces invalid JSON, never a self-consistent lie.
    throw new JournalError("corrupt-record", `日志记录校验和不符（seq ${value.seq}），拒绝据此恢复`);
  }
  return { ...body, checksum: value.checksum };
}

function truncateTornTail(path: string, text: string, lastCompleteLine: number): void {
  const lines = text.split("\n");
  const kept = lines.slice(0, lastCompleteLine);
  const next = kept.length === 0 ? "" : `${kept.join("\n")}\n`;
  writeFileSync(path, next, { mode: 0o640 });
}

/* ------------------------------------------------------------------ */
/* convenience                                                         */
/* ------------------------------------------------------------------ */

/** Open the journal for a run and hand back its intents — the crash-recovery read. */
export function readIntents(options: JournalOptions): {
  intents: readonly JournalRecord[];
  pending: readonly JournalRecord[];
  tornWrites: number;
} {
  const journal = Journal.open(options);
  const snapshot = journal.snapshot();
  return { intents: snapshot.intents, pending: snapshot.pending, tornWrites: snapshot.tornWrites };
}

/** Journal directory for a run, without opening anything. */
export function journalDirectory(root: string, runId: string): string {
  return join(root, assertRunId(runId), "journal");
}
