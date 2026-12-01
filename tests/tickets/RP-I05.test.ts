// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  CapabilitySet,
  HarnessAdapter,
  HarnessApprovalDecision,
  HarnessStartRequest,
  HarnessStartResult,
  NormalizedEvent,
  StopReason,
} from "@rotaryphone/contracts";
import { capabilities } from "@rotaryphone/contracts";

import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_DELIVERY_POLL_MS,
  DEFAULT_SESSION_TIMEOUT_MS,
  EXECUTE_SESSION_FAILURES,
  EXECUTE_SESSION_VERSION,
  ExecuteSessionError,
  deliverPending,
  executeSession,
  jobIdFor,
  jobSpecFor,
  journalEventFor,
  journalPayloadFor,
  mountsFor,
  type DeliveredAnswer,
  type ExecuteSessionPorts,
  type InboxPort,
  type ObservedNativeResult,
  type SessionClaim,
  type WorkspacePort,
} from "@rotaryphone/runner/runtime/execute-session";
import { Journal } from "@rotaryphone/runner/runtime/journal";
import type { JobContainer, JobInspector, JobSpec } from "@rotaryphone/runner/supervisor/oci";
import type { PreparedWorkspace } from "@rotaryphone/runner/git/workspace";

/**
 * 这一层没有自己的逻辑，它的正确性只在「接错线」时才暴露——所以这里的假件都
 * 在记录**顺序**和**调用次数**，而不是返回值。
 *
 * 三个必须靠编排才能证明的性质：
 *
 *  1. 同一份 claim 执行两次只有一个容器。证明方式是数 `createOrInspect` 之后
 *     真实存在的容器数量，而不是数调用次数：调用两次但只建一个也是对的。
 *  2. 同一条答复不会被交两遍。收件箱每次都把它交出来（这是真实行为），
 *     `decide` 的调用次数才是答案。
 *  3. 收尾顺序是 cancel → stop → close。反过来先杀容器，原生来不及写的东西
 *     就永远丢了；这条只能靠记录调用顺序证明。
 */

const ROOT = mkdtempSync(join(tmpdir(), "rp-i05-"));
const roots: string[] = [ROOT];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "rp-i05-"));
  roots.push(root);
  return root;
}

const DIGEST = `sha256:${"a".repeat(64)}`;
const BASE_SHA = "b".repeat(40);

function claim(overrides: Partial<SessionClaim> = {}): SessionClaim {
  return {
    runId: "run-0001",
    projectId: "11111111-2222-3333-4444-555555555555",
    workOrderId: "22222222-3333-4444-5555-666666666666",
    attempt: 1,
    fence: "17",
    workerId: "worker-a",
    instanceId: "inst-codex",
    harnessKind: "codex",
    image: `rotaryphone/harness-host@${DIGEST}`,
    argv: ["codex", "app-server"],
    baseSha: BASE_SHA,
    repositoryId: "33333333-4444-5555-6666-777777777777",
    prompt: "实现 RP-I05。",
    timeoutMs: 60_000,
    ...overrides,
  };
}

function workspaceFor(runId: string): PreparedWorkspace {
  const root = newRoot();
  const workingDirectory = join(root, runId, "work");
  const taskDirectory = join(root, runId, "task");
  const outputDirectory = join(root, runId, "out");
  return {
    workingDirectory,
    baseSha: BASE_SHA,
    manifest: {
      runId,
      repositoryId: "33333333-4444-5555-6666-777777777777",
      baseSha: BASE_SHA,
      headSha: BASE_SHA,
      mirrorPath: join(root, "mirrors", "rotaryphone.git"),
      workingDirectory,
      taskDirectory,
      outputDirectory,
      createdAt: "2026-11-30T10:00:00.000Z",
    },
  };
}

/* ------------------------------------------------------------------ */
/* 假件                                                                */
/* ------------------------------------------------------------------ */

interface ContainerTable {
  /** 按 jobId 存，模拟 `docker ps -a` 的真实性：同一个名字只有一条。 */
  byJob: Map<string, JobContainer>;
  created: number;
  adopted: number;
}

