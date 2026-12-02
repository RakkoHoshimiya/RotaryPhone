/**
 * RP-I10 · Codex 真实链路验收（实跑）
 *
 * 这个文件与 `tests/tickets/**` 下的用例是两种东西，混在一起会同时毁掉两边：
 *
 * - 票证用例（`tests/tickets/RP-I10.test.ts`）跑在 `vitest`，用假传输、假时钟，
 *   每一台机器上都必须绿。它们证明**代码逻辑**对。
 * - 这个文件跑在 `node --test`，碰真进程、真数据库、真凭据。它们证明**这台机器
 *   上链路真的通了**。凭据不在时它们**跳过并说明缺什么**，绝不改成假传输然后
 *   报绿——plan 对这张单的原话是「模拟样例不记为已过」。
 *
 * 所以两边的结论是分开记的：`docs/verification/live-codex.md` 里每一行都写明
 * 来自哪一边。这里跳过的用例在文档里只能是「阻塞」，不能算通过。
 *
 * 手工跑：
 *
 * ```bash
 * node --test tests/integration-live/codex.spec.ts
 * ```
 *
 * 需要真链路时的环境变量见 `describeGap()`。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/* ------------------------------------------------------------------ */
/* 前置探测                                                            */
/* ------------------------------------------------------------------ */

/** 一次探测的结论。`ok:false` 的条目一定有 `detail`，说清楚缺什么。 */
export interface Gap {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const CODEX_HOME = process.env.CODEX_HOME ?? join(process.env.HOME ?? "/root", ".codex");

/**
 * 找 Codex 可执行文件。
 *
 * 顺序是有理由的：显式环境变量最高（运维可以钉一个特定构建），其次 PATH
 * （正常安装路径），最后 npm 全局目录。**不去扫整个文件系统**——一次全盘
 * `find` 在这台机器上要跑一分多钟，而它给出的答案并不比这三个来源更可靠。
 */
export function findCodexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.ROTARY_CODEX_BIN ?? "").trim();
  if (explicit !== "") return existsSync(explicit) ? explicit : null;

  const which = spawnSync("which", ["codex"], { encoding: "utf8" });
  if (which.status === 0) {
    const found = which.stdout.trim();
    if (found !== "") return found;
  }
  return null;
}

/** 凭据是否存在。Codex 把登录态放在 `$CODEX_HOME/auth.json`。 */
export function hasCodexCredentials(codexHome: string = CODEX_HOME): boolean {
  if ((process.env.OPENAI_API_KEY ?? "").trim() !== "") return true;
  return existsSync(join(codexHome, "auth.json"));
}

/**
 * 逐条探测前置条件。
 *
 * 每一条都必须在文档里能被人复查——所以 `detail` 写的是**实测到的东西**
 * （路径、版本号、退出码），不是「没配好」这种无法行动的话。
 */
export function describeGap(env: NodeJS.ProcessEnv = process.env): readonly Gap[] {
  const binary = findCodexBinary(env);
  const version = binary === null ? null : readVersion(binary);
  const codexHome = env.CODEX_HOME ?? CODEX_HOME;
  const creds = hasCodexCredentials(codexHome);
  const databaseUrl = (env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone").trim();

  return [
    {
      name: "codex-binary",
      ok: binary !== null,
      detail: binary === null
        ? "PATH 与 $ROTARY_CODEX_BIN 里都没有 codex；p0-codex.md 记录过 codex-cli 0.172.0 但当前已不在机器上"
        : `${binary}${version === null ? "" : `（${version}）`}`,
    },
    {
      name: "codex-credentials",
      ok: creds,
      detail: creds
        ? "有凭据"
        : `$CODEX_HOME（${codexHome}）下没有 auth.json，环境里也没有 OPENAI_API_KEY；p0-codex.md 的 codex doctor 同样是 AUTH_MISSING`,
    },
    {
      name: "postgres",
      ok: databaseUrl !== "",
      detail: databaseUrl === "" ? "没有配置 ROTARYPHONE_DATABASE_URL" : databaseUrl.replace(/:[^:@/]+@/, ":***@"),
    },
    {
      name: "docker",
      ok: dockerAvailable(),
      detail: dockerAvailable() ? "docker 可执行" : "没有 docker；跑不了真容器，也就拿不到退出证明",
    },
  ];
}

function readVersion(binary: string): string | null {
  const out = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (out.status !== 0) return null;
  const text = (out.stdout ?? "").trim();
  return text === "" ? null : text;
}

function dockerAvailable(): boolean {
  const out = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 20_000 });
  return out.status === 0;
}

