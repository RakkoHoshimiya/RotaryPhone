import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Pool, PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { createPool } from "@rotaryphone/api/db/pool";
import { migrate } from "@rotaryphone/api/db/migrate";
import {
  appendProjectEvent,
  assertEventType,
  assertSummary,
  readEventWatermark,
  readEvents,
} from "@rotaryphone/api/events/project-log";

const PROJECTS_SQL = readFileSync(
  fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url)),
  "utf8",
);
const EVENTS_SQL = readFileSync(
  fileURLToPath(new URL("../../infra/migrations/012-project-events.sql", import.meta.url)),
  "utf8",
);

let counter = 0;
const pools: Pool[] = [];

/** A throwaway schema with both migrations applied. */
async function freshSchema(): Promise<Pool> {
  counter += 1;
  const schema = `rp_f09_${process.pid}_${counter}`;
  const admin = createPool();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();

  const pool = createPool({ searchPath: `${schema},public` });
  pools.push(pool);
  await migrate(pool, [
    { id: "010-projects", sql: PROJECTS_SQL },
    { id: "012-project-events", sql: EVENTS_SQL },
  ]);
  return pool;
}

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

let projectCounter = 0;

async function seedProject(client: Pool | PoolClient): Promise<string> {
  projectCounter += 1;
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO projects (id, slug, name, time_zone, created_by)
     VALUES ($1, $2, $3, 'Asia/Shanghai', 'human-alice')`,
    [id, `alpha-${process.pid}-${projectCounter}`, "Alpha"],
  );
  return id;
}

describe("RP-F09 project events", () => {
  describe("migration shape", () => {
    it("keeps a per-project sequence as the only identity of an event", async () => {
      const pool = await freshSchema();
      const columns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_name = 'project_events' AND table_schema = current_schema()
          ORDER BY ordinal_position`,
      );
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        "project_id",
        "seq",
        "type",
        "resource_id",
        "version",
        "summary",
        "recorded_at",
      ]);
      const seq = columns.rows.find((row) => row.column_name === "seq");
      expect(seq?.data_type).toBe("bigint");
      expect(seq?.is_nullable).toBe("NO");
    });

    it("rejects a summary that is not a flat object", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      await expect(
        pool.query(
          `INSERT INTO project_events (project_id, seq, type, version, summary)
           VALUES ($1, 1, 'project.created', 1, '[1,2]'::jsonb)`,
          [projectId],
        ),
      ).rejects.toThrow(/project_events_summary_is_object/);
    });

    it("cascades with the project so a deleted project leaves no orphan timeline", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      await pool.query(
        `INSERT INTO project_events (project_id, seq, type, version) VALUES ($1, 1, 'project.created', 1)`,
        [projectId],
      );
      await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
      const left = await pool.query("SELECT 1 FROM project_events");
      expect(left.rowCount).toBe(0);
    });

    it("declares 010-projects as its dependency", () => {
      expect(EVENTS_SQL).toMatch(/^-- depends-on: 010-projects$/m);
    });
  });

  describe("appendProjectEvent", () => {
    it("allocates consecutive sequences starting at one", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const first = await appendProjectEvent(client, {
          projectId,
          type: "project.created",
          version: 1,
        });
        const second = await appendProjectEvent(client, {
          projectId,
          type: "member.granted",
          resourceId: "human-alice",
          version: 1,
          summary: { role: "owner" },
        });
        await client.query("COMMIT");
        expect([first, second]).toEqual(["1", "2"]);
      } finally {
        client.release();
      }
    });

    it("is invisible to readers until the transaction commits", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);

      const writer = await pool.connect();
      await writer.query("BEGIN");
      await appendProjectEvent(writer, { projectId, type: "project.created", version: 1 });

      const during = await readEvents(pool, projectId);
      expect(during.events).toEqual([]);
      expect(during.highWatermark).toBe("0");

      await writer.query("COMMIT");
      writer.release();

      const after = await readEvents(pool, projectId);
      expect(after.events.map((event) => event.type)).toEqual(["project.created"]);
      expect(after.highWatermark).toBe("1");
    });

    it("exposes nothing when the transaction rolls back", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);

      const writer = await pool.connect();
      await writer.query("BEGIN");
      await appendProjectEvent(writer, { projectId, type: "project.created", version: 1 });
      await writer.query("ROLLBACK");
      writer.release();

      const page = await readEvents(pool, projectId);
      expect(page.events).toEqual([]);
      expect(page.highWatermark).toBe("0");
    });

    it("refuses an unknown project", async () => {
      const pool = await freshSchema();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await expect(
          appendProjectEvent(client, {
            projectId: crypto.randomUUID(),
            type: "project.created",
            version: 1,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("keeps sequences separate between projects", async () => {
      const pool = await freshSchema();
      const alpha = await seedProject(pool);
      const beta = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, { projectId: alpha, type: "project.created", version: 1 });
        await appendProjectEvent(client, { projectId: beta, type: "project.created", version: 1 });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      expect((await readEvents(pool, alpha)).events.map((event) => event.seq)).toEqual(["1"]);
      expect((await readEvents(pool, beta)).events.map((event) => event.seq)).toEqual(["1"]);
    });

    it("strips the summary down to scalars and truncates long values", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, {
          projectId,
          type: "project.updated",
          version: 2,
          summary: { name: "x".repeat(600), version: 2, renamed: true, note: null },
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const [event] = (await readEvents(pool, projectId)).events;
      expect(event?.summary).toEqual({
        name: `${"x".repeat(500)}…`,
        version: 2,
        renamed: true,
        note: null,
      });
    });
  });

  describe("summary and type guards", () => {
    it("rejects a nested object in the summary", () => {
      expect(() => assertSummary({ detail: { nested: true } })).toThrow(TypeError);
      expect(() => assertSummary({ list: [1, 2] })).toThrow(TypeError);
    });

    it("rejects a sensitive field name in the summary", () => {
      for (const key of ["reasoning", "apiKey", "authorization", "token"]) {
        expect(() => assertSummary({ [key]: "leak" })).toThrow(/sensitive field/);
      }
    });

    it("rejects a summary with too many keys", () => {
      const wide = Object.fromEntries(
        Array.from({ length: 25 }, (_, index) => [`k${index}`, index]),
      );
      expect(() => assertSummary(wide)).toThrow(/too many keys/);
    });

    it("accepts an absent summary and normalises it to an empty digest", () => {
      expect(assertSummary(undefined)).toEqual({});
      expect(assertSummary(null)).toEqual({});
    });

    it("requires a dotted subject.verb event type", () => {
      expect(assertEventType("project.created")).toBe("project.created");
      expect(assertEventType("work_order.started")).toBe("work_order.started");
      for (const bad of ["created", "Project.Created", "project.", "", 7]) {
        expect(() => assertEventType(bad)).toThrow(TypeError);
      }
    });
  });

  describe("readEvents", () => {
    it("returns events strictly after the cursor", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const type of ["project.created", "project.updated", "member.granted"]) {
          await appendProjectEvent(client, { projectId, type, version: 1 });
        }
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const page = await readEvents(pool, projectId, { after: "1" });
      expect(page.events.map((event) => event.seq)).toEqual(["2", "3"]);
      expect(page.nextAfter).toBe("3");
      expect(page.highWatermark).toBe("3");
      expect(page.hasMore).toBe(false);
    });

    it("reports more work when the page is truncated", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (let index = 0; index < 5; index += 1) {
          await appendProjectEvent(client, { projectId, type: "project.updated", version: index + 1 });
        }
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const first = await readEvents(pool, projectId, { limit: 2 });
      expect(first.events.map((event) => event.seq)).toEqual(["1", "2"]);
      expect(first.hasMore).toBe(true);
      expect(first.highWatermark).toBe("5");

      const second = await readEvents(pool, projectId, { after: first.nextAfter, limit: 2 });
      expect(second.events.map((event) => event.seq)).toEqual(["3", "4"]);
      expect(second.hasMore).toBe(true);

      const third = await readEvents(pool, projectId, { after: second.nextAfter, limit: 2 });
      expect(third.events.map((event) => event.seq)).toEqual(["5"]);
      expect(third.hasMore).toBe(false);
    });

    it("never loses an event that commits while a consumer is paging", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);

      const writer = await pool.connect();
      await writer.query("BEGIN");
      await appendProjectEvent(writer, { projectId, type: "project.created", version: 1 });

      // The reader asks while the first event is still uncommitted.
      const empty = await readEvents(pool, projectId);
      expect(empty.events).toEqual([]);
      expect(empty.highWatermark).toBe("0");

      await writer.query("COMMIT");
      writer.release();

      // A second transaction starts before the reader's next poll.
      const second = await pool.connect();
      await second.query("BEGIN");
      await appendProjectEvent(second, {
        projectId,
        type: "member.granted",
        resourceId: "human-bob",
        version: 1,
      });
      await second.query("COMMIT");
      second.release();

      const caughtUp = await readEvents(pool, projectId, { after: empty.nextAfter });
      expect(caughtUp.events.map((event) => event.type)).toEqual([
        "project.created",
        "member.granted",
      ]);
    });

    it("assigns commit order, not statement order, to concurrent writers", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);

      // A starts first and holds the project lock; B blocks behind it. When A
      // commits, B must observe the higher sequence — otherwise a reader that
      // saw B's event first would later skip A's.
      const first = await pool.connect();
      const second = await pool.connect();
      try {
        await first.query("BEGIN");
        const firstSeq = await appendProjectEvent(first, {
          projectId,
          type: "project.created",
          version: 1,
        });
        expect(firstSeq).toBe("1");

        await second.query("BEGIN");
        const blocked = appendProjectEvent(second, {
          projectId,
          type: "member.granted",
          version: 1,
        });
        // Give the second writer a chance to actually reach the lock.
        await new Promise((resolve) => setTimeout(resolve, 50));
        await first.query("COMMIT");
        const secondSeq = await blocked;
        await second.query("COMMIT");
        expect(secondSeq).toBe("2");
      } finally {
        first.release();
        second.release();
      }

      const page = await readEvents(pool, projectId);
      expect(page.events.map((event) => [event.seq, event.type])).toEqual([
        ["1", "project.created"],
        ["2", "member.granted"],
      ]);
    });

    it("returns an empty page and a stable cursor at the end of the log", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, { projectId, type: "project.created", version: 1 });
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const page = await readEvents(pool, projectId, { after: "1" });
      expect(page.events).toEqual([]);
      expect(page.nextAfter).toBe("1");
      expect(page.hasMore).toBe(false);
    });

    it("rejects an out-of-range limit", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      await expect(readEvents(pool, projectId, { limit: 0 })).rejects.toThrow(TypeError);
      await expect(readEvents(pool, projectId, { limit: 501 })).rejects.toThrow(TypeError);
    });

    it("reads the watermark without reading a page", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      expect(await readEventWatermark(pool, projectId)).toBe("0");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, { projectId, type: "project.created", version: 1 });
        await appendProjectEvent(client, { projectId, type: "project.updated", version: 2 });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      expect(await readEventWatermark(pool, projectId)).toBe("2");
    });

    it("serialises recordedAt as an ISO-8601 instant", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, { projectId, type: "project.created", version: 1 });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const [event] = (await readEvents(pool, projectId)).events;
      expect(event?.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it("carries no payload beyond the flat digest", async () => {
      const pool = await freshSchema();
      const projectId = await seedProject(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, {
          projectId,
          type: "project.created",
          version: 1,
          summary: { slug: "alpha", timeZone: "Asia/Shanghai" },
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const [event] = (await readEvents(pool, projectId)).events;
      expect(Object.keys(event ?? {})).toEqual([
        "projectId",
        "seq",
        "type",
        "resourceId",
        "version",
        "summary",
        "recordedAt",
      ]);
      expect(Object.values(event?.summary ?? {}).every((value) => typeof value !== "object")).toBe(true);
    });
  });
});
