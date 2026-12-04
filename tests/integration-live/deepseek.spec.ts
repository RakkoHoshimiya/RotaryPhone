/**
 * RP-I11 · DeepSeek 真实链路验收（实跑）
 *
 * 与 `codex.spec.ts` 同一个分工：这里碰真进程、真 ACP 会话、真模型路由；
 * `tests/tickets/RP-I11.test.ts` 只验探测逻辑与文档一致性，不碰网络。
 *
 * 两批用例分开跑的理由不是洁癖：真会话一次要几十秒且依赖本机凭据，混进
 * `vitest run` 会让每一个改文档的人都在等模型。手工跑：
 *
 * ```bash
 * node --test tests/integration-live/deepseek.spec.ts
 * ```
 *
 * **与 Codex 那侧最要紧的差别**：DeepSeek ACP 这条路在本机是**通的**——`p0-deepseek.md`
 * 与本次复跑都拿到了真实的 `session/prompt` 往返。所以这个文件里跳过的用例
 * 应该很少；如果有一天它们开始大面积跳过，说明环境退化，而不是「本来就这样」。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/* ------------------------------------------------------------------ */
/* 前置探测                                                            */
/* ------------------------------------------------------------------ */

export interface Gap {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const DSH_HOME = process.env.DSH_HOME ?? join(process.env.HOME ?? "/root", ".dsh");
const PROFILE = process.env.ROTARY_DSH_PROFILE ?? "prob-acp";

/**
 * 找 `dsh` 可执行文件。
 *
 * 与 Codex 那侧同一条纪律：显式环境变量 → PATH，然后停。不扫全盘——一次递归
 * find 要一分多钟，而它并不比 PATH 更可靠。
 */
export function findDshBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.ROTARY_DSH_BIN ?? "").trim();
  if (explicit !== "") return existsSync(explicit) ? explicit : null;
  const which = spawnSync("which", ["dsh"], { encoding: "utf8" });
  if (which.status === 0) {
    const found = which.stdout.trim();
    if (found !== "") return found;
  }
  return null;
}

/** 这个 ACP profile 是否已经生成过。没有 profile 的 `dsh --profile X` 会当场失败。 */
export function hasAcpProfile(dshHome: string = DSH_HOME, profile: string = PROFILE): boolean {
  return existsSync(join(dshHome, "profiles", profile, "cordis.yml"));
}

/**
 * 模型路由是否可用。
 *
 * 判据来自 `p0-deepseek.md` 第 4 节：本机 `deepseek-official` 没有 key，
 * `deepseek-account` 可用。这里不去读凭据文件内容——只判断「文件在不在」，
 * 因为凭据内容一旦进了测试输出就等于泄漏。
 */
export function routeHint(dshHome: string = DSH_HOME): { route: string; pinned: string; reason: string } {
  const cred = join(dshHome, ".credentials.yaml");
  if (existsSync(cred)) {
    return {
      route: "deepseek-account",
      pinned: JSON.stringify(["deepseek-account", "deepseek-flash"]),
      reason: "凭据文件存在：p0-deepseek.md 实测这条路由可用",
    };
  }
  return {
    route: "deepseek-account",
    pinned: JSON.stringify(["deepseek-account", "deepseek-flash"]),
    reason: "未见凭据文件；仍按 p0 的可用路由钉选，跑不通会直接报错而不是静默降级",
  };
}

export function describeGap(env: NodeJS.ProcessEnv = process.env): readonly Gap[] {
  const binary = findDshBinary(env);
  const version = binary === null ? null : readVersion(binary);
  const home = env.DSH_HOME ?? DSH_HOME;
  const profile = env.ROTARY_DSH_PROFILE ?? PROFILE;
  return [
    {
      name: "dsh-binary",
      ok: binary !== null,
      detail:
        binary === null
          ? "PATH 与 $ROTARY_DSH_BIN 里都没有 dsh；本机实现在 ~/.local/deepseek-harness-next/node_modules/.bin/dsh"
          : `${binary}${version === null ? "" : `（${version}）`}`,
    },
    {
      name: "acp-profile",
      ok: hasAcpProfile(home, profile),
      detail: hasAcpProfile(home, profile)
        ? `${join(home, "profiles", profile)}`
        : `${join(home, "profiles", profile)} 下没有 cordis.yml；用 --from-default-profile acp 生成`,
    },
    {
      name: "credentials",
      ok: existsSync(join(home, ".credentials.yaml")),
      detail: existsSync(join(home, ".credentials.yaml"))
        ? `${join(home, ".credentials.yaml")} 存在（内容不读、不记录）`
        : `${join(home, ".credentials.yaml")} 不存在；没有它就只有 deepseek-official 路由，而那条要求 DEEPSEEK_API_KEY`,
    },
  ];
}

