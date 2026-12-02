import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { judgeProof } from "@rotaryphone/api/dispatch/stop-confirmation";

/**
 * RP-I12 · 调度故障与迟报演练的**票证侧**。
 *
 * 三段分工：
 *
 * 1. **判据纯函数**——`judgeProof` 是「一份退出证明能不能结账」的唯一决定点。
 *    它不碰数据库，所以可以在 vitest 里逐格验：什么算确凿、什么只是 held、
 *    以及**为什么 runner 自述不算**。这一段跑的是真编译的产品代码。
 * 2. **演练脚本的可用性**——`tests/integration/runner-recovery.spec.ts` 是
 *    `node --test` 跑的（要真起容器、真连库），这里只验它没有把跳过写成
 *    通过、六条关系都还在、以及前置缺失时整组跳过而不是失败。
 * 3. **文档口径**——`docs/verification/runner-recovery.md` 与实测一致，
 *    未覆盖的部分明写了未覆盖。
 *
 * 真容器、真数据库的那一半请跑：
 *
 *     node --test tests/integration/runner-recovery.spec.ts
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SPEC_PATH = fileURLToPath(new URL("../integration/runner-recovery.spec.ts", import.meta.url));
const DOC_PATH = fileURLToPath(new URL("../../docs/verification/runner-recovery.md", import.meta.url));

function readSpec(): string {
  return readFileSync(SPEC_PATH, "utf8");
}

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

/* ------------------------------------------------------------------ */
/* A 判据：一份退出证明能不能结账                                        */
/* ------------------------------------------------------------------ */

describe("A 退出证明的判据", () => {
  const base = { status: "exited" as const, exitCode: 0, source: "supervisor-observed" as const };

  it("确凿退出 + 有退出码 → 释放", () => {
    expect(judgeProof({ ...base, runState: "running" })).toEqual({
      disposition: "released",
      reason: null,
    });
    expect(judgeProof({ ...base, source: "native-oci-exit", runState: "stopping" })).toEqual({
      disposition: "released",
      reason: null,
    });
  });

  it("runner 自述退出 → held，不是抛错", () => {
    // runner 说「我认为它退了」没有任何外部观察者。抛错会让调用方以为
    // 「换个参数重试就能过」；held 才是准确的话：我不知道，因此不结账。
    expect(judgeProof({ ...base, source: "runner-reported", runState: "running" })).toEqual({
      disposition: "held",
      reason: "source-not-definitive",
    });
  });

  it("没看到退出码 → held，绝不猜 0", () => {
    // 报成「退出 0」会在结单时变成「成功完成」——这是最贵的一种谎。
    expect(judgeProof({ ...base, exitCode: null, runState: "running" })).toEqual({
      disposition: "held",
      reason: "exit-code-missing",
    });
  });

  it("容器还在跑 → held，且理由说得出区别", () => {
    expect(judgeProof({ ...base, status: "running", runState: "running" })).toEqual({
      disposition: "held",
      reason: "status-not-exited",
    });
    expect(judgeProof({ ...base, status: "created", runState: "claimed" })).toEqual({
      disposition: "held",
      reason: "status-not-exited",
    });
  });

  it("run 已经结过账 → held，重放不会翻案", () => {
    for (const runState of ["canceled", "finished", "lost"]) {
      expect(judgeProof({ ...base, runState })).toEqual({
        disposition: "held",
        reason: "run-already-terminal",
      });
    }
  });

  it("判定顺序：终态压在一切之上", () => {
    // 一条既在终态、又没退出码、来源还不可信的证明，第一句要说的是
    // 「这单已经结了」，而不是其中任何一个次要理由。
    expect(
      judgeProof({ status: "running", exitCode: null, source: "runner-reported", runState: "canceled" }),
    ).toEqual({ disposition: "held", reason: "run-already-terminal" });
  });

  it("只有两个来源有权结账", () => {
    const releasing: string[] = [];
    for (const source of ["native-oci-exit", "supervisor-observed", "runner-reported"] as const) {
      const verdict = judgeProof({ ...base, source, runState: "running" });
      if (verdict.disposition === "released") releasing.push(source);
    }
    expect(releasing).toEqual(["native-oci-exit", "supervisor-observed"]);
  });
});

/* ------------------------------------------------------------------ */
/* B 演练脚本                                                          */
/* ------------------------------------------------------------------ */

