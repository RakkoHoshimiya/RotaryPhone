import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { appendProjectEvent, readEvents } from "@rotaryphone/api/events/project-log";
import {
  DEFAULT_RETRY_HINT_MS,
  checkCursor,
  formatControlFrame,
  formatEventFrame,
  formatHeartbeatFrame,
  formatRetryFrame,
  openEventStream,
  readEventBounds,
  resolveCursor,
  runEventStream,
  sseHeaders,
  type EventStreamSession,
} from "@rotaryphone/api/events/sse";

/**
 * The stream is where "you missed an event" and "you saw it twice" are decided,
 * so the suite runs against a real database and drives the real scanner loop.
 *
 * Three things a stub would let pass wrongly, and that this suite therefore
 * checks against PostgreSQL:
 *  - a cursor is only safe relative to what is still *in* the log (pruning is a
 *    property of the rows, not of the scanner),
 *  - revocation has to be observed by a re-check that actually queries
 *    `project_members`,
 *  - a concurrent append must be visible to the next poll, which is the whole
 *    reason the scanner polls instead of holding a snapshot.
 */
const PROJECTS_SQL = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));
const RECEIPTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/011-command-receipts.sql", import.meta.url),
);
const EVENTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/012-project-events.sql", import.meta.url),
);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F10 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f10_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [
    { id: "010-projects", sql: await readFile(PROJECTS_SQL, "utf8") },
    { id: "011-command-receipts", sql: await readFile(RECEIPTS_SQL, "utf8") },
    { id: "012-project-events", sql: await readFile(EVENTS_SQL, "utf8") },
  ];
  await migrate(pool, files);
  return { pool, schema };
}

const owner: Principal = { kind: "human", id: "owner@example.test" };
const reader: Principal = { kind: "human", id: "reader@example.test" };

interface Seeded {
  pool: Pool;
  projectId: string;
}

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(owner, { slug: "alpha", name: "Alpha" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'viewer', $3)",
    [project.id, reader.id, owner.id],
  );
  return { pool, projectId: project.id };
}

/** Append `count` events inside one transaction each, returning their seqs. */
async function append(pool: Pool, projectId: string, count: number, type = "work_order.updated"): Promise<string[]> {
  const seqs: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const seq = await appendProjectEvent(client, {
        projectId,
        type,
        resourceId: `wo-${index}`,
        version: index + 1,
        summary: { index },
      });
      await client.query("COMMIT");
      seqs.push(seq);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return seqs;
}

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    const typed = error as ApiError;
    expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error("expected the call to be rejected");
}

/** Collect every frame a session emits, with a no-op wait so the loop is instant. */
async function drain(
  session: EventStreamSession,
  options: { signal?: AbortSignal; rounds?: number; wait?: (ms: number) => Promise<void> } = {},
): Promise<{ frames: string[]; reason: string }> {
  const frames: string[] = [];
  let rounds = 0;
  const reason = await runEventStream(
    session,
    (frame) => {
      frames.push(frame);
    },
    {
      signal: options.signal,
      pollIntervalMs: 0,
      // Drive at most `rounds` polls, then abort as a real client would.
      wait: options.wait ?? (async () => {
        rounds += 1;
        if (options.rounds !== undefined && rounds > options.rounds) {
          throw new AbortSignalError();
        }
      }),
    },
  ).catch((error) => {
    if (error instanceof AbortSignalError) return "stopped";
    throw error;
  });
  return { frames, reason: String(reason) };
}

/** Sentinel used to break out of `runEventStream` without failing the test. */
class AbortSignalError extends Error {}

/** Pull the ids out of formatted frames, in order. */
function idsOf(frames: readonly string[]): string[] {
  return frames
    .filter((frame) => frame.startsWith("id: "))
    .map((frame) => frame.slice(4, frame.indexOf("\n")));
}