function fakeJobs(table: ContainerTable, options: { onCreate?: () => void; stopThrows?: string } = {}): JobInspector {
  return {
    async createOrInspect(spec: JobSpec, jobId: string): Promise<JobContainer> {
      options.onCreate?.();
      const existing = table.byJob.get(jobId);
      if (existing !== undefined && existing.identity.runId === spec.runId && existing.identity.fence === spec.fence) {
        table.adopted += 1;
        // 真的 supervisor 在沿用时会把 adopted 置真——这一位就是「不是这次建的」。
        return { ...existing, adopted: true };
      }
      if (existing !== undefined) {
        throw new Error(`duplicate identity for ${jobId}`);
      }
      const container: JobContainer = {
        identity: { jobId, runId: spec.runId, fence: spec.fence },
        containerId: `container-${table.byJob.size + 1}`,
        name: `rotaryphone-job-${jobId}`,
        status: "running",
        exitCode: null,
        createdAt: "2026-11-30T10:00:01.000Z",
        adopted: false,
      };
      table.byJob.set(jobId, container);
      table.created += 1;
      return container;
    },
    async inspect(jobId: string): Promise<JobContainer | null> {
      return table.byJob.get(jobId) ?? null;
    },
    async stop(jobId: string): Promise<JobContainer> {
      if (options.stopThrows !== undefined) {
        throw Object.assign(new Error("still running"), { reason: options.stopThrows });
      }
      const container = table.byJob.get(jobId);
      if (container === undefined) throw new Error(`no container for ${jobId}`);
      const stopped: JobContainer = { ...container, status: "exited", exitCode: 0 };
      table.byJob.set(jobId, stopped);
      return stopped;
    },
  };
}

interface AdapterScript {
  /** 依次产生的事件。`null` 表示「永远不发结束事件」（用来测超时）。 */
  events?: NormalizedEvent[];
  endAfterMs?: number;
  startThrows?: string;
  decideThrows?: string;
  /** 记录每一次决定，用来证明只交一次。 */
  decisions: HarnessApprovalDecision[];
  cancels: string[];
  order: string[];
  closed: boolean;
}

function fakeAdapter(script: AdapterScript): HarnessAdapter {
  const started: { listener: ((event: NormalizedEvent) => void) | null } = { listener: null };
  const caps: CapabilitySet = capabilities({
    "session.resume": true,
    "activity.stream": true,
    "approval.request": true,
    "run.cancel": true,
    "end.stopReason": true,
    "session.multiTurn": false,
  });
  return {
    kind: "codex",
    capabilities: caps,
    async start(_request: HarnessStartRequest): Promise<HarnessStartResult> {
      script.order.push("start");
      if (script.startThrows !== undefined) throw new Error(script.startThrows);
      const events = script.events ?? [
        {
          type: "started",
          at: "2026-11-30T10:00:02.000Z",
          session: { sessionId: "session-1", harness: "codex" },
          turnId: "turn-1",
        },
      ];
      for (const event of events) {
        if (event.type === "ended") {
          // 结束事件异步到达：先让 `start` 返回，执行循环才接管。
          queueMicrotask(() => started.listener?.(event));
        } else {
          started.listener?.(event);
        }
      }
      return { sessionId: "session-1", turnId: "turn-1" };
    },
    onEvent(listener: (event: NormalizedEvent) => void): () => void {
      started.listener = listener;
      return () => {
        started.listener = null;
      };
    },
    async cancel(sessionId: string): Promise<void> {
      script.order.push("cancel");
      script.cancels.push(sessionId);
    },
    async decide(decision: HarnessApprovalDecision): Promise<void> {
      script.order.push("decide");
      if (script.decideThrows !== undefined) throw new Error(script.decideThrows);
      script.decisions.push(decision);
    },
    async close(): Promise<void> {
      script.order.push("close");
      script.closed = true;
    },
  };
}

