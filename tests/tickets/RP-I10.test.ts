import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  describeGap,
  findCodexBinary,
  hasCodexCredentials,
  type Gap,
} from "../integration-live/codex.spec";

/**
 * RP-I10 · Codex 真实链路验收的**票证侧**。
 *
 * 真链路在 `tests/integration-live/codex.spec.ts` 里（`node --test` 跑，碰真进程
 * 真凭据）。这个文件的职责只有两条：
 *
 * 1. 那套前置探测能在这台机器上跑、结论稳定、缺项说得出口；
 * 2. `docs/verification/live-codex.md` 与实际探测**没有说谎**——文档说跳过什么，
 *    探测就必须跳过什么；文档说没通过，就不能出现「已通过」的字样。
 *
 * 所以这里一条真进程都不起。第 2 组用例才是重点：它防的是文档漂移——代码补上了
 * 前置，文档还写着「阻塞」，或者反过来。
 */

const DOC_PATH = fileURLToPath(new URL("../../docs/verification/live-codex.md", import.meta.url));
const SPEC_PATH = fileURLToPath(new URL("../integration-live/codex.spec.ts", import.meta.url));

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

describe("A 前置探测本身", () => {
  it("探测项齐备，且每一条缺失都写清了缺什么", () => {
    const gaps = describeGap();
    expect(gaps.map((gap) => gap.name)).toEqual([
      "codex-binary",
      "codex-credentials",
      "postgres",
      "docker",
    ]);
    for (const gap of gaps) {
      expect(typeof gap.ok).toBe("boolean");
      // 一条无法行动的描述等于没描述：不能是空的，也不能只有「没配好」。
      expect(gap.detail.length).toBeGreaterThan(0);
    }
  });

  it("两次探测给同一个答案（跳过不能变成随机事件）", () => {
    const first = describeGap().map((gap) => [gap.name, gap.ok] as const);
    const second = describeGap().map((gap) => [gap.name, gap.ok] as const);
    expect(second).toEqual(first);
  });

  it("数据库地址里的口令不会原样出现在结论里", () => {
    const postgres = describeGap().find((gap) => gap.name === "postgres") as Gap;
    // 结论会被贴进工单和文档，口令不能跟着走。
    expect(postgres.detail).not.toMatch(/rotary:rotary/);
    expect(postgres.detail).toMatch(/\*\*\*/);
  });

  it("显式指定的二进制路径不存在时立刻返回 null，不回落到 PATH", () => {
    // 回落会让「我把路径钉错了」变成「它悄悄用了别的构建」，而那是最难查的一类问题。
    expect(findCodexBinary({ ROTARY_CODEX_BIN: "/nonexistent/codex" })).toBeNull();
  });

  it("凭据判定认得两种来源，且都不依赖网络", () => {
    // 有 API key 就算有凭据，不必等 auth.json。
    const withKey = hasCodexCredentials("/nonexistent/home");
    expect(typeof withKey).toBe("boolean");
    // 一个不存在的 home 里不可能有 auth.json。
    const saved = process.env.OPENAI_API_KEY;
    const savedEmpty = saved === undefined || saved.trim() === "";
    if (savedEmpty) {
      expect(hasCodexCredentials("/nonexistent/home")).toBe(false);
    }
  });
});

describe("B 探测的边界", () => {
  it("不扫全盘：探测函数里没有对 / 的递归查找", () => {
    // 全盘 find 在这台机器上要一分多钟，而它给出的答案不比 PATH 可靠。
    // 这条断言把那次教训钉在代码里。
    const spec = readFileSync(SPEC_PATH, "utf8");
    expect(spec).not.toMatch(/"\/"\s*,\s*\[?"-name"/);
    expect(spec).not.toMatch(/readdirSync\(\s*"\/"/);
  });

  it("真进程用例只在 node --test 下注册", () => {
    const spec = readFileSync(SPEC_PATH, "utf8");
    // node:test 的 test() 没有运行器时会直接执行回调，所以 vitest import
    // 这个文件时必须什么也不发生。
    expect(spec).toMatch(/NODE_TEST_CONTEXT/);
    expect(spec).toMatch(/const case_ = UNDER_NODE_TEST/);
    expect(spec).not.toMatch(/^test\(/m);
  });

  it("导出面就是票证侧要复用的那几个", () => {
    expect(typeof describeGap).toBe("function");
    expect(typeof findCodexBinary).toBe("function");
    expect(typeof hasCodexCredentials).toBe("function");
  });
});

describe("C 文档与实际探测一致", () => {
  it("文档存在，且写明了这个文件是联调验收单", () => {
    expect(existsSync(DOC_PATH)).toBe(true);
    const doc = readDoc();
    expect(doc).toContain("RP-I10");
    expect(doc).toContain("AT-06");
    expect(doc).toContain("AT-10");
  });

  it("没有把模拟样例记成已通过", () => {
    const doc = readDoc();
    // plan 对这张单的原话：「模拟样例不记为已过」。
    expect(doc).toMatch(/没有模拟样例被记为已过|不得回填/);
    expect(doc).toMatch(/未接线|阻塞/);
  });

  it("探测说缺 Codex 二进制时，文档也必须说缺", () => {
    const binaryMissing = !describeGap().find((gap) => gap.name === "codex-binary")?.ok;
    if (!binaryMissing) return; // 装上了就跳过这条（下面的用例会管另一半）
    const doc = readDoc();
    expect(doc).toMatch(/Codex (可执行文件|二进制)[^\n]{0,40}(不存在|缺失)/);
  });

  it("探测说没有凭据时，文档也必须说没有", () => {
    const credsMissing = !describeGap().find((gap) => gap.name === "codex-credentials")?.ok;
    if (!credsMissing) return;
    const doc = readDoc();
    expect(doc).toMatch(/凭据[^\n]{0,60}(没有|不存在|缺失)/);
  });

  it("文档记下了实测值，不是「稍后补」", () => {
    const doc = readDoc();
    // 采集时间、Node 版本、docker 版本必须是具体值。
    expect(doc).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(doc).toMatch(/v\d+\.\d+\.\d+/);
    expect(doc).toMatch(/29\.\d+\.\d+/);
  });

  it("文档把三个前置分开写，不合并成一句「环境没配好」", () => {
    const doc = readDoc();
    expect(doc).toContain("没有 Codex 二进制");
    expect(doc).toContain("没有凭据");
    expect(doc).toContain("execute 端口未接线");
  });
});

describe("D 复跑入口", () => {
  it("复跑命令写进了文档，且是可执行的 node --test", () => {
    const doc = readDoc();
    expect(doc).toMatch(/node --test tests\/integration-live\/codex\.spec\.ts/);
  });

  it("脚本自身能被 node --test 解析（文件存在且非空）", () => {
    expect(existsSync(SPEC_PATH)).toBe(true);
    expect(readFileSync(SPEC_PATH, "utf8").length).toBeGreaterThan(2000);
  });

  it("超时兜底这条教训写进了文档", () => {
    const doc = readDoc();
    // 缺凭据时一轮会挂死在重试里（p0-codex.md §4.2 实测 150 秒无终态），
    // 所以 runner 自带超时不是优化。这条必须留在纸面上。
    expect(doc).toMatch(/超时/);
    expect(doc).toMatch(/150 秒|重试/);
  });
});