describe("RP-F10 cursor resolution", () => {
  const bounds = { oldest: "1", high: "20" };

  it("takes the larger of Last-Event-ID and after", () => {
    // The client rebuilt a snapshot at 20 and then reconnected with a stale
    // `after=12`; taking 12 would replay eight events it already has.
    expect(resolveCursor({ lastEventId: "20", after: "12" }, bounds)).toEqual({
      after: "20",
      source: "last-event-id",
    });
    // The opposite: the header is from an old tab, the query is fresh.
    expect(resolveCursor({ lastEventId: "12", after: "20" }, bounds)).toEqual({
      after: "20",
      source: "after",
    });
  });

  it("uses whichever claim exists", () => {
    expect(resolveCursor({ lastEventId: "14" }, bounds).source).toBe("last-event-id");
    expect(resolveCursor({ after: "12" }, bounds).source).toBe("after");
    expect(resolveCursor({ lastEventId: null, after: null }, bounds)).toEqual({
      after: "20",
      source: "high-watermark",
    });
  });

  it("starts at the watermark when the client claims nothing", () => {
    // A page with no snapshot gets no history: the log is unbounded and every
    // event would be about a resource it never loaded.
    const empty = { oldest: null, high: "0" };
    expect(resolveCursor({}, empty)).toEqual({ after: "0", source: "high-watermark" });
  });

  it("rejects a malformed after but ignores a malformed Last-Event-ID", () => {
    // `after` is our contract, so bad input is a 422 the caller can fix.
    expect(() => resolveCursor({ after: "abc" }, bounds)).toThrow(/after 必须是非负整数/);
    expect(() => resolveCursor({ after: "-1" }, bounds)).toThrow(/after 必须是非负整数/);
    // A proxy that rewrites headers must not be able to wedge the page.
    expect(resolveCursor({ lastEventId: "garbage", after: "10" }, bounds)).toEqual({
      after: "10",
      source: "after",
    });
    expect(resolveCursor({ lastEventId: "garbage" }, bounds).source).toBe("high-watermark");
  });

  it("normalises leading zeros so two spellings compare equal", () => {
    expect(resolveCursor({ lastEventId: "0007" }, bounds).after).toBe("7");
    expect(resolveCursor({ lastEventId: "007", after: "7" }, bounds).after).toBe("7");
  });
});

describe("RP-F10 cursor safety", () => {
  it("accepts a cursor whose next event is still present", () => {
    // oldest = 5 means 5 can still be sent, so `after = 4` loses nothing.
    expect(checkCursor("4", { oldest: "5", high: "20" })).toBeNull();
    expect(checkCursor("5", { oldest: "5", high: "20" })).toBeNull();
    expect(checkCursor("20", { oldest: "5", high: "20" })).toBeNull();
  });

  it("refuses a cursor that points before the retained history", () => {
    // after=2 expects 3 next, but 3 and 4 are gone: sending 5 would be a hole.
    expect(checkCursor("2", { oldest: "5", high: "20" })).toBe("history-pruned");
    expect(checkCursor("0", { oldest: "5", high: "20" })).toBe("history-pruned");
  });

  it("refuses a cursor ahead of the log", () => {
    // Sequences are dense and follow commit order, so a client cannot legitimately
    // be ahead; being ahead means it is describing a different history.
    expect(checkCursor("21", { oldest: "5", high: "20" })).toBe("cursor-ahead-of-log");
  });

  it("treats an empty log as pruned only when the client claims history", () => {
    expect(checkCursor("0", { oldest: null, high: "0" })).toBeNull();
    expect(checkCursor("7", { oldest: null, high: "0" })).toBe("cursor-ahead-of-log");
  });
});

