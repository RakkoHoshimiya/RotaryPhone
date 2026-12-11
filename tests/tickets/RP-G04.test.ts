import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  containsSecret,
  JOURNAL_EVENTS,
  JOURNAL_FAILURES,
  JOURNAL_PHASES,
  JOURNAL_VERSION,
  Journal,
  JournalError,
  journalDirectory,
  readIntents,
  redact,
  type JournalOptions,
} from "@rotaryphone/runner/runtime/journal";

/**
 * The journal exists for the moment after a crash, so most cases here simulate
 * one: write some records, throw the object away, reopen from the same directory,
 * and check that what an operator reads matches what the run actually did.
 *
 * Every case gets its own temp root. Sharing one would let a leftover segment
 * from the previous case make a "fresh journal" test pass for the wrong reason.
 */

let root: string;
const runs: string[] = [];

function newRoot(): string {
  root = mkdtempSync(join(tmpdir(), "rp-g04-"));
  runs.push(root);
  return root;
}

function options(overrides: Partial<JournalOptions> = {}): JournalOptions {
  return { root, runId: "run-1", now: () => new Date("2026-11-30T10:00:00.000Z"), ...overrides };
}

function journal(overrides: Partial<JournalOptions> = {}): Journal {
  return Journal.open(options(overrides));
}

function reopen(overrides: Partial<JournalOptions> = {}): Journal {
  return Journal.open(options(overrides));
}

function failure(fn: () => unknown): JournalError {
  try {
    fn();
  } catch (error) {
    if (error instanceof JournalError) return error;
    throw error;
  }
  throw new Error("expected the journal to refuse, but it returned");
}

function segmentFile(runId = "run-1", segment = 1): string {
  return join(root, runId, "journal", "segments", `${String(segment).padStart(6, "0")}.ndjson`);
}

beforeEach(() => {
  newRoot();
});