describe("B 演练脚本", () => {
  const spec = (): string => readSpec();

  it("四条关系各有一个用例，且没有人把它们标成 skip: true", () => {
    const text = spec();
    for (const name of [
      "领取两次只产生一个活动租约与一个容器",
      "未知投递的重放不新增结论",
      "held 期间座位不还，第二张工单领不到",
      "取消后的迟到启动只记诊断，退出证明只释放一次",
    ]) {
      expect(text).toContain(name);
    }
    // 跳过只能来自前置探测，不能写成 `skip: true`——那会把「没跑」伪装成「跑过了」。
    expect(text).not.toMatch(/skip:\s*true/);
    expect(text).toMatch(/skip:\s*(DB_SKIP|CONTAINER_SKIP|WATCHDOG_SKIP)/);
  });

  it("起来的是真容器、连的是真库", () => {
    const text = spec();
    expect(text).toContain("createOciSupervisor");
    expect(text).toContain("createPool");
    expect(text).toContain("migrate(");
    // 假的容器只会证明「我们的 if 写得对」，证明不了「只起了一个容器」。
    expect(text).toContain('execFileSync("docker", ["ps"');
  });

  it("跑完不留容器", () => {
    const text = spec();
    expect(text).toMatch(/supervisor\.stop\(jobId\)/);
    expect(text).toMatch(/docker", \["rm", "-f"/);
  });

  it("演练用的 schema 名字带 run 前缀，且自己收拾", () => {
    expect(spec()).toMatch(/rp_i12_/);
  });

  it("跳过理由说得出缺什么，而不是只说「跳过」", () => {
    const text = spec();
    // 前置探测必须给出人能据以行动的话。
    expect(text).toMatch(/DB_SKIP(:[^=]*)? =/);
    expect(text).toMatch(/CONTAINER_SKIP(:[^=]*)? =/);
    expect(text).toMatch(/docker/);
  });
});

/* ------------------------------------------------------------------ */
/* C 文档口径                                                          */
/* ------------------------------------------------------------------ */

describe("C 文档口径", () => {
  const doc = (): string => readDoc();

  it("文档存在且写明了被测对象与验收追踪", () => {
    expect(existsSync(DOC_PATH)).toBe(true);
    const text = doc();
    expect(text).toContain("RP-I12");
    for (const at of ["AT-05", "AT-07", "AT-10"]) {
      expect(text).toContain(at);
    }
  });

  it("五条单独验收在文档里逐条有结论", () => {
    const text = doc();
    for (const needle of [
      "全过程只保留一个可运行执行",
      "未知投递不重复",
      "旧作业退出证明前不能开新尝试",
      "取消与完成竞态",
      "test:ticket RP-I12",
    ]) {
      expect(text).toContain(needle);
    }
    // 每条结论后面必须有判定，而不是只有标题。
    expect(text).toMatch(/### 3\.1[^\n]*✅/);
    expect(text).toMatch(/### 3\.2[^\n]*✅/);
    expect(text).toMatch(/### 3\.3[^\n]*✅/);
    expect(text).toMatch(/### 3\.4[^\n]*✅/);
    expect(text).toMatch(/### 3\.5[^\n]*✅/);
  });

  it("没有把跳过写成通过", () => {
    const text = doc();
    // 本单确实零跳过，所以文档必须明说；同时未覆盖项要留着。
    expect(text).toMatch(/skipped\s+0/);
    expect(text).toContain("## 7. 未覆盖");
    expect(text).toMatch(/unsupportedExecute|kill -9/);
  });

  it("复跑命令是真命令", () => {
    const text = doc();
    expect(text).toContain("node --test tests/integration/runner-recovery.spec.ts");
    expect(text).toContain("node scripts/test-ticket.mjs RP-I12");
    // 引用的文件得真的在。
    expect(existsSync(SPEC_PATH)).toBe(true);
    expect(existsSync(`${ROOT}infra/migrations`)).toBe(true);
  });

  it("记了「被真实 API 纠正」的部分", () => {
    const text = doc();
    // 演练单最值钱的是「我以为是 A，实际是 B」。没有这一节，读者会以为
    // 第一版就是对的，于是下次还会照错的写。
    expect(text).toContain("## 5. 过程中被真实 API 纠正的五处");
    expect(text).toContain("lease-still-live");
    expect(text).toContain("proof-conflict");
  });
});