describe("RP-F10 frame formatting", () => {
  it("uses the seq as the event id", () => {
    const frame = formatEventFrame({
      projectId: "p",
      seq: "13",
      type: "work_order.updated",
      resourceId: "wo-1",
      version: 4,
      summary: { status: "running" },
      recordedAt: "2026-11-30T00:00:00.000Z",
    });
    expect(frame).toContain("id: 13\n");
    expect(frame).toContain("event: work_order.updated\n");
    expect(frame.startsWith("id: 13\n")).toBe(true);
    expect(frame.endsWith("\n\n")).toBe(true);
    // The payload is one line, so the frame boundary cannot be forged.
    const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeDefined();
    expect(JSON.parse(dataLine!.slice(6))).toMatchObject({ seq: "13", version: 4 });
  });

  it("cannot let a summary value break out of the data line", () => {
    const frame = formatEventFrame({
      projectId: "p",
      seq: "14",
      type: "work_order.updated",
      resourceId: "wo-1",
      version: 5,
      summary: { note: "line one\nid: 999\nevent: forged" },
      recordedAt: "2026-11-30T00:00:00.000Z",
    });
    // JSON.stringify escapes the newlines, so the only `id:` line is the real one.
    expect(frame.split("\n").filter((line) => line.startsWith("id: "))).toEqual(["id: 14"]);
    expect(frame.split("\n").filter((line) => line.startsWith("event: "))).toEqual([
      "event: work_order.updated",
    ]);
  });

  it("formats control, heartbeat and retry frames", () => {
    expect(formatControlFrame("resetRequired", { reason: "history-pruned" })).toBe(
      'event: resetRequired\ndata: {"reason":"history-pruned"}\n\n',
    );
    expect(formatHeartbeatFrame()).toBe(": keep-alive\n\n");
    expect(formatRetryFrame(DEFAULT_RETRY_HINT_MS)).toBe(`retry: ${DEFAULT_RETRY_HINT_MS}\n\n`);
    expect(formatRetryFrame(-5)).toBe("retry: 0\n\n");
  });

  it("asks intermediaries not to buffer", () => {
    const headers = sseHeaders();
    expect(headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(headers["cache-control"]).toContain("no-transform");
    expect(headers["x-accel-buffering"]).toBe("no");
  });
});

describe("RP-F10 stream delivery", () => {
  it("sends the events committed after the cursor, in order", async () => {
    // The plan's worked example: watermark 12, log holds 13 and 14.
    const { pool, projectId } = await seed();
    await append(pool, projectId, 12);
    const extra = await append(pool, projectId, 2);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "12" },
    });
    const first = await session.next({ retryHint: true });
    expect(first.done).toBe(false);
    expect(idsOf(first.frames)).toEqual(extra);
    expect(first.frames[0]).toBe(`retry: ${DEFAULT_RETRY_HINT_MS}\n\n`);
    await pool.end();
  });

  it("resumes from Last-Event-ID rather than the stale after", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 14);
    const extra = await append(pool, projectId, 1);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      // Exactly the reconnect in the plan: header 14, stale after 12.
      cursorInput: { lastEventId: "14", after: "12" },
    });
    const round = await session.next();
    expect(idsOf(round.frames)).toEqual(extra);
    await pool.end();
  });

  it("picks up an event appended while the stream is open", async () => {
    const { pool, projectId } = await seed();
    const [first] = await append(pool, projectId, 1);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
    });
    const round1 = await session.next();
    expect(idsOf(round1.frames)).toEqual([first]);

    // The whole point of polling: a commit that happens after the stream opened
    // still reaches the client.
    const [second] = await append(pool, projectId, 1);
    const round2 = await session.next();
    expect(idsOf(round2.frames)).toEqual([second]);
    expect(round2.cursor).toBe(second);
    await pool.end();
  });

  it("sends nothing when the log has not moved, and keeps the cursor honest", async () => {
    const { pool, projectId } = await seed();
    const [only] = await append(pool, projectId, 1);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
    });
    await session.next();
    const idle = await session.next({ heartbeat: true });
    expect(idsOf(idle.frames)).toEqual([]);
    // An idle round writes a comment frame, which `EventSource` discards.
    expect(idle.frames).toEqual([formatHeartbeatFrame()]);
    // The cursor did not move backwards.
    expect(idle.cursor).toBe(only);
    await pool.end();
  });

  it("pages through a backlog without waiting between pages", async () => {
    const { pool, projectId } = await seed();
    const seqs = await append(pool, projectId, 5);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
      pageSize: 2,
    });
    const seen: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const round = await session.next();
      seen.push(...idsOf(round.frames));
      if (!round.hasMore && round.frames.length === 0) break;
      if (!round.hasMore) {
        // One more empty read proves the backlog is drained.
        continue;
      }
    }
    expect(seen).toEqual(seqs);
    await pool.end();
  });

  it("reports hasMore so the driver does not sleep on a page boundary", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 3);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
      pageSize: 2,
    });
    const first = await session.next();
    expect(first.hasMore).toBe(true);
    const second = await session.next();
    expect(second.hasMore).toBe(false);
    await pool.end();
  });

  it("starts from the watermark when the client sends no cursor", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 6);
    const session = await openEventStream({ deps: { pool }, projectId, principal: owner });
    const round = await session.next();
    // Nothing is replayed for a client that established no snapshot.
    expect(idsOf(round.frames)).toEqual([]);
    expect(round.cursor).toBe("6");
    await pool.end();
  });
});