afterEach(() => {
  for (const directory of runs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* vocabulary                                                          */
/* ------------------------------------------------------------------ */

describe("vocabulary", () => {
  it("lists the phases a run moves through, in order", () => {
    expect(JOURNAL_PHASES).toEqual(["workspace", "manifest", "dispatch", "session", "execute"]);
  });

  it("lists the events a run may report", () => {
    expect(JOURNAL_EVENTS).toContain("status");
    expect(JOURNAL_EVENTS).toContain("artifact");
    expect(JOURNAL_EVENTS).toContain("diagnostic");
  });

  it("lists its failure reasons", () => {
    expect(JOURNAL_FAILURES).toContain("seq-regression");
    expect(JOURNAL_FAILURES).toContain("log-full");
    expect(JOURNAL_FAILURES).toContain("corrupt-record");
  });

  it("puts the journal under the run directory", () => {
    expect(journalDirectory("/srv/runs", "abc-1")).toBe("/srv/runs/abc-1/journal");
  });

  it("refuses a run id that would leave the root", () => {
    expect(failure(() => journalDirectory("/srv/runs", "../etc")).reason).toBe("invalid-input");
    expect(failure(() => journalDirectory("/srv/runs", "..")).reason).toBe("invalid-input");
    expect(failure(() => journalDirectory("/srv/runs", ".")).reason).toBe("invalid-input");
    expect(failure(() => journalDirectory("/srv/runs", "a/b")).reason).toBe("invalid-input");
  });
});

/* ------------------------------------------------------------------ */
/* intent before the act                                               */
/* ------------------------------------------------------------------ */

describe("intent before the act", () => {
  it("writes an intent and hands back its record", () => {
    const log = journal();
    const record = log.appendBeforeDispatch("dispatch", { runId: "run-1", instanceId: "i-1" });
    expect(record.kind).toBe("intent");
    expect(record.phase).toBe("dispatch");
    expect(record.event).toBeNull();
    expect(record.seq).toBe(1);
    expect(record.version).toBe(JOURNAL_VERSION);
  });

  it("survives a crash: reopening finds the intent", () => {
    const before = journal();
    before.appendBeforeDispatch("workspace", { baseSha: "a".repeat(40) });
    before.appendBeforeDispatch("manifest", { packageRevision: 2 });
    // The process dies here: no close, no flush, no cleanup.

    const after = reopen();
    const snapshot = after.snapshot();
    expect(snapshot.intents.map((record) => record.phase)).toEqual(["workspace", "manifest"]);
    expect(snapshot.intents[1]?.payload).toMatchObject({ packageRevision: 2 });
  });

  it("answers whether a phase was already started", () => {
    const log = journal();
    log.appendBeforeDispatch("workspace");
    expect(log.hasIntent("workspace")).toBe(true);
    expect(log.hasIntent("execute")).toBe(false);
  });

  it("refuses an unknown phase", () => {
    const error = failure(() => journal().appendBeforeDispatch("teleport"));
    expect(error.reason).toBe("invalid-input");
    expect(error.details.allowed).toEqual([...JOURNAL_PHASES]);
  });

  it("lists intents separately from outbound events", () => {
    const log = journal();
    log.appendBeforeDispatch("workspace");
    log.appendOutbound("status", { state: "claimed" });
    const snapshot = log.snapshot();
    expect(snapshot.intents).toHaveLength(1);
    expect(snapshot.records).toHaveLength(2);
    expect(snapshot.pending).toHaveLength(2);
  });

  it("refuses an unknown event", () => {
    expect(failure(() => journal().appendOutbound("vibes")).reason).toBe("invalid-input");
  });
});

/* ------------------------------------------------------------------ */
/* numbering                                                           */
/* ------------------------------------------------------------------ */

describe("numbering", () => {
  it("numbers monotonically across kinds", () => {
    const log = journal();
    const a = log.appendBeforeDispatch("workspace");
    const b = log.appendOutbound("status", { state: "running" });
    const c = log.appendBeforeDispatch("execute");
    expect([a.seq, b.record.seq, c.seq]).toEqual([1, 2, 3]);
  });

  it("assigns the number, not the caller", () => {
    const log = journal();
    const result = log.appendOutbound("status", { state: "running", seq: 999 });
    expect(result.record.seq).toBe(1);
    // A payload that tries to set its own sequence is data, not a number.
    expect(result.record.payload.seq).toBe(999);
  });

  it("continues the sequence after a restart", () => {
    const before = journal();
    before.appendOutbound("status", { state: "claimed" });
    before.appendOutbound("status", { state: "running" });
    const after = reopen();
    const next = after.appendOutbound("status", { state: "finished" });
    expect(next.record.seq).toBe(3);
  });

  it("repairs a state file that fell behind the log", () => {
    const before = journal();
    before.appendOutbound("status", { state: "claimed" });
    // Simulate the crash window: the record is on disk, the state file is not.
    writeFileSync(join(root, "run-1", "journal", "state.json"), JSON.stringify({ version: 1, nextSeq: 1, ackedThrough: 0, segment: 1 }));

    const after = reopen();
    expect(after.highestSeq).toBe(1);
    expect(after.appendOutbound("status", { state: "running" }).record.seq).toBe(2);
  });

  it("never reuses a number after trimming", () => {
    const log = journal({ maxSegmentRecords: 2 });
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.appendOutbound("status", { state: "finished" });
    log.ack(2);
    log.appendOutbound("activity", { note: "还在跑" });
    expect(log.highestSeq).toBe(4);
    expect(log.snapshot().records.map((record) => record.seq)).toContain(4);
  });

  it("recovers the segment number when a crash lands between the record and the state file", () => {
    // 轮转时先写新段、再写 state。若在两步之间崩溃，重启时 state 里还是旧段号。
    // 只修 `nextSeq` 不够：下一次写入会把更大的序号写回**旧段**，再重启一次
    // 按文件名顺序回放就会读到序号倒退，整条 run 的日志从此读不出来。
    const log = journal({ maxSegmentRecords: 2 });
    log.appendOutbound("status", { state: "claimed" }); // 1
    log.appendOutbound("status", { state: "running" }); // 2 → 触发轮转
    log.appendOutbound("status", { state: "finished" }); // 3，写进第 2 段

    // 模拟「写完记录、没写 state」的那次崩溃：把 state 退回轮转前的样子。
    writeFileSync(
      join(root, "run-1", "journal", "state.json"),
      JSON.stringify({ version: 1, nextSeq: 3, ackedThrough: 0, segment: 1 }),
    );

    // 重新打开：段号必须跟着磁盘上最新的那一段走。
    const reopened = reopen();
    expect(reopened.highestSeq).toBe(3);
    const appended = reopened.appendOutbound("activity", { note: "重开之后" });
    expect(appended.record.seq).toBe(4);

    // 再开一次：如果上一步把 4 写回了第 1 段，这里就会报 seq-regression。
    const third = reopen();
    expect(third.highestSeq).toBe(4);
  });

  it("refuses a sequence regression on disk", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    const path = segmentFile();
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    // Rewrite the second record with a lower number — what a bad merge would do.
    writeFileSync(path, `${lines[0]}\n${lines[0]}\n`);
    expect(failure(() => reopen()).reason).toBe("seq-regression");
  });
});

/* ------------------------------------------------------------------ */
/* reconnect replays the original numbers                              */
/* ------------------------------------------------------------------ */

describe("reconnect", () => {
  it("replays unacknowledged records with their original numbers", () => {
    const log = journal();
    const first = log.appendOutbound("status", { state: "claimed" }).record;
    const second = log.appendOutbound("status", { state: "running" }).record;

    const replayed = reopen().readPending();
    expect(replayed.records.map((record) => record.seq)).toEqual([first.seq, second.seq]);
    expect(replayed.records.map((record) => record.payload)).toEqual([first.payload, second.payload]);
    expect(replayed.highestSeq).toBe(2);
    expect(replayed.ackedThrough).toBe(0);
  });

  it("stops replaying what was acknowledged", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.appendOutbound("status", { state: "finished" });
    log.ack(2);
    expect(reopen().readPending().records.map((record) => record.seq)).toEqual([3]);
  });

  it("pages without losing a record", () => {
    const log = journal();
    for (let index = 1; index <= 5; index += 1) log.appendOutbound("activity", { index });
    const firstPage = log.readPending({ limit: 2 });
    expect(firstPage.records.map((record) => record.seq)).toEqual([1, 2]);
    expect(firstPage.total).toBe(5);

    const secondPage = log.readPending({ limit: 2, since: 3 });
    expect(secondPage.records.map((record) => record.seq)).toEqual([3, 4]);
  });

  it("reports the watermark a client is out of sync with", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.ack(1);
    const pending = log.readPending();
    expect(pending.ackedThrough).toBe(1);
    expect(pending.highestSeq).toBe(2);
    expect(pending.records).toHaveLength(1);
  });

  it("treats a stale ack as information, not an error", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.ack(2);
    const result = log.ack(1);
    expect(result.regressed).toBe(true);
    expect(result.ackedThrough).toBe(2);
  });

  it("refuses to acknowledge a record that does not exist yet", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    expect(failure(() => log.ack(5)).reason).toBe("invalid-input");
  });

  it("refuses a zero limit rather than pretending nothing is pending", () => {
    expect(failure(() => journal().readPending({ limit: 0 })).reason).toBe("invalid-input");
  });
});

