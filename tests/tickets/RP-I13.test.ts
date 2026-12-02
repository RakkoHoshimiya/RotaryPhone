import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { normaliseDetail } from "@rotaryphone/web/work-orders/detail";
import { asIntent } from "@rotaryphone/web/quality/integrate-action";

/**
 * RP-I13 · 浏览器验收主流程联调的**票证侧**。
 *
 * 三段分工：
 *
 * 1. **两处读形状的判据**——它们各自是本单修的病根，而且都是纯函数：
 *    `normaliseDetail` 决定「详情页拿到什么才算一份详情」，
 *    `asIntent` 决定「集成区认不认得出这条意图」。
 *    前端读错一层，后果不是报错，是**静默显示成空**——所以要在 vitest 里逐格验。
 * 2. **演练脚本的结构性事实**——`tests/e2e/feat-042.spec.ts` 是 `node --test`
 *    跑的（要真起浏览器、真连库），这里只验它没有把跳过写成通过、
 *    三个关系都还在、两条反证都还写着。
 * 3. **文档口径**——`docs/verification/feat-042.md` 与实测一致，
 *    未覆盖的部分明写了未覆盖。
 *
 * 真浏览器、真数据库的那一半请跑：
 *
 *     node --test tests/e2e/feat-042.spec.ts
 */

const SPEC_PATH = fileURLToPath(new URL("../e2e/feat-042.spec.ts", import.meta.url));
const DOC_PATH = fileURLToPath(new URL("../../docs/verification/feat-042.md", import.meta.url));

function readSpec(): string {
  return readFileSync(SPEC_PATH, "utf8");
}

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

/* ------------------------------------------------------------------ */
/* A 判据：详情页拿到的到底是不是一份详情                                */
/* ------------------------------------------------------------------ */

describe("A 工单详情的读形状", () => {
  const detail = {
    projectId: "11111111-1111-4111-8111-111111111111",
    workOrderId: "22222222-2222-4222-8222-222222222222",
    key: "WO-001",
    number: 1,
    title: "FEAT-042 开发",
    type: "development",
    mode: "agent",
    state: "running",
    featureId: null,
    version: 3,
    publishedRevision: 1,
    approvedTaskText: {
      heading: "任务说明",
      key: "WO-001",
      title: "FEAT-042 开发",
      type: "development",
      goal: "把留言转成文本。",
      scope: "apps/api 与 apps/runner",
      deliverables: ["转写管线"],
      criteria: ["AC-042-01"],
      publishedRevision: 1,
    },
    latestProgress: null,
    closure: null,
    bodyMarkdown: "## 正文\n",
    eventHighWatermark: "12",
  };

  it("完整的投影 → 认得出，且三段都在", () => {
    const parsed = normaliseDetail(detail);
    expect(parsed.workOrderId).toBe(detail.workOrderId);
    expect(parsed.key).toBe("WO-001");
    expect(parsed.approvedTaskText.goal).toContain("把留言转成文本");
    expect(parsed.eventHighWatermark).toBe("12");
  });

  it("缺 workOrderId → 抛，不猜", () => {
    // 这条就是本单修的病：服务端原来在这条路径上返回裸工单实体（主键叫 `id`），
    // 页面于是渲染成「发生了未预期的错误」。宁可抛，也不能渲染一张没有主键的详情页——
    // 那张页面上每个动作都会打到错误的地址。
    const { workOrderId: _omitted, ...withoutId } = detail;
    expect(() => normaliseDetail(withoutId)).toThrow(/workOrderId/);
  });

  it("裸工单实体（主键叫 id）不被当成详情", () => {
    const { workOrderId: _renamed, ...rest } = detail;
    expect(() => normaliseDetail({ ...rest, id: detail.workOrderId })).toThrow(/workOrderId/);
  });

  it("三段投影缺一段 → 用空态，不抛", () => {
    // 正文、进度、结单三者出现的时间不同：工单刚 ready 时后两个都还没有。
    const parsed = normaliseDetail({ ...detail, approvedTaskText: null, latestProgress: null, closure: null });
    expect(parsed.approvedTaskText.goal).toBe("");
    expect(parsed.approvedTaskText.heading).toBe("任务说明");
    expect(parsed.latestProgress.present).toBe(false);
    expect(parsed.closure.present).toBe(false);
    expect(parsed.workOrderId).toBe(detail.workOrderId);
  });
});

/* ------------------------------------------------------------------ */
/* B 判据：集成区认不认得出这条意图                                      */
/* ------------------------------------------------------------------ */