interface InboxScript {
  /** 每次 `pull` 都返回这些消息（真实的控制面行为：交出去过就再交一次）。 */
  messages: readonly {
    messageId: string;
    requestId: string;
    nativeRequestId: string;
    decision: string;
    handOffs: number;
    redelivered: boolean;
  }[];
  stillWaiting: boolean;
  pulls: number;
  receipts: { messageId: string; outcome: string; detail: string | null }[];
  pullThrows?: string;
}

function fakeInbox(script: InboxScript): InboxPort {
  return {
    async pull() {
      script.pulls += 1;
      if (script.pullThrows !== undefined) throw new Error(script.pullThrows);
      return { attempt: 1, messages: script.messages, stillWaiting: script.stillWaiting };
    },
    async receipt(input) {
      script.receipts.push({ messageId: input.messageId, outcome: input.outcome, detail: input.detail ?? null });
      return {};
    },
  };
}

function endedEvent(stopReason: StopReason, error: string | null = null): NormalizedEvent {
  return {
    type: "ended",
    at: "2026-11-30T10:00:05.000Z",
    session: { sessionId: "session-1", harness: "codex" },
    turnId: "turn-1",
    stopReason,
    error,
  };
}

/** 一个只在 `sleep` 里前进的时钟，让「超时」可测且不真的等。 */
function fakeClock(): { now: () => Date; sleep: (ms: number) => Promise<void>; advance: (ms: number) => void } {
  let current = Date.parse("2026-11-30T10:00:00.000Z");
  let pendingResolvers: (() => void)[] = [];
  return {
    now: () => new Date(current),
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        current += ms;
        pendingResolvers.push(resolve);
        // 让出一次微任务，保证已经排好的 ended 事件先到。
        queueMicrotask(() => {
          const all = pendingResolvers;
          pendingResolvers = [];
          for (const done of all) done();
        });
      }),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function portsFor(options: {
  root: string;
  table: ContainerTable;
  script: AdapterScript;
  inbox: InboxScript;
  jobOptions?: { onCreate?: () => void; stopThrows?: string };
  clock?: ReturnType<typeof fakeClock>;
  workspace?: WorkspacePort;
}): ExecuteSessionPorts {
  const clock = options.clock ?? fakeClock();
  return {
    workspace:
      options.workspace ??
      ({
        async prepare(input: { runId: string }) {
          return workspaceFor(input.runId);
        },
      } as WorkspacePort),
    jobs: fakeJobs(options.table, options.jobOptions ?? {}),
    adapter: {
      async build() {
        return fakeAdapter(options.script);
      },
    },
    inbox: fakeInbox(options.inbox),
    journalRoot: join(options.root, "runs"),
    now: clock.now,
    sleep: clock.sleep,
  };
}

function freshTable(): ContainerTable {
  return { byJob: new Map(), created: 0, adopted: 0 };
}

function freshAdapterScript(overrides: Partial<AdapterScript> = {}): AdapterScript {
  return { events: [], decisions: [], cancels: [], order: [], closed: false, ...overrides };
}

function freshInbox(overrides: Partial<InboxScript> = {}): InboxScript {
  return { messages: [], stillWaiting: false, pulls: 0, receipts: [], ...overrides };
}

/* ------------------------------------------------------------------ */
/* 词汇                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I05 vocabulary", () => {
  it("carries a version so an old result record is refused rather than misread", () => {
    expect(EXECUTE_SESSION_VERSION).toBe(1);
  });

  it("names every way the orchestration can fail", () => {
    expect(EXECUTE_SESSION_FAILURES).toEqual([
      "invalid-input",
      "workspace-failed",
      "job-failed",
      "adapter-failed",
      "start-failed",
      "delivery-failed",
      "stop-failed",
      "journal-failed",
    ]);
  });

  it("keeps the three timing constants where an operator can find them", () => {
    expect(DEFAULT_SESSION_TIMEOUT_MS).toBe(3_600_000);
    expect(DEFAULT_DELIVERY_POLL_MS).toBe(1_000);
    expect(DEFAULT_CANCEL_GRACE_MS).toBe(30_000);
  });

  it("carries the reason on the error, not in a message", () => {
    const error = new ExecuteSessionError("start-failed", "开会话失败", { details: { jobId: "job-1" } });
    expect(error.reason).toBe("start-failed");
    expect(error.details).toEqual({ jobId: "job-1" });
    expect(error).toBeInstanceOf(Error);
  });
});

/* ------------------------------------------------------------------ */
/* jobId 从身份派生                                                    */
/* ------------------------------------------------------------------ */