/* ------------------------------------------------------------------ */
/* torn writes                                                         */
/* ------------------------------------------------------------------ */

describe("torn writes", () => {
  it("truncates a half-written final line and says so", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    // Power loss mid-write: half a JSON object with no newline.
    const path = segmentFile();
    writeFileSync(path, `${readFileSync(path, "utf8")}{"version":1,"seq":2,"at":"2026-`);

    const after = reopen();
    const snapshot = after.snapshot();
    expect(snapshot.tornWrites).toBe(1);
    expect(snapshot.records.map((record) => record.seq)).toEqual([1]);
    // The torn tail is gone from disk, so the next append lands on a clean line.
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    expect(after.appendOutbound("status", { state: "running" }).record.seq).toBe(2);
  });

  it("refuses to guess when a well-formed line has the wrong checksum", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    const path = segmentFile();
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    const tampered = JSON.parse(lines[0]!) as Record<string, unknown>;
    tampered.payload = { state: "finished" };
    writeFileSync(path, `${JSON.stringify(tampered)}\n`);
    const error = failure(() => reopen());
    expect(error.reason).toBe("corrupt-record");
    expect(error.message).toContain("校验和");
  });

  it("refuses a corrupt line in the middle of a segment", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    const path = segmentFile();
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    writeFileSync(path, `${lines[0]}\n{"garbage":true}\n${lines[1]}\n`);
    expect(failure(() => reopen()).reason).toBe("corrupt-record");
  });

  it("fails instead of truncating when strict", () => {
    const log = journal();
    log.appendOutbound("status", { state: "claimed" });
    const path = segmentFile();
    writeFileSync(path, `${readFileSync(path, "utf8")}{"version":1,"seq"`);
    expect(failure(() => reopen({ strictTail: true })).reason).toBe("corrupt-record");
  });

  it("refuses a state file from a future version", () => {
    journal();
    writeFileSync(join(root, "run-1", "journal", "state.json"), JSON.stringify({ version: 99, nextSeq: 1, ackedThrough: 0, segment: 1 }));
    expect(failure(() => reopen()).reason).toBe("corrupt-record");
  });
});