describe("B 集成意图的读形状", () => {
  const intent = {
    intentId: "33333333-3333-4333-8333-333333333333",
    projectId: "11111111-1111-4111-8111-111111111111",
    repositoryId: "44444444-4444-4444-8444-444444444444",
    ref: "main",
    oldSha: null,
    newSha: "c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
    approvalId: "55555555-5555-4555-8555-555555555555",
    approvalVersion: 1,
    workOrderId: null,
    evidence: [],
    owner: "unclaimed",
    fence: "0",
    deadline: "2026-12-02T06:00:00.000Z",
    state: "pending",
    attempt: 0,
    observedSha: null,
    detail: null,
    confirmation: null,
    reconciledAt: null,
    reconciledBy: null,
    requestedAt: "2026-12-02T05:45:00.000Z",
    settledAt: null,
  };

  it("列表项的意图包在 intent 下面 → 认得出", () => {
    // 服务端返回的是 IntegrationView{intent, featureId, repositoryName, confirmed, open, expired}。
    // 原来只读外层，于是 intentId 变成空串，页面上那一行渲染不出来——
    // 用户看到的是「我的申请消失了」，而库里明明有一行。
    const parsed = asIntent({
      intent,
      featureId: "66666666-6666-4666-8666-666666666666",
      repositoryName: "rotaryphone",
      confirmed: null,
      open: true,
      expired: false,
    });
    expect(parsed.intentId).toBe(intent.intentId);
    expect(parsed.state).toBe("pending");
    expect(parsed.ref).toBe("main");
  });

  it("裸意图（没有外壳）也认得出", () => {
    expect(asIntent(intent).intentId).toBe(intent.intentId);
  });

  it("认不出的不编一个 id，直接抛", () => {
    // 编一个 id 会让界面把行挂到一个不存在的地址上，点进去是 404；
    // 编一个空意图更糟——那一行看起来像一条真的申请，但什么都没申请。
    expect(() => asIntent(null)).toThrow(/不是对象/);
    expect(asIntent({}).intentId).toBe("");
    expect(asIntent({ intent: {} }).intentId).toBe("");
  });
});

/* ------------------------------------------------------------------ */
/* C 演练脚本的结构性事实                                                */
/* ------------------------------------------------------------------ */

describe("C e2e 脚本的结构性事实", () => {
  const spec = readSpec();

  it("两个用例都在：主流程 + 人工三步", () => {
    expect(spec).toContain("从需求评审走到交付签署");
    expect(spec).toContain("人工任务三步");
  });

  it("跳过只由前置缺失触发，不写成通过", () => {
    // 前置缺失时整组 skip；skip 的理由写进输出，而不是让它变成一个绿色的空用例。
    expect(spec).toMatch(/skip:\s*BROWSER_SKIP/);
    expect(spec).toMatch(/BROWSER_SKIP:\s*string\s*\|\s*null\s*=/);
    // 理由分三类：没有数据库 / 没有浏览器 / 前端没构建。空字符串式的 skip 不算说明。
    expect(spec).toMatch(/需要一个可用的 PostgreSQL/);
    expect(spec).toMatch(/需要一个可用的 chromium/);
    expect(spec).toMatch(/需要先构建前端/);
  });

  it("三个关系都还断言着", () => {
    // 一：未验证签不出通过
    expect(spec).toContain("sign-choice-pass");
    expect(spec).toMatch(/data-disabled/);
    // 二：五分钟周期的回写有归属
    expect(spec).toMatch(/REPORT_INTERVAL_MS\s*=\s*300_000/);
    expect(spec).toContain("@p");
    // 三：人工三步的顺序
    expect(spec).toContain("human-start-submit");
    expect(spec).toContain("human-submit-button");
  });

  it("两条反证都还写着：没开工不能附证据、没有证据不能提交", () => {
    expect(spec).toMatch(/DEPENDENCY_NOT_READY/);
    expect(spec).toMatch(/no-evidence/);
  });

  it("签署成功之后等的是库里那一行，不是界面回执", () => {
    // 签完 SignaturePanel 会 invalidate 重读报告，屏幕上那份回执不保证还在。
    expect(spec).toContain("waitForSignature");
    expect(spec).toContain("acceptance_signatures");
  });

  it("浏览器是真的：Chromium + CDP，不是 mock", () => {
    expect(spec).toContain("chromium");
    expect(spec).toMatch(/Page\.navigate|Page\.reload/);
    expect(spec).toContain("Runtime.evaluate");
  });

  it("前端产物比源码旧时先重建，不拿旧 bundle 凑数", () => {
    expect(spec).toContain("vite");
    expect(spec).toMatch(/newestSourceMtime|buildWeb/);
  });

  it("数据库用独立 schema，跑完不清别的用例的库", () => {
    expect(spec).toMatch(/rp_i13_\$\{process\.pid\}/);
  });
});

/* ------------------------------------------------------------------ */
/* D 文档口径                                                           */
/* ------------------------------------------------------------------ */

describe("D 验证文档与实测一致", () => {
  const doc = readDoc();

  it("标题与验收追踪都在", () => {
    expect(doc).toContain("FEAT-042");
    expect(doc).toContain("RP-I13");
    for (const id of ["AT-01", "AT-02", "AT-03", "AT-04", "AT-07", "AT-08", "AT-09"]) {
      expect(doc).toContain(id);
    }
  });

  it("贴的是真跑出来的输出，不是示意", () => {
    expect(doc).toMatch(/pass 2/);
    expect(doc).toContain("node --test tests/e2e/feat-042.spec.ts");
  });

  it("三个关系各有一节，且说得出为什么", () => {
    expect(doc).toContain("未验证的候选签不出");
    expect(doc).toContain("进度回写有归属");
    expect(doc).toContain("人工任务三步");
    // 为什么先把租约续到 10 分钟——不写这句，下一个人会以为是多余的步骤。
    expect(doc).toMatch(/RUN_LEASE_EXPIRED/);
  });

  it("本单改变的产品行为写明了", () => {
    // 两处修复都要在文档里留痕：否则下一轮有人看到这段代码会以为是随手写的。
    expect(doc).toMatch(/workOrderId/);
    expect(doc).toMatch(/IntegrationView/);
  });

  it("未覆盖的部分明写了未覆盖", () => {
    expect(doc).toMatch(/未覆盖/);
    // 写侧路由没进 createAppRoutes，这是当前边界，不是遗漏。
    expect(doc).toContain("createAppRoutes");
  });
});