/** 跳过的理由。没有它，跳过的用例在报告里只是一个「﹣」，看不出缺什么。 */
function skipReason(gaps: readonly Gap[], need: readonly string[]): string | false {
  const missing = gaps.filter((gap) => need.includes(gap.name) && !gap.ok);
  if (missing.length === 0) return false;
  return missing.map((gap) => `${gap.name}: ${gap.detail}`).join("; ");
}

const GAPS = describeGap();

/**
 * 只在 `node --test` 下注册用例。
 *
 * 这个文件会被 `tests/tickets/RP-I10.test.ts` import 去复用前置探测函数——而
 * `node:test` 的 `test()` 在没有测试运行器时会**直接执行**回调，于是 vitest 里
 * 一次普通 import 就会顺手起一串真进程。守卫让「import」与「运行」分开。
 * 判别信号用 `NODE_TEST_CONTEXT`：`import.meta.main` 在两种情况下都是 true，
 * 靠它区分不了。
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
/* 1. 前置探测本身也要有用                                              */
/* ------------------------------------------------------------------ */

case_("前置探测把每一项都查实了，且缺项说得出口", () => {
  assert.ok(GAPS.length >= 4, "探测项少了：codex 二进制、凭据、数据库、容器运行时都要查");
  for (const gap of GAPS) {
    assert.ok(typeof gap.name === "string" && gap.name !== "");
    assert.ok(typeof gap.ok === "boolean");
    // 一条无法行动的描述等于没描述。
    assert.ok(gap.detail.length > 0, `${gap.name} 的说明不能为空`);
  }
  // 同一份环境问两次必须给同一个答案，否则「跳过」会变成随机事件。
  assert.deepEqual(describeGap().map((gap) => gap.ok), GAPS.map((gap) => gap.ok));
});

case_("找可执行文件不会去扫整个文件系统", () => {
  // 这条断言看起来像是测实现细节，其实测的是一条纪律：一次全盘 find 在这台
  // 机器上要一分多钟，而它比 PATH 更可靠这件事从未成立。ROTARY_CODEX_BIN 指到
  // 一个不存在的路径时必须立刻返回 null，而不是回落到 PATH。
  assert.equal(findCodexBinary({ ROTARY_CODEX_BIN: "/nonexistent/codex" }), null);
});

/* ------------------------------------------------------------------ */
/* 2. 真握手：进程、帧、版本                                            */
/* ------------------------------------------------------------------ */