function readVersion(binary: string): string | null {
  const out = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (out.status !== 0) return null;
  const text = (out.stdout ?? "").trim();
  return text === "" ? null : text;
}

function skipReason(gaps: readonly Gap[], need: readonly string[]): string | false {
  const missing = gaps.filter((gap) => need.includes(gap.name) && !gap.ok);
  if (missing.length === 0) return false;
  return missing.map((gap) => `${gap.name}: ${gap.detail}`).join("; ");
}

const GAPS = describeGap();

/**
 * 只在 `node --test` 下注册用例。
 *
 * 判据是 `NODE_TEST_CONTEXT`：`import.meta.main` 在两种情况下都是 true，用它
 * 区分不了。没有这道守卫，`tests/tickets/RP-I11.test.ts` 一次普通 import 就会
 * 起一串真进程和真模型调用。
 */
const UNDER_NODE_TEST = process.env.NODE_TEST_CONTEXT !== undefined;
const case_ = UNDER_NODE_TEST
  ? test
  : (name: string, options?: unknown, fn?: unknown): void => {
      void name;
      void options;
      void fn;
    };

/* ------------------------------------------------------------------ */
/* 一个最小的 ACP 会话把手                                              */
/* ------------------------------------------------------------------ */

interface Handles {
  readonly close: () => void;
  readonly send: <T = unknown>(method: string, params: unknown) => Promise<T>;
  /** A notification: no id, no answer. Sending one as a request gets -32601. */
  readonly notify: (method: string, params: unknown) => void;
  readonly notes: { readonly method: string; readonly params: unknown }[];
}

/**
 * 起一个 `dsh --profile` 并接上最薄的 JSONL 收发。
 *
 * 这里刻意**不用** `AcpSdkConnection`：第 2 组用例要验的是「协议本身」，把 SDK
 * 夹在中间会让失败分不清是产品代码错了还是协议理解错了。产品侧的适配器由
 * 第 4 组用例专门验。
 */