describe("RP-F10 cursor reset", () => {
  it("sends resetRequired and closes when the history was pruned", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 10);
    // Simulate retention having dropped everything below 8.
    await pool.query("DELETE FROM project_events WHERE project_id = $1 AND seq < 8", [projectId]);

    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "2" },
    });
    const round = await session.next();
    expect(round.done).toBe(true);
    expect(round.reason).toBe("reset-required");
    expect(round.frames).toHaveLength(1);
    expect(round.frames[0]).toContain("event: resetRequired");
    expect(round.frames[0]).toContain("history-pruned");
    // No event content leaks alongside the reset.
    expect(idsOf(round.frames)).toEqual([]);
    await pool.end();
  });

  it("accepts a cursor that sits exactly one below the retained history", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 10);
    await pool.query("DELETE FROM project_events WHERE project_id = $1 AND seq < 8", [projectId]);
    // after=7 expects 8 next, and 8 is still there — nothing was lost.
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "7" },
    });
    const round = await session.next();
    expect(round.done).toBe(false);
    expect(idsOf(round.frames)[0]).toBe("8");
    await pool.end();
  });

  it("sends resetRequired when the cursor is ahead of the log", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 3);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "99" },
    });
    const round = await session.next();
    expect(round.done).toBe(true);
    expect(round.frames[0]).toContain("cursor-ahead-of-log");
    await pool.end();
  });

  it("terminates the loop after a reset instead of reconnecting forever", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 5);
    await pool.query("DELETE FROM project_events WHERE project_id = $1 AND seq < 4", [projectId]);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "1" },
    });
    const { frames, reason } = await drain(session);
    expect(reason).toBe("reset-required");
    expect(frames.filter((frame) => frame.includes("resetRequired"))).toHaveLength(1);
    await pool.end();
  });
});

describe("RP-F10 authorization", () => {
  it("refuses before writing a frame when the principal may not read", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 1);
    // A non-member never gets a session at all, so the route can still answer
    // 401/403 with a JSON body.
    await expectApiError(
      openEventStream({
        deps: { pool },
        projectId,
        principal: { kind: "human", id: "stranger@example.test" },
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("refuses a service identity", async () => {
    const { pool, projectId } = await seed();
    await expectApiError(
      openEventStream({
        deps: { pool },
        projectId,
        principal: { kind: "runner", id: "runner-1" },
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("stops the stream once the reader is revoked", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 1);
    let current: Principal = reader;
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: reader,
      authorize: async () => current,
      cursorInput: { after: "0" },
    });
    const first = await session.next();
    expect(idsOf(first.frames)).toHaveLength(1);

    await pool.query("DELETE FROM project_members WHERE project_id = $1 AND member_id = $2", [
      projectId,
      reader.id,
    ]);
    // The re-check is what makes this work: without it the already-open session
    // would happily deliver the next committed event.
    const revoked = await session.next();
    expect(revoked.done).toBe(true);
    expect(revoked.reason).toBe("revoked");
    expect(revoked.frames).toHaveLength(1);
    expect(revoked.frames[0]).toContain("event: streamClosed");
    // The closure frame says why and nothing else.
    expect(revoked.frames[0]).not.toContain("work_order");
    await pool.end();
  });

  it("delivers no event content after a revocation even if one was committed", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 1);
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: reader,
      cursorInput: { after: "0" },
    });
    await session.next();
    await pool.query("DELETE FROM project_members WHERE project_id = $1 AND member_id = $2", [
      projectId,
      reader.id,
    ]);
    // Committed *after* the revocation, and it must not reach the client.
    const [secretSeq] = await append(pool, projectId, 1, "document.updated");
    const round = await session.next();
    expect(round.done).toBe(true);
    expect(idsOf(round.frames)).toEqual([]);
    expect(round.frames.join("")).not.toContain(secretSeq);
    await pool.end();
  });
});