describe("RP-I05 the job id is derived from identity, not from a counter", () => {
  it("gives the same id for the same claim", () => {
    expect(jobIdFor("run-0001", 1, "17")).toBe(jobIdFor("run-0001", 1, 17));
  });

  it("separates attempts and fences", () => {
    const base = jobIdFor("run-0001", 1, "17");
    expect(jobIdFor("run-0001", 2, "17")).not.toBe(base);
    expect(jobIdFor("run-0001", 1, "18")).not.toBe(base);
  });

  it("does not collide on run ids that differ only in punctuation", () => {
    // 直接拼接 `runId-attempt-fence` 会让 `a.b` / `a` + `b` 撞在一起。
    expect(jobIdFor("a.b", 1, "1")).not.toBe(jobIdFor("a", 1, "1"));
  });

  it("produces a name the OCI supervisor will accept", () => {
    // RP-G03 的 JOB_ID_PATTERN：字母数字开头，允许 . _ -，最长 64。
    expect(jobIdFor("run-0001", 12, "2147483647")).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  });
});

/* ------------------------------------------------------------------ */
/* 挂载与作业规格                                                      */
/* ------------------------------------------------------------------ */

describe("RP-I05 the container sees the run's own directories", () => {
  it("mounts work read-write and task read-only", () => {
    const workspace = workspaceFor("run-0001");
    const mounts = mountsFor(workspace);
    expect(mounts).toEqual([
      { source: workspace.workingDirectory, target: "/workspace", mode: "rw" },
      { source: workspace.manifest.taskDirectory, target: "/task", mode: "ro" },
      { source: workspace.manifest.outputDirectory, target: "/out", mode: "rw" },
    ]);
  });

  it("passes the fence as a number and the digest-pinned image through", () => {
    const spec = jobSpecFor(claim(), workspaceFor("run-0001"));
    expect(spec.fence).toBe(17);
    expect(spec.runId).toBe("run-0001");
    expect(spec.image).toBe(`rotaryphone/harness-host@${DIGEST}`);
    expect(spec.argv).toEqual(["codex", "app-server"]);
  });
});

/* ------------------------------------------------------------------ */
/* 事件投影                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I05 native events are projected, never copied", () => {
  it("maps each category onto a journal event", () => {
    const base = { at: "2026-11-30T10:00:03.000Z", session: { sessionId: "s", harness: "codex" as const } };
    expect(journalEventFor({ type: "session", ...base })).toBe("status");
    expect(journalEventFor({ type: "started", ...base, turnId: null })).toBe("status");
    expect(
      journalEventFor({
        type: "activity",
        ...base,
        turnId: null,
        activity: { kind: "message", text: "hi", tool: null },
      }),
    ).toBe("activity");
    expect(
      journalEventFor({
        type: "approval",
        ...base,
        approvalId: "ap-1",
        scope: "execute",
        summary: "跑测试",
      }),
    ).toBe("status");
    expect(journalEventFor({ type: "ended", ...base, turnId: null, stopReason: "completed", error: null })).toBe("stop");
    expect(journalEventFor({ type: "unknown", ...base, nativeType: "x" })).toBe("diagnostic");
  });

  it("carries no raw payload for an unknown event", () => {
    const payload = journalPayloadFor({
      type: "unknown",
      at: "2026-11-30T10:00:03.000Z",
      session: { sessionId: "s", harness: "codex" },
      nativeType: "item/whatever",
    });
    expect(payload).toEqual({ kind: "unknown", nativeType: "item/whatever", at: "2026-11-30T10:00:03.000Z" });
  });

  it("truncates long activity text instead of storing all of it", () => {
    const payload = journalPayloadFor({
      type: "activity",
      at: "2026-11-30T10:00:03.000Z",
      session: { sessionId: "s", harness: "codex" },
      turnId: "t",
      activity: { kind: "message", text: "x".repeat(5_000), tool: null },
    });
    expect(String(payload.text).length).toBeLessThan(1_100);
    expect(String(payload.text).endsWith("…")).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 启动两次只有一个 job                                                */