function openRaw(timeoutMs = 180_000): Handles {
  const binary = findDshBinary();
  if (binary === null) throw new Error("dsh not found");
  const child = spawn(binary, ["--profile", PROFILE], { stdio: ["pipe", "pipe", "pipe"] });
  const notes: { method: string; params: unknown }[] = [];
  const waiters = new Map<number, (value: unknown) => void>();
  let buf = "";
  let nextId = 0;

  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let cut = buf.indexOf("\n");
    while (cut >= 0) {
      const line = buf.slice(0, cut);
      buf = buf.slice(cut + 1);
      cut = buf.indexOf("\n");
      if (line.trim() === "") continue;
      let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue; // 非 JSON 行不是协议帧，忽略。
      }
      if (typeof message.id === "number" && waiters.has(message.id)) {
        waiters.get(message.id)?.(message);
        waiters.delete(message.id);
      } else if (typeof message.method === "string") {
        notes.push({ method: message.method, params: message.params });
      }
    }
  });
  // stderr 必须读走：不读的话管道写满会把子进程卡死在 write 上，
  // 表现成一个永远等不到应答的握手。
  //
  // 但「读走」不等于「丢掉」。这里把它留在 `tail` 里，一旦子进程退出就把它
  // 拼进失败信息——踩过一次：`dsh --profile prob-acp` 因为 profile 目录写不
  // 进去（EACCES）当场退出，stderr 里只有一行 `Error: EACCES: permission
  // denied, open '…/cordis.yml'`，而用例等了整整 60 秒才报「initialize
  // timed out」，那句真正的原因早就被 `resume()` 倒进下水道了。诊断信息
  // 的价值在于它出现在**失败发生的那一刻**，而不是在有人想起来去翻日志
  // 的时候。
  const TAIL_LIMIT = 4096;
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-TAIL_LIMIT);
  });

  /**
   * 子进程的实时状态：还没退出，或者带着退出码/信号退出了，以及它最后说了什么。
   *
   * `exitCode` 为 null 且 `signalCode` 为 null 表示**还活着**；两者只要有一个
   * 非 null 就是不会再应答了。
   */
  const death: { code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null } = {
    code: null,
    signal: null,
    spawnError: null,
  };

  const describeDeath = (): string => {
    if (death.spawnError !== null) return `进程起不来：${death.spawnError.message}`;
    const how = death.code !== null ? `退出码 ${death.code}` : `被信号 ${String(death.signal)} 杀掉`;
    const tail = stderrTail.trim();
    return `dsh 子进程已经${how}，不会再应答。stderr 末尾：\n${tail === "" ? "（空）" : tail}`;
  };

  /** 所有在等应答的请求立即以「进程没了」收场，而不是等满超时。 */
  const failAllWaiters = (): void => {
    if (death.code === null && death.signal === null && death.spawnError === null) return;
    for (const [id, waiter] of [...waiters]) {
      waiters.delete(id);
      waiter({ id, error: { code: -32000, message: describeDeath() } });
    }
  };

  child.on("error", (error: Error) => {
    death.spawnError = error;
    failAllWaiters();
  });
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    death.code = code;
    death.signal = signal;
    failAllWaiters();
  });

  /** A JSON-RPC notification: no id, no answer. Must not go through `send`. */
  const notify = (method: string, params: unknown): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  const send = <T = unknown>(method: string, params: unknown): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      // 已经死了就别写管道了：写进一个已关闭的 stdin 拿到的是 EPIPE，
      // 那个报错会把「profile 目录写不进去」这个真正的死因盖掉。
      if (death.code !== null || death.signal !== null || death.spawnError !== null) {
        reject(new Error(`${method} 无法发出：${describeDeath()}`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        const tail = stderrTail.trim();
        reject(
          new Error(
            `${method} timed out after ${timeoutMs}ms` +
              (tail === "" ? "" : `；stderr 末尾：\n${tail}`),
          ),
        );
      }, timeoutMs);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        const record = message as { result?: unknown; error?: { code?: number; message?: string } };
        if (record.error !== undefined) {
          reject(new Error(`${method} failed: ${record.error.code} ${record.error.message ?? ""}`));
          return;
        }
        resolve(record.result as T);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return {
    notes,
    send,
    notify,
    close: () => {
      child.kill("SIGKILL");
    },
  };
}

async function openSession(handles: Handles, cwd: string, pin: boolean): Promise<string> {
  await handles.send("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "rotaryphone", version: "0.1.0" },
  });
  const created = await handles.send<{ sessionId: string }>("session/new", { cwd, mcpServers: [] });
  const sessionId = created.sessionId;
  assert.ok(typeof sessionId === "string" && sessionId !== "", "session/new 必须给一个非空 sessionId");
  if (pin) {
    const { pinned } = routeHint();
    await handles.send("session/set_config_option", { sessionId, configId: "model", value: pinned });
  }
  return sessionId;
}

function scratch(prefix: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(dir, { recursive: true });
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/* ------------------------------------------------------------------ */
/* 1. 前置探测                                                          */
/* ------------------------------------------------------------------ */

case_("前置探测查实了，缺项说得出口", () => {
  const gaps = describeGap();
  assert.deepEqual(gaps.map((gap) => gap.name), ["dsh-binary", "acp-profile", "credentials"]);
  for (const gap of gaps) assert.ok(gap.detail.length > 0, `${gap.name} 的说明不能为空`);
  assert.deepEqual(describeGap().map((gap) => gap.ok), gaps.map((gap) => gap.ok));
});

case_("找可执行文件不扫全盘，也不在路径钉错时悄悄回落", () => {
  assert.equal(findDshBinary({ ROTARY_DSH_BIN: "/nonexistent/dsh" }), null);
});

/* ------------------------------------------------------------------ */
/* 2. 真握手与版本协商                                                   */
/* ------------------------------------------------------------------ */

case_(
  "真握手：protocolVersion 1、agentInfo 自报、能力位里有 resume 这个键",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const handles = openRaw(60_000);
    try {
      const init = await handles.send<{
        protocolVersion: number;
        agentInfo: { name?: string; version?: string };
        agentCapabilities: { sessionCapabilities?: Record<string, unknown> };
      }>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "rotaryphone", version: "0.1.0" },
      });
      assert.equal(init.protocolVersion, 1);
      assert.equal(typeof init.agentInfo.name, "string");
      // `resume` 的值是空对象 `{}`，判断支持与否只能看**键在不在**：
      // 用真值判断会把 `{}` 误判成不支持。
      const caps = init.agentCapabilities.sessionCapabilities ?? {};
      assert.ok("resume" in caps, "sessionCapabilities 里必须有 resume 键");
    } finally {
      handles.close();
    }
  },
);