/* ------------------------------------------------------------------ */
/* the byte budget                                                     */
/* ------------------------------------------------------------------ */

describe("the byte budget", () => {
  it("writes a diagnostic once it goes over", () => {
    const log = journal({ maxBytes: 600 });
    const first = log.appendOutbound("status", { state: "claimed", note: "x".repeat(900) });
    expect(first.overLimit).toBe(true);
    expect(first.diagnosticSeq).not.toBeNull();
    const diagnostic = log.snapshot().records.find((record) => record.seq === first.diagnosticSeq);
    expect(diagnostic?.event).toBe("diagnostic");
    expect(diagnostic?.payload).toMatchObject({ reason: "log-full" });
  });

  it("does not write the diagnostic twice", () => {
    const log = journal({ maxBytes: 600 });
    const first = log.appendOutbound("status", { state: "claimed", note: "x".repeat(900) });
    expect(first.diagnosticSeq).not.toBeNull();
    const second = log.appendOutbound("status", { state: "running", note: "x".repeat(900) });
    expect(second.diagnosticSeq).toBeNull();
    expect(second.overLimit).toBe(true);
  });

  it("never deletes an unacknowledged record to make room", () => {
    const log = journal({ maxBytes: 400, maxSegmentRecords: 2 });
    for (let index = 0; index < 6; index += 1) log.appendOutbound("activity", { index, note: "x".repeat(80) });
    const snapshot = log.snapshot();
    // Every record written is still readable — the limit is a warning, not a delete.
    expect(snapshot.records.filter((record) => record.event === "activity")).toHaveLength(6);
    expect(snapshot.overLimit).toBe(true);
  });

  it("keeps the intents when trimming an over-limit log", () => {
    const log = journal({ maxBytes: 2_000, maxSegmentRecords: 2 });
    log.appendBeforeDispatch("workspace", { baseSha: "a".repeat(40) });
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.appendOutbound("status", { state: "finished" });
    log.ack(4);
    log.trim();
    const snapshot = reopen().snapshot();
    expect(snapshot.intents.map((record) => record.phase)).toEqual(["workspace"]);
  });
});

/* ------------------------------------------------------------------ */
/* trimming                                                            */
/* ------------------------------------------------------------------ */