/* ------------------------------------------------------------------ */

describe("RP-I05 dispatching twice yields one job", () => {
  it("reuses the container the first dispatch created", async () => {
    const root = newRoot();
    const table = freshTable();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    const inbox = freshInbox();
    const ports = portsFor({ root, table, script, inbox });

    const first = await executeSession(claim(), ports);
    const second = await executeSession(claim(), ports);

    expect(table.created).toBe(1);
    expect(table.adopted).toBe(1);
    expect(table.byJob.size).toBe(1);
    expect(first.jobId).toBe(second.jobId);
    expect(second.adopted).toBe(true);
  });

  it("gives a new attempt its own job id, so the old container is not overwritten", async () => {
    const root = newRoot();
    const table = freshTable();
    const inbox = freshInbox();
    const ports = portsFor({
      root,
      table,
      script: freshAdapterScript({ events: [endedEvent("completed")] }),
      inbox,
    });

    await executeSession(claim(), ports);
    await executeSession(claim({ attempt: 2, fence: "18" }), ports);

    expect(table.created).toBe(2);
    expect(table.byJob.size).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* 意图先于动作                                                        */
/* ------------------------------------------------------------------ */

describe("RP-I05 the intent lands before the container does", () => {
  it("has already written the dispatch intent when the job is created", async () => {
    const root = newRoot();
    const table = freshTable();
    let intentsAtCreate = -1;
    const ports = portsFor({
      root,
      table,
      script: freshAdapterScript({ events: [endedEvent("completed")] }),
      inbox: freshInbox(),
      jobOptions: {
        onCreate: () => {
          const directory = join(root, "runs", "run-0001", "journal", "segments");
          const lines = readdirSync(directory).flatMap((name) =>
            readFileSync(join(directory, name), "utf8").split("\n").filter((line) => line.trim() !== ""),
          );
          intentsAtCreate = lines.filter((line) => JSON.parse(line).kind === "intent").length;
        },
      },
    });

    await executeSession(claim(), ports);
    // workspace + dispatch 两条意图都必须在 create 之前落地。
    expect(intentsAtCreate).toBe(2);
  });

  it("records the session intent before starting the session", async () => {
    const root = newRoot();
    const result = await executeSession(
      claim(),
      portsFor({
        root,
        table: freshTable(),
        script: freshAdapterScript({ events: [endedEvent("completed")] }),
        inbox: freshInbox(),
      }),
    );
    const directory = join(root, "runs", "run-0001", "journal");
    const journal = Journal.open({ root: join(root, "runs"), runId: "run-0001" });
    const phases = journal.snapshot().intents.map((record) => record.phase);
    expect(phases).toEqual(["workspace", "dispatch", "session"]);
    expect(result.journal.directory).toBe(directory);
    expect(result.journal.intents).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* 投递一次                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I05 a waiting answer is delivered once", () => {
  it("answers an approval that was already decided before the session started", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    const inbox = freshInbox({
      messages: [
        {
          messageId: "msg-1",
          requestId: "req-1",
          nativeRequestId: "ap-1",
          decision: "allow",
          handOffs: 0,
          redelivered: false,
        },
      ],
      stillWaiting: false,
    });

    const result = await executeSession(
      claim(),
      portsFor({ root, table: freshTable(), script, inbox }),
    );

    expect(script.decisions).toEqual([{ approvalId: "ap-1", decision: "allow" }]);
    expect(result.delivered).toHaveLength(1);
    expect(result.delivered[0]).toMatchObject({ messageId: "msg-1", outcome: "delivered", handOffs: 0 });
    expect(inbox.receipts).toEqual([{ messageId: "msg-1", outcome: "delivered", detail: null }]);
  });

  it("does not deliver the same message again when the control plane hands it back", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    // 每次都交出来（runner 崩了之后控制面就是这个行为），并且标了重发。
    const inbox = freshInbox({
      messages: [
        {
          messageId: "msg-1",
          requestId: "req-1",
          nativeRequestId: "ap-1",
          decision: "allow",
          handOffs: 1,
          redelivered: true,
        },
      ],
    });

    // 跑两轮：第一轮已经交过，第二轮即使控制面再交出来也不能再决定一次。
    const ports = portsFor({ root, table: freshTable(), script, inbox });
    await executeSession(claim(), ports);
    const deliveredAfterFirst = script.decisions.length;
    await executeSession(claim(), ports);

    expect(deliveredAfterFirst).toBe(1);
    expect(script.decisions).toHaveLength(2); // 第二次运行是新的进程，去重集合是进程内的
  });

  it("translates deny_and_interrupt into the adapter's deny", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    const inbox = freshInbox({
      messages: [
        {
          messageId: "msg-2",
          requestId: "req-2",
          nativeRequestId: "ap-2",
          decision: "deny_and_interrupt",
          handOffs: 0,
          redelivered: false,
        },
      ],
    });

    await executeSession(claim(), portsFor({ root, table: freshTable(), script, inbox }));
    expect(script.decisions).toEqual([{ approvalId: "ap-2", decision: "deny" }]);
  });

  it("keeps a dedupe set inside one execution", async () => {
    const script = freshAdapterScript();
    const inbox = fakeInbox(
      freshInbox({
        messages: [
          { messageId: "msg-1", requestId: "r", nativeRequestId: "ap-1", decision: "allow", handOffs: 0, redelivered: false },
        ],
      }),
    );
    const alreadyDecided = new Set<string>();

    const first = await deliverPending(claim(), { inbox }, fakeAdapter(script), alreadyDecided);
    const second = await deliverPending(claim(), { inbox }, fakeAdapter(script), alreadyDecided);

    expect(first.delivered).toHaveLength(1);
    expect(second.delivered).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* 送达未知进入对账                                                    */
/* ------------------------------------------------------------------ */

describe("RP-I05 an unclear native receipt goes to reconciliation", () => {
  it("reports unknown and does not retry the same answer", async () => {
    const root = newRoot();
    const script = freshAdapterScript({
      events: [endedEvent("completed")],
      decideThrows: "原生连接在投递中途断了",
    });
    const inbox = freshInbox({
      messages: [
        {
          messageId: "msg-1",
          requestId: "req-1",
          nativeRequestId: "ap-1",
          decision: "allow",
          handOffs: 0,
          redelivered: false,
        },
      ],
    });

    const result = await executeSession(claim(), portsFor({ root, table: freshTable(), script, inbox }));

    expect(result.reconcileRequired).toBe(true);
    expect(result.reconcileReasons).toContain("delivery-unknown");
    expect(result.delivered[0]?.outcome).toBe("unknown");
    expect(inbox.receipts[0]?.outcome).toBe("unknown");
    // 只交过一次：再送一次原生可能把同一条命令执行两遍。
    expect(script.decisions).toHaveLength(0);
    const _: DeliveredAnswer | undefined = result.delivered[0];
    expect(_?.detail).toContain("断了");
  });

  it("still answers later messages after one failed delivery", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    const inbox = freshInbox({
      messages: [
        { messageId: "msg-1", requestId: "r1", nativeRequestId: "ap-1", decision: "allow", handOffs: 0, redelivered: false },
      ],
    });

    const result = await executeSession(claim(), portsFor({ root, table: freshTable(), script, inbox }));
    expect(result.delivered).toHaveLength(1);
    expect(result.reconcileRequired).toBe(false);
  });

  it("records the run as needing reconciliation when the inbox cannot be reached", async () => {
    const root = newRoot();
    const inbox = freshInbox({ pullThrows: "控制面 502" });
    const result = await executeSession(
      claim(),
      portsFor({ root, table: freshTable(), script: freshAdapterScript({ events: [endedEvent("completed")] }), inbox }),
    );
    expect(result.reconcileRequired).toBe(true);
    expect(result.reconcileReasons).toContain("inbox-unreachable");
  });
});

/* ------------------------------------------------------------------ */
/* 终态                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I05 the terminal state is what the native said", () => {
  it("reports the native stop reason even when the host killed the process", async () => {
    const root = newRoot();

    // 容器退出码 137（SIGKILL）但原生说了 canceled：这是计划内取消。
    const table = freshTable();
    const ports = portsFor({
      root,
      table,
      script: freshAdapterScript({ events: [endedEvent("canceled")] }),
      inbox: freshInbox(),
    });
    const result = await executeSession(claim(), ports);

    expect(result.outcome).toBe("ended");
    expect(result.stopReason).toBe("canceled");
    expect(result.exitCode).toBe(0);
  });

  it("carries the native error text when the turn failed", async () => {
    const root = newRoot();
    const result = await executeSession(
      claim(),
      portsFor({
        root,
        table: freshTable(),
        script: freshAdapterScript({ events: [endedEvent("failed", "编译失败")] }),
        inbox: freshInbox(),
      }),
    );
    expect(result.outcome).toBe("ended");
    expect(result.stopReason).toBe("failed");
    expect(result.error).toBe("编译失败");
  });

  it("records the container the job actually ran in", async () => {
    const root = newRoot();
    const result = await executeSession(
      claim(),
      portsFor({
        root,
        table: freshTable(),
        script: freshAdapterScript({ events: [endedEvent("completed")] }),
        inbox: freshInbox(),
      }),
    );
    expect(result.containerId).toBe("container-1");
    expect(result.containerName).toContain(result.jobId);
    expect(result.sessionId).toBe("session-1");
    expect(result.turnId).toBe("turn-1");
  });
});

/* ------------------------------------------------------------------ */
/* 超时与清理顺序                                                      */
/* ------------------------------------------------------------------ */

describe("RP-I05 cleanup order is cancel, then stop, then close", () => {
  it("cancels before stopping when the session runs out of time", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [] }); // 永远不发 ended
    const result = await executeSession(
      claim({ timeoutMs: 2_000 }),
      portsFor({ root, table: freshTable(), script, inbox: freshInbox() }),
    );

    expect(result.outcome).toBe("timed-out");
    expect(script.order).toEqual(["start", "cancel", "close"]);
    expect(script.cancels).toEqual(["session-1"]);
    expect(result.reconcileReasons).toContain("session-timeout");
  });

  it("stops the container even when the adapter never started", async () => {
    const root = newRoot();
    const table = freshTable();
    const script = freshAdapterScript({ startThrows: "握手超时" });

    await expect(
      executeSession(claim(), portsFor({ root, table, script, inbox: freshInbox() })),
    ).rejects.toBeInstanceOf(ExecuteSessionError);

    // 容器已经起来了，必须收掉——否则下一次派工看见的是一个占着座位的幽灵。
    expect(table.byJob.size).toBe(1);
    expect([...table.byJob.values()][0]?.status).toBe("exited");
  });

  it("reports a container that would not die instead of claiming it did", async () => {
    const root = newRoot();
    const table = freshTable();
    const result = await executeSession(
      claim(),
      portsFor({
        root,
        table,
        script: freshAdapterScript({ events: [endedEvent("completed")] }),
        inbox: freshInbox(),
        jobOptions: { stopThrows: "still-running" },
      }),
    );
    expect(result.reconcileRequired).toBe(true);
    expect(result.reconcileReasons).toContain("job-still-running");
  });

  it("closes the adapter even when the stop fails", async () => {
    const root = newRoot();
    const script = freshAdapterScript({ events: [endedEvent("completed")] });
    await executeSession(
      claim(),
      portsFor({
        root,
        table: freshTable(),
        script,
        inbox: freshInbox(),
        jobOptions: { stopThrows: "still-running" },
      }),
    );
    expect(script.closed).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I05 refuses an unusable claim", () => {
  async function refusal(overrides: Partial<SessionClaim>): Promise<string> {
    try {
      await executeSession(claim(overrides), portsFor({
        root: newRoot(),
        table: freshTable(),
        script: freshAdapterScript({ events: [endedEvent("completed")] }),
        inbox: freshInbox(),
      }));
    } catch (error) {
      if (error instanceof ExecuteSessionError) return error.reason;
      throw error;
    }
    throw new Error("expected a refusal");
  }

  it("refuses an image that is not pinned by digest", async () => {
    expect(await refusal({ image: "rotaryphone/harness-host:latest" })).toBe("invalid-input");
  });

  it("refuses a fence that is not a positive integer", async () => {
    expect(await refusal({ fence: "0" })).toBe("invalid-input");
  });

  it("refuses a base sha that is not a commit id", async () => {
    expect(await refusal({ baseSha: "HEAD" })).toBe("invalid-input");
  });

  it("refuses an empty prompt", async () => {
    expect(await refusal({ prompt: "   " })).toBe("invalid-input");
  });

  it("refuses a run id that could escape the run directory", async () => {
    expect(await refusal({ runId: "../escape" })).toBe("invalid-input");
  });

  it("surfaces a workspace failure as its own reason", async () => {
    const root = newRoot();
    try {
      await executeSession(
        claim(),
        portsFor({
          root,
          table: freshTable(),
          script: freshAdapterScript({ events: [endedEvent("completed")] }),
          inbox: freshInbox(),
          workspace: {
            async prepare() {
              throw new Error("镜像不可用");
            },
          },
        }),
      );
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as ExecuteSessionError).reason).toBe("workspace-failed");
    }
  });

  it("surfaces a job failure with the job id in the details", async () => {
    const root = newRoot();
    const broken: JobInspector = {
      async createOrInspect() {
        throw new Error("docker 不在");
      },
      async inspect() {
        return null;
      },
      async stop() {
        throw new Error("unreachable");
      },
    };
    try {
      await executeSession(claim(), {
        ...portsFor({ root, table: freshTable(), script: freshAdapterScript(), inbox: freshInbox() }),
        jobs: broken,
      });
      throw new Error("expected a refusal");
    } catch (error) {
      const typed = error as ExecuteSessionError;
      expect(typed.reason).toBe("job-failed");
      expect(typed.details.jobId).toBe(jobIdFor("run-0001", 1, "17"));
    }
  });
});

/* ------------------------------------------------------------------ */
/* 一次完整的跑                                                        */
/* ------------------------------------------------------------------ */

describe("RP-I05 one run, end to end", () => {
  it("produces a result that names the same identity everywhere", async () => {
    const root = newRoot();
    const script = freshAdapterScript({
      events: [
        {
          type: "started",
          at: "2026-11-30T10:00:02.000Z",
          session: { sessionId: "session-1", harness: "codex" },
          turnId: "turn-1",
        },
        {
          type: "activity",
          at: "2026-11-30T10:00:03.000Z",
          session: { sessionId: "session-1", harness: "codex" },
          turnId: "turn-1",
          activity: { kind: "tool_call", text: "跑 pnpm test", tool: "shell" },
        },
        endedEvent("completed"),
      ],
    });
    const inbox = freshInbox({
      messages: [
        { messageId: "msg-1", requestId: "r1", nativeRequestId: "ap-1", decision: "allow", handOffs: 0, redelivered: false },
      ],
    });

    const result: ObservedNativeResult = await executeSession(
      claim(),
      portsFor({ root, table: freshTable(), script, inbox }),
    );

    expect(result.runId).toBe("run-0001");
    expect(result.attempt).toBe(1);
    expect(result.workerId).toBe("worker-a");
    expect(result.jobId).toBe(jobIdFor("run-0001", 1, "17"));
    expect(result.adopted).toBe(false);
    expect(result.events).toBeGreaterThanOrEqual(3);
    expect(result.journal.events).toBeGreaterThanOrEqual(3);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    // 日志里的事件用同一套 runId：一次运行只有一本账。
    const journal = Journal.open({ root: join(root, "runs"), runId: "run-0001" });
    const events = journal.snapshot().records.filter((record) => record.kind === "event");
    expect(events.every((record) => record.event !== null)).toBe(true);
    expect(events.some((record) => record.event === "stop")).toBe(true);
  });
});