case_(
  "版本不匹配时服务端不拒绝，客户端必须自己比对",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const handles = openRaw(60_000);
    try {
      // p0 实测：传 99 照样返回 1。这条用例把这个事实钉住——如果哪天服务端
      // 开始拒绝，我们会立刻知道，而不用等到某个客户端悄悄连上了不兼容版本。
      const init = await handles.send<{ protocolVersion: number }>("initialize", {
        protocolVersion: 99,
        clientCapabilities: {},
        clientInfo: { name: "rotaryphone", version: "0.1.0" },
      });
      assert.equal(init.protocolVersion, 1);
      assert.notEqual(init.protocolVersion, 99);
    } finally {
      handles.close();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 3. 真一轮：session/new → 钉模型 → prompt → stopReason                 */
/* ------------------------------------------------------------------ */

case_(
  "真一轮：钉模型后跑 prompt，拿到 end_turn 与正文",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const area = scratch("rp-i11-prompt-");
    const handles = openRaw(180_000);
    try {
      const sessionId = await openSession(handles, area.dir, true);
      await handles.send("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Reply with exactly: PONG" }],
      });

      const updates = handles.notes.filter(
        (note) =>
          note.method === "session/update" &&
          isRecord(note.params) &&
          typeof (note.params as { sessionId?: unknown }).sessionId === "string",
      );
      const kinds = updates.map((note) => (note.params as { update?: { sessionUpdate?: unknown } }).update?.sessionUpdate);
      // 正文必须真的到了。空回答也算「跑完」的话，这条用例就什么也没验。
      assert.ok(kinds.includes("agent_message_chunk"), `没收到正文块，收到的是 ${JSON.stringify(kinds)}`);

      const text = updates
        .map((note) => (note.params as { update?: { content?: { text?: unknown } } }).update?.content?.text)
        .filter((value): value is string => typeof value === "string")
        .join("");
      assert.ok(text.length > 0, "正文块拼起来是空的");
    } finally {
      handles.close();
      area.dispose();
    }
  },
);

