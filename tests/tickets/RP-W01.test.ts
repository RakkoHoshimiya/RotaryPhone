import { describe, expect, it } from "vitest";
import {
  WORK_ORDER_EVENTS,
  WORK_ORDER_STATES,
  allowedEvents,
  assertTransition,
  IllegalTransitionError,
  isTerminal,
  nextState,
  type ActorKind,
  type ExecutionMode,
  type WorkOrderEvent,
  type WorkOrderState,
} from "@rotaryphone/domain";

const human: ActorKind = "human";
const agent: ActorKind = "agent";
const system: ActorKind = "system";

/** Default happy-path actor set for a state-machine probe. */
function call(
  from: WorkOrderState,
  event: WorkOrderEvent,
  opts: { mode?: ExecutionMode; actorKind?: ActorKind; reason?: string } = {},
) {
  return assertTransition({
    from,
    event,
    mode: opts.mode ?? "agent",
    actorKind: opts.actorKind ?? agent,
    reason: opts.reason ?? null,
  });
}

describe("RP-W01 工单状态转移表", () => {
  describe("转移表逐行对齐业务表", () => {
    // Each row is [from, event, to]: the literal table from the plan document.
    const allowed = [
      ["draft", "publish", "ready"],
      ["draft", "discard", "canceled"],
      ["ready", "enqueue", "queued"],
      ["ready", "start", "running"],
      ["ready", "block", "blocked"],
      ["ready", "cancel", "canceled"],
      ["queued", "start", "running"],
      ["queued", "claim_stop", "canceling"],
      ["queued", "block", "blocked"],
      ["queued", "cancel", "canceled"],
      ["running", "request_input", "waiting_input"],
      ["running", "submit", "review"],
      ["running", "fail", "failed"],
      ["running", "block", "blocked"],
      ["running", "stop", "canceling"],
      ["waiting_input", "answer", "running"],
      ["waiting_input", "fail", "failed"],
      ["waiting_input", "block", "blocked"],
      ["waiting_input", "stop", "canceling"],
      ["canceling", "confirm_exit", "canceled"],
      ["canceling", "mark_unknown", "blocked"],
      ["review", "approve", "done"],
      ["review", "reject", "blocked"],
      ["review", "rework", "ready"],
      ["review", "block", "blocked"],
      ["review", "cancel", "canceled"],
      ["blocked", "resume", "ready"],
      ["blocked", "cancel", "canceled"],
      ["failed", "resume", "ready"],
      ["failed", "cancel", "canceled"],
    ] as const;

    it.each(allowed)("%s --%s--> %s", (from, event, to) => {
      const actorKind: ActorKind = from === "queued" && event === "start" ? system : human;
      // `ready --start--> running` is the manual path: the business table says a
      // human may start an authorized order straight from `ready`, while an agent
      // order has to queue first. Probing that row with the default `agent` mode
      // asserted an edge the table does not have.
      const mode: ExecutionMode = from === "ready" && event === "start" ? "manual" : "agent";
      const reason = event === "reject" ? "验收证据不足" : undefined;
      expect(call(from, event, { actorKind, mode, reason }).next).toBe(to);
    });

    it("业务表里没有任何状态-事件组合被遗漏或多余", () => {
      // Structure is asserted via allowedEvents (the table itself), because a
      // legal row may still be blocked by an actor rule and those are asserted
      // separately under "actor 与 mode 约束".
      const declared = new Set(allowed.map(([from, event]) => `${from}::${event}`));
      const actual = new Set<string>();
      for (const from of WORK_ORDER_STATES) {
        for (const event of allowedEvents(from)) actual.add(`${from}::${event}`);
      }
      expect([...actual].sort()).toEqual([...declared].sort());
    });
  });

  describe("单独验收项", () => {
    it("终态不可重开", () => {
      for (const terminal of ["done", "canceled"] as const) {
        expect(isTerminal(terminal)).toBe(true);
        for (const event of WORK_ORDER_EVENTS) {
          expect(() => nextState({ from: terminal, event, mode: "agent", actorKind: "human" })).not.toThrow();
          expect(nextState({ from: terminal, event, mode: "agent", actorKind: "human" })).toBeNull();
          expect(() =>
            call(terminal, event, { actorKind: human, reason: "重开" }),
          ).toThrow(/terminal state cannot be reopened/);
        }
        expect(allowedEvents(terminal)).toEqual([]);
      }
    });

    it("审核退回需理由", () => {
      expect(() => call("review", "reject", { actorKind: human })).toThrow(IllegalTransitionError);
      expect(() => call("review", "reject", { actorKind: human, reason: "   " })).toThrow(
        /a reason is required/,
      );
      const ok = call("review", "reject", { actorKind: human, reason: "验收证据不足" });
      expect(ok.next).toBe("blocked");
      expect(ok.requiresReason).toBe(true);
    });

    it("队列与执行状态不可跳过", () => {
      // draft 不能直接进入 running/queued/review/done。
      expect(nextState({ from: "draft", event: "start", mode: "agent", actorKind: human })).toBeNull();
      expect(nextState({ from: "draft", event: "enqueue", mode: "agent", actorKind: human })).toBeNull();
      expect(nextState({ from: "draft", event: "submit", mode: "agent", actorKind: human })).toBeNull();
      expect(nextState({ from: "draft", event: "approve", mode: "agent", actorKind: human })).toBeNull();
      // 人工工单不经过 queued：mode=manual 时 enqueue 被拒。
      expect(
        nextState({ from: "ready", event: "enqueue", mode: "manual", actorKind: human }),
      ).toBeNull();
      // Agent 工单不能从 ready 直接 start，必须先 enqueue 拿到原生确认。
      expect(nextState({ from: "ready", event: "start", mode: "agent", actorKind: agent })).toBeNull();
      expect(nextState({ from: "ready", event: "start", mode: "agent", actorKind: human })).toBeNull();
      expect(nextState({ from: "ready", event: "start", mode: "agent", actorKind: system })).toBeNull();
      expect(() => call("ready", "start", { mode: "agent", actorKind: agent })).toThrow(
        /must enqueue before starting/,
      );
      expect(call("ready", "start", { actorKind: human, mode: "manual" }).next).toBe("running");
      // queued 只有在原生确认（system）后才能 start。
      expect(nextState({ from: "queued", event: "start", mode: "agent", actorKind: agent })).toBeNull();
      expect(call("queued", "start", { actorKind: system }).next).toBe("running");
    });

    it("人工作业允许从 ready 开始", () => {
      const result = call("ready", "start", { mode: "manual", actorKind: human });
      expect(result.next).toBe("running");
    });

    it("refuses prototype-chain lookups instead of inventing an edge", () => {
      // `TABLE["toString"]` 命中的是 Object.prototype 上的函数，过去被当成
      // 「这条边存在」，于是返回 { next: undefined }。
      for (const from of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
        expect(() =>
          assertTransition({
            from: from as WorkOrderState,
            event: "start",
            mode: "agent",
            actorKind: human,
          }),
        ).toThrow(IllegalTransitionError);
      }
      for (const event of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
        expect(() =>
          assertTransition({
            from: "ready",
            event: event as WorkOrderEvent,
            mode: "manual",
            actorKind: human,
          }),
        ).toThrow(IllegalTransitionError);
      }
    });
  });

  describe("actor 与 mode 约束", () => {
    it("manual 工单不能由 agent 驱动", () => {
      expect(() =>
        call("ready", "start", { mode: "manual", actorKind: agent }),
      ).toThrow(/manual work order cannot be driven by an agent/);
    });

    it("system 事件不能代替人工审核通过", () => {
      expect(() => call("review", "approve", { actorKind: system })).toThrow(
        /approval requires a human or agent decision/,
      );
      expect(call("review", "approve", { actorKind: human }).next).toBe("done");
    });

    it("非法的 from/event 组合报出明确原因", () => {
      try {
        call("draft", "approve", { actorKind: human });
        expect.unreachable("draft->approve 必须被拒");
      } catch (error) {
        expect(error).toBeInstanceOf(IllegalTransitionError);
        const e = error as IllegalTransitionError;
        expect(e.from).toBe("draft");
        expect(e.event).toBe("approve");
        expect(e.reason).toContain("event is not allowed from draft");
      }
    });
  });

  describe("辅助查询", () => {
    it("allowedEvents 只返回表内事件", () => {
      expect(allowedEvents("canceling").sort()).toEqual(["confirm_exit", "mark_unknown"]);
      expect(allowedEvents("draft").sort()).toEqual(["discard", "publish"]);
    });

    it("nextState 对非法转移返回 null 而不抛错", () => {
      expect(nextState({ from: "running", event: "publish", mode: "agent", actorKind: human })).toBeNull();
      expect(nextState({ from: "running", event: "submit", mode: "agent", actorKind: human })).toBe("review");
    });
  });
});