describe("RP-F10 loop and teardown", () => {
  it("stops on an aborted client and releases the listener", async () => {
    const { pool, projectId } = await seed();
    await append(pool, projectId, 2);
    const controller = new AbortController();
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
      signal: controller.signal,
    });
    const run = runEventStream(session, () => undefined, {
      signal: controller.signal,
      pollIntervalMs: 0,
      wait: async () => {
        controller.abort();
      },
    });
    const reason = await run;
    expect(reason).toBe("client-closed");
    expect(session.ended).toBe(true);
    await pool.end();
  });

  it("is idempotent on close", async () => {
    const { pool, projectId } = await seed();
    const session = await openEventStream({ deps: { pool }, projectId, principal: owner });
    session.close("client-closed");
    session.close("revoked");
    expect(session.ended).toBe(true);
    // The second close did not change why it ended.
    const round = await session.next();
    expect(round.done).toBe(true);
    expect(round.reason).toBe("client-closed");
    await pool.end();
  });

  it("closes a session whose signal was already aborted", async () => {
    const { pool, projectId } = await seed();
    const controller = new AbortController();
    controller.abort();
    const session = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      signal: controller.signal,
    });
    expect(session.ended).toBe(true);
    const round = await session.next();
    expect(round.done).toBe(true);
    await pool.end();
  });

  it("reads bounds from the log and exposes them", async () => {
    const { pool, projectId } = await seed();
    expect(await readEventBounds(pool, projectId)).toEqual({ oldest: null, high: "0" });
    const seqs = await append(pool, projectId, 3);
    expect(await readEventBounds(pool, projectId)).toEqual({
      oldest: seqs[0],
      high: seqs[2],
    });
    await pool.end();
  });

  it("delivers every event exactly once across a drop and reconnect", async () => {
    const { pool, projectId } = await seed();
    const all = await append(pool, projectId, 8);

    // First connection: read the first two, then drop as a flaky network would.
    const firstSession = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
      pageSize: 2,
    });
    const seen: string[] = [];
    const one = await firstSession.next();
    seen.push(...idsOf(one.frames));
    const two = await firstSession.next();
    seen.push(...idsOf(two.frames));
    firstSession.close("client-closed");

    // Reconnect claiming the last id it processed, with a stale `after` still in
    // the URL from the first attempt.
    const secondSession = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { lastEventId: seen.at(-1)!, after: "0" },
      pageSize: 2,
    });
    for (;;) {
      const round = await secondSession.next();
      seen.push(...idsOf(round.frames));
      if (round.done || (!round.hasMore && round.frames.length === 0)) break;
    }

    // Nothing lost, nothing repeated.
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(all.length);
    await pool.end();
  });

  it("keeps two projects' streams apart", async () => {
    const { pool, projectId } = await seed();
    const other = await createProject(owner, { slug: "beta", name: "Beta" }, { pool });
    const alphaEvents = await append(pool, projectId, 2);
    const betaEvents = await append(pool, other.id, 2);
    // Both projects start their seq at 1, so the same id names different events.
    expect(alphaEvents).toEqual(betaEvents);

    const alphaSession = await openEventStream({
      deps: { pool },
      projectId,
      principal: owner,
      cursorInput: { after: "0" },
    });
    const alphaFrames = (await alphaSession.next()).frames;
    const alphaPage = await readEvents(pool, projectId, { after: "0" });
    expect(idsOf(alphaFrames)).toEqual(alphaPage.events.map((event) => event.seq));
    expect(alphaFrames.join("")).toContain(`"projectId":"${projectId}"`);
    expect(alphaFrames.join("")).not.toContain(other.id);
    await pool.end();
  });
});