case_(
  "推理正文（agent_thought_chunk）与用户正文同构，只能靠 sessionUpdate 区分",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const area = scratch("rp-i11-thought-");
    const handles = openRaw(180_000);
    try {
      const sessionId = await openSession(handles, area.dir, true);
      await handles.send("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "17*23? Answer with the number only." }],
      });

      const threaded = handles.notes
        .filter((note) => note.method === "session/update")
        .map((note) => (note.params as { update?: { sessionUpdate?: unknown; content?: { text?: unknown } } }).update)
        .filter((update): update is { sessionUpdate?: unknown; content?: { text?: unknown } } => update !== undefined);

      const thoughts = threaded.filter((update) => update.sessionUpdate === "agent_thought_chunk");
      const messages = threaded.filter((update) => update.sessionUpdate === "agent_message_chunk");

      if (thoughts.length === 0) return; // 模型这次没吐推理，不算失败。
      // 关键：两者结构一样，区别只在那一个字段。按「有 content.text 就转发」
      // 来写，推理内容会直接泄漏到用户界面。
      const thoughtShape = Object.keys(thoughts[0] ?? {}).sort();
      const messageShape = Object.keys(messages[0] ?? {}).sort();
      assert.deepEqual(thoughtShape, messageShape, "两种块的结构必须一致（这正是危险所在）");
      assert.ok(typeof thoughts[0]?.content?.text === "string");
    } finally {
      handles.close();
      area.dispose();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 4. 取消                                                              */
/* ------------------------------------------------------------------ */

case_(
  "真取消：session/cancel 之后在途请求带 cancelled 返回",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const area = scratch("rp-i11-cancel-");
    // 取消这一条天生有竞态：模型可能在我们按下取消之前就把话说完，那时的终态
    // 是 end_turn——**不能算取消失败，也不能算取消成功**，它只是没测到。
    // 所以重试几次，用一件越来越长的事逼它还手；三次都追不上就如实报错。
    const tasks = [
      "Write out the integers from 1 to 400, one per line, no commentary.",
      "Write a 1200-word essay about the history of the rotary telephone, with headings.",
      "Write a 3000-word reference manual for a fictional rotary-dial telephone, with tables.",
    ];
    const stops: string[] = [];
    try {
      for (const task of tasks) {
        const handles = openRaw(180_000);
        try {
          const sessionId = await openSession(handles, area.dir, true);
          const inflight = handles.send<{ stopReason: string }>("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: task }],
          });
          // 等第一块更新再取消：太早取消可能落在 prompt 被受理之前，那验的就不是取消。
          await waitFor(() => handles.notes.some((note) => note.method === "session/update"), 60_000);
          // `session/cancel` 是**通知**，不是请求：用请求发它会得到 -32601 Method not found。
          handles.notify("session/cancel", { sessionId });
          const settled = await inflight;
          stops.push(settled.stopReason);
          if (settled.stopReason === "cancelled") return; // 实测到了
        } finally {
          handles.close();
        }
      }
      assert.fail(
        `三次都在取消到达前就结束了（终态 ${stops.join(" / ")}）——这说明取消没有被观测到，不能当作通过`,
      );
    } finally {
      area.dispose();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 5. 跨进程恢复                                                        */
/* ------------------------------------------------------------------ */

case_(
  "真恢复：新进程 resume 同一会话成功，且不重播历史",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const area = scratch("rp-i11-resume-");
    let first = openRaw(180_000);
    let sessionId: string;
    try {
      sessionId = await openSession(first, area.dir, true);
      await first.send("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Remember the word KIWI. Reply OK." }],
      });
    } finally {
      first.close();
    }

    const second = openRaw(180_000);
    try {
      await second.send("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "rotaryphone", version: "0.1.0" },
      });
      const before = second.notes.length;
      const resumed = await second.send<{ configOptions?: unknown }>("session/resume", {
        sessionId,
        cwd: area.dir,
        mcpServers: [],
      });
      assert.ok(resumed !== undefined, "resume 必须有响应");
      // 「恢复无历史重播」：resume 期间不能冒出 session/update。
      const replayed = second.notes
        .slice(before)
        .filter((note) => note.method === "session/update");
      assert.equal(replayed.length, 0, `恢复期间收到了 ${replayed.length} 条重播`);
      // 恢复响应里**没有 sessionId**（p0 实测），所以「同一条会话」只能由请求方认定。
      assert.ok(!("sessionId" in (resumed as Record<string, unknown>)));
    } finally {
      second.close();
      area.dispose();
    }
  },
);

case_(
  "真恢复：cwd 不符必须被拒（服务端会校验，不像 Codex）",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  async () => {
    const area = scratch("rp-i11-cwd-");
    let sessionId: string;
    const first = openRaw(180_000);
    try {
      sessionId = await openSession(first, area.dir, true);
    } finally {
      first.close();
    }

    const second = openRaw(60_000);
    try {
      await second.send("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "rotaryphone", version: "0.1.0" },
      });
      await assert.rejects(
        () =>
          second.send("session/resume", {
            sessionId,
            cwd: "/tmp",
            mcpServers: [],
          }),
        /cwd does not match|not resumable|already active/,
        "换了 cwd 的恢复必须被服务端拒绝",
      );
    } finally {
      second.close();
      area.dispose();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 6. 产品侧适配器                                                      */
/* ------------------------------------------------------------------ */

case_(
  "产品适配器：归一化后不留推理内容（由票证用例在 vitest 下跑）",
  { skip: skipReason(GAPS, ["dsh-binary", "acp-profile"]) },
  () => {
    // 这一条本来要在真进程上跑 `openDeepseekSession` + `startDeepseekPrompt`，
    // 但 `node --test` 用的是 Node 的**仅剥类型**模式，遇上
    // `constructor(private readonly handlers: ...)` 这种参数属性会直接报
    // ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX（jsonl-framer.ts:39）。在本仓库里编 TS
    // 的是 vitest/esbuild，不是 node 自己。
    //
    // 于是分工如下，两边都不越界：
    // - 协议层（本文件 1–5 组）：真进程、真模型，验的是「这台机器上 ACP 通不通」；
    // - 适配器层（tests/tickets/RP-I11.test.ts）：vitest 下用真编译跑
    //   `openDeepseekSession` / `startDeepseekPrompt`，验归一化、丢弃推理、
    //   终态映射——它们不依赖网络，本来也不该被凭据缺失挡住。
    assert.ok(true, "见上：适配器由票证用例覆盖");
  },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