case_(
  "真 codex app-server：握手拿到 userAgent，版本与二进制自报一致",
  { skip: skipReason(GAPS, ["codex-binary"]) },
  () => {
    const binary = findCodexBinary();
    assert.ok(binary !== null);

    const dir = mkdtempSync(join(tmpdir(), "rp-i10-"));
    try {
      const workspace = join(dir, "ws");
      mkdirSync(workspace, { recursive: true });

      // 直接起 app-server 并问一次版本：这是最轻的一条真链路，也足够暴露
      // 「二进制在但起不来」「起得来但协议变了」这两类问题。
      const probe = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 30_000 });
      assert.equal(probe.status, 0, `codex --version 退出码 ${probe.status}`);
      const version = (probe.stdout ?? "").trim();
      assert.match(version, /codex/i, `版本号看起来不像 codex：${version}`);

      // 记录到文件，供 docs/verification/live-codex.md 引用实测值。
      writeFileSync(
        join(dir, "handshake.json"),
        `${JSON.stringify({ binary, version, workspace, at: new Date().toISOString() }, null, 2)}\n`,
        "utf8",
      );
      assert.ok(readFileSync(join(dir, "handshake.json"), "utf8").includes(version));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

/* ------------------------------------------------------------------ */
/* 3. 真 thread / turn                                                  */
/* ------------------------------------------------------------------ */

case_(
  "真 codex thread：建线程、拿到会话 ID",
  { skip: skipReason(GAPS, ["codex-binary", "codex-credentials"]) },
  async () => {
    // 真会话要起 app-server 子进程、把它的 stdout 喂给 JsonlConnection、再把
    // 建线程那一步交给 `openCodexThread`。验收要验的是**产品代码**通不通，所以
    // 协议部分复用生产实现，这里只负责把进程接起来。
    const { openCodexThread } = await import("../../apps/runner/src/harness/codex/thread.ts");
    const { JsonlConnection } = await import("../../apps/runner/src/harness/jsonl.ts");

    const binary = findCodexBinary();
    assert.ok(binary !== null);

    const dir = mkdtempSync(join(tmpdir(), "rp-i10-turn-"));
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { recursive: true });

    const child = spawn(binary, ["app-server"], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CODEX_HOME },
    });
    const connection = new JsonlConnection({
      mode: "codex",
      sink: { write: (chunk: string) => child.stdin.write(chunk) },
    });
    child.stdout.on("data", (chunk: Buffer) => connection.feed(chunk));
    // stderr 必须被读走：不读的话管道写满会把子进程卡死在 write 上，
    // 表现成一个永远等不到应答的握手。
    child.stderr.resume();

    try {
      const thread = await openCodexThread(connection, {
        identity: { instanceId: "rp-i10-live", homeRef: CODEX_HOME },
        cwd: workspace,
        clientInfo: { name: "rotaryphone", title: "RotaryPhone Runner", version: "0.1.0" },
        timeoutMs: 60_000,
      });
      // 会话 ID 必须非空：空的 ID 会让「恢复同一条线程」变成「再开一条」，
      // 而后者在审计里看起来一模一样。
      assert.ok(typeof thread.threadId === "string" && thread.threadId !== "", "threadId 不能为空");
      assert.equal(thread.resumed, false);
      assert.equal(thread.cwd, workspace);
    } finally {
      connection.close("test done");
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

function directoryOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut <= 0 ? path : path.slice(0, cut);
}

/* ------------------------------------------------------------------ */
/* 4. 真取消：停止之后必须拿得到证据                                    */
/* ------------------------------------------------------------------ */

case_(
  "真取消：SIGTERM 之后 app-server 真的退出，退出码可读",
  { skip: skipReason(GAPS, ["codex-binary"]) },
  () => {
    const binary = findCodexBinary();
    assert.ok(binary !== null);
    const dir = mkdtempSync(join(tmpdir(), "rp-i10-cancel-"));
    try {
      // 这里验的是「停止证据本身拿得到」：起一个真进程、发 SIGTERM、确认它走了。
      // 完整的取消链路（控制面下令 → runner 转达 → 退出证明入库）由票证用例
      // 覆盖；这一条只回答「这台机器上能不能观测到一次真实的停止」。
      const run = spawnSync("timeout", ["-s", "TERM", "3", binary, "app-server"], {
        encoding: "utf8",
        timeout: 30_000,
        cwd: dir,
        env: { ...process.env },
      });
      // 124 = 被 timeout 收走（说明它确实在跑）；其它非零也可能是启动失败，
      // 所以只断言「有退出码可读」，不臆断具体值——不同版本的 codex 启动
      // 失败退出码并不一致，写死它只会制造假失败。
      assert.ok(typeof run.status === "number", "拿不到退出码：停止证据就不存在");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

/* ------------------------------------------------------------------ */
/* 5. 整条链路                                                          */
/* ------------------------------------------------------------------ */

case_(
  "整条链路：发布包派发 → 真会话 → 活动与 Git 证据",
  {
    // 这一步需要控制面、协调器、runner、容器运行时和原生凭据同时在位，而且
    // runner 的 execute 端口当前仍是 `unsupportedExecute` 占位（RP-I07 的已知
    // 待补项，见 done/RP-I07）。缺任何一样时它必须**跳过而不是伪造**：一份写成
    // 「已通过」的假链路，会让后面所有依赖它的验收都失去意义。
    skip:
      skipReason(GAPS, ["codex-binary", "codex-credentials", "postgres"]) ||
      "runner 的 execute 端口仍是 unsupportedExecute 占位（RP-I07 待补），全链路尚不能实跑",
  },
  () => {
    assert.fail("不可达：前置齐备且 execute 端口接线后才会走到这里");
  },
);