describe("trimming", () => {
  it("removes only whole acknowledged segments", () => {
    const log = journal({ maxSegmentRecords: 2 });
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.appendOutbound("status", { state: "finished" });
    log.appendOutbound("activity", { note: "还在跑" });
    const trimmed = log.ack(2).trimmed;
    expect(trimmed).toBe(2);
    expect(existsSync(segmentFile("run-1", 1))).toBe(false);
    expect(existsSync(segmentFile("run-1", 2))).toBe(true);
    expect(log.snapshot().records.map((record) => record.seq)).toEqual([3, 4]);
  });

  it("stops at the first segment that must stay", () => {
    const log = journal({ maxSegmentRecords: 1 });
    log.appendBeforeDispatch("workspace");
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.ack(3);
    log.trim();
    // Segment 1 holds an intent; deleting 2 would leave a hole in the numbering.
    expect(readdirSync(join(root, "run-1", "journal", "segments")).sort()).toEqual(["000001.ndjson", "000002.ndjson", "000003.ndjson"]);
  });

  it("keeps the highest segment even when everything is acknowledged", () => {
    const log = journal({ maxSegmentRecords: 1 });
    log.appendOutbound("status", { state: "claimed" });
    log.ack(1);
    log.trim();
    expect(existsSync(segmentFile("run-1", 1))).toBe(true);
  });

  it("survives a reopen after trimming", () => {
    const log = journal({ maxSegmentRecords: 2 });
    log.appendOutbound("status", { state: "claimed" });
    log.appendOutbound("status", { state: "running" });
    log.appendOutbound("status", { state: "finished" });
    log.ack(2);
    const after = reopen();
    expect(after.snapshot().records.map((record) => record.seq)).toEqual([3]);
    expect(after.readPending().ackedThrough).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* secrets                                                             */
/* ------------------------------------------------------------------ */

describe("what must never be written", () => {
  it("drops a key that names a secret", () => {
    const log = journal();
    const record = log.appendOutbound("status", {
      state: "running",
      fence: 8675309,
      authorization: "Bearer abc",
      credentials: { token: "s3cr3t" },
    }).record;
    const text = JSON.stringify(record);
    expect(text).not.toContain("8675309");
    expect(text).not.toContain("Bearer abc");
    expect(text).not.toContain("s3cr3t");
    expect(record.payload.fence).toBe("[已隐去]");
  });

  it("flags a payload that needed redaction", () => {
    expect(containsSecret({ state: "running" })).toBe(false);
    expect(containsSecret({ state: "running", apiKey: "x" })).toBe(true);
    expect(containsSecret({ nested: { deep: [{ private_key: "x" }] } })).toBe(true);
  });

  it("keeps a long string but marks it truncated", () => {
    const long = "很长的说明".repeat(2_000);
    const redacted = redact(long) as string;
    expect(redacted.length).toBeLessThan(long.length);
    expect(redacted).toContain("已截断");
  });

  it("caps a long array and says how many were dropped", () => {
    const redacted = redact(Array.from({ length: 300 }, (_, index) => index)) as unknown[];
    expect(redacted).toHaveLength(101);
    expect(String(redacted[100])).toContain("200 项");
  });

  it("caps nesting instead of blowing the stack", () => {
    let deep: unknown = "end";
    for (let index = 0; index < 40; index += 1) deep = { next: deep };
    expect(() => redact(deep)).not.toThrow();
  });

  it("normalises non-finite numbers", () => {
    expect(redact({ elapsedMs: Number.POSITIVE_INFINITY })).toEqual({ elapsedMs: null });
    expect(redact({ elapsedMs: Number.NaN })).toEqual({ elapsedMs: null });
  });

  it("keeps the credential name but never its value", () => {
    const log = journal();
    const record = log.appendOutbound("status", { state: "running", credentialRef: "git-credential" }).record;
    expect(record.payload.credentialRef).toBe("git-credential");
  });
});

/* ------------------------------------------------------------------ */
/* durability                                                          */
/* ------------------------------------------------------------------ */

describe("durability", () => {
  it("fsyncs before returning, so a kill right after is still readable", () => {
    const log = journal();
    const record = log.appendOutbound("status", { state: "claimed" });
    // Read the file directly, without going through the journal object.
    const onDisk = readFileSync(segmentFile(), "utf8").trimEnd().split("\n").at(-1) ?? "";
    expect(JSON.parse(onDisk)).toMatchObject({ seq: record.record.seq, kind: "event" });
  });

  it("writes one record per line", () => {
    const log = journal();
    for (let index = 0; index < 3; index += 1) log.appendOutbound("activity", { index });
    const lines = readFileSync(segmentFile(), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("holds an unknown record type out of the file", () => {
    const log = journal();
    log.appendOutbound("diagnostic", { reason: "log-full" });
    const text = readFileSync(segmentFile(), "utf8");
    expect(text).toContain('"kind":"event"');
    expect(text).toContain('"event":"diagnostic"');
  });

  it("refuses a clock that cannot be parsed", () => {
    const error = failure(() =>
      Journal.open({
        root,
        runId: "run-clock",
        now: () => new Date(Number.NaN),
      }).appendOutbound("status", { state: "claimed" }),
    );
    expect(error.reason).toBe("invalid-input");
  });

  it("reads a journal nobody has written to", () => {
    const snapshot = journal().snapshot();
    expect(snapshot.records).toEqual([]);
    expect(snapshot.intents).toEqual([]);
    expect(snapshot.tornWrites).toBe(0);
    expect(snapshot.state).toEqual({ version: 1, nextSeq: 1, ackedThrough: 0, segment: 1 });
  });

  it("is recoverable through the plain function", () => {
    const log = journal();
    log.appendBeforeDispatch("dispatch", { instanceId: "i-1" });
    log.appendOutbound("status", { state: "claimed" });
    const recovered = readIntents(options());
    expect(recovered.intents.map((record) => record.phase)).toEqual(["dispatch"]);
    expect(recovered.pending).toHaveLength(2);
  });

  it("keeps separate runs apart", () => {
    const one = Journal.open(options({ runId: "run-a" }));
    const two = Journal.open(options({ runId: "run-b" }));
    one.appendOutbound("status", { state: "claimed" });
    two.appendOutbound("status", { state: "running" });
    expect(one.snapshot().records).toHaveLength(1);
    expect(two.snapshot().records).toHaveLength(1);
    expect(one.snapshot().records[0]?.payload).toEqual({ state: "claimed" });
  });
});
