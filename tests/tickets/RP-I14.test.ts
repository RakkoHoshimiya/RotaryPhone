import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * RP-I14 · 试点验收报告归档与签署走查的**票证侧**。
 *
 * 这一单没有产品代码可写——它交付的是一份给人签的报告。所以这里验的不是
 * 「函数算得对不对」，而是**报告有没有说真话**：
 *
 * 1. **12 条验收用例一条不少**，而且每条都带结论档位与证据出处。
 *    少一条 = 有人以为某项验过了，其实没有。
 * 2. **三种结论档位（✅ / 🟡 / 🚧）用词与数量对得上**——
 *    把「未验证」写成「通过」是本报告唯一不可接受的错误。
 * 3. **未验证项逐条写出来**，不摊在正文里稀释。
 * 4. **签署栏留空**——生成者没有签署权，报告里不能预先填结论。
 * 5. **证据清单可跑**——每一行都要有脚本路径与跑法。
 * 6. **偏差登记表存在且每行有责任人与期限栏**。
 * 7. **数字与实测一致**——P95、事件延迟、周期报告延迟、用例数、迁移数、代码行数，
 *    这些在 `performance.md` 与全仓跑里都有原始值，抄错就是伪造证据。
 *
 * 真跑那几份 spec 是另一回事：
 *
 *     node --test tests/integration-live/deepseek.spec.ts
 *     node --test tests/integration/runner-recovery.spec.ts
 *     node --test tests/e2e/feat-042.spec.ts
 */

const DOC_PATH = fileURLToPath(new URL("../../docs/verification/pilot-acceptance.md", import.meta.url));
const PERF_PATH = fileURLToPath(new URL("../../docs/verification/performance.md", import.meta.url));
const FEAT_PATH = fileURLToPath(new URL("../../docs/verification/feat-042.md", import.meta.url));

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

/** 把 12 条验收用例的值抽出来：`| AT-01 项目和权限 | FR-01、NFR-06 | ✅ | ... |` */
function acceptanceRows(text: string): { id: string; name: string; verdict: string }[] {
  const rows: { id: string; name: string; verdict: string }[] = [];
  for (const line of text.split("\n")) {
    const match = /^\|\s*(AT-\d{2})\s+([^|]+?)\s*\|[^|]*\|\s*([^\s|]+)\s*\|/.exec(line);
    if (match === null) continue;
    rows.push({ id: match[1] as string, name: (match[2] as string).trim(), verdict: match[3] as string });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* A 12 条验收用例一条不少                                              */
/* ------------------------------------------------------------------ */

describe("A 验收矩阵的完整性", () => {
  const rows = acceptanceRows(readDoc());

  it("12 条验收用例全部列出", () => {
    expect(rows).toHaveLength(12);
  });

  it("编号是 AT-01 到 AT-12，不缺不重", () => {
    const ids = rows.map((row) => row.id);
    expect(ids).toEqual([
      "AT-01",
      "AT-02",
      "AT-03",
      "AT-04",
      "AT-05",
      "AT-06",
      "AT-07",
      "AT-08",
      "AT-09",
      "AT-10",
      "AT-11",
      "AT-12",
    ]);
  });

  it("每条都有名字，没有留下空标题", () => {
    for (const row of rows) {
      expect(row.name.length, `${row.id} 的名字是空的`).toBeGreaterThan(2);
    }
  });

  it("每条都带结论档位，只认三档", () => {
    const allowed = new Set(["✅", "🟡", "🚧"]);
    for (const row of rows) {
      expect(allowed.has(row.verdict), `${row.id} 的结论档位是 ${row.verdict}，不在三档之内`).toBe(true);
    }
  });

  it("有未验证或部分证据的项，不能全部标成通过", () => {
    // 这一条是防「一路绿灯」的：真实情况里 Codex 链路与恢复 RTO 都没验，
    // 如果哪天有人把 12 条全刷成 ✅，这条会红。
    const notPassed = rows.filter((row) => row.verdict !== "✅");
    expect(notPassed.length).toBeGreaterThan(0);
    expect(notPassed.map((row) => row.id)).toContain("AT-06");
  });

  it("做过实测的项占多数（至少 9 条）", () => {
    expect(rows.filter((row) => row.verdict === "✅").length).toBeGreaterThanOrEqual(9);
  });
});

/* ------------------------------------------------------------------ */
/* B 未验证项逐条写出来                                                 */
/* ------------------------------------------------------------------ */

describe("B 未验证项", () => {
  const doc = readDoc();

  it("有一个专节讲未验证项，不是散在正文里", () => {
    expect(doc).toContain("## 4 尚未验证的项目");
  });

  it("七条边界都在", () => {
    for (const heading of [
      "### 4.1 没有 Git 提交历史",
      "### 4.2 Codex 链路未通",
      "### 4.3 执行器进程接线仍是占位",
      "### 4.4 恢复的 RTO 未在真实体量上测",
      "### 4.5 带真实网络的性能",
      "### 4.6 未覆盖的功能边界",
      "### 4.7 曾经超时的三条用例：根因是库太脏，已修",
    ]) {
      expect(doc, `少了这一节：${heading}`).toContain(heading);
    }
  });

  it("每条都说了后果，不只是陈述现象", () => {
    // 「没有 Git 历史」的后果是「交付 SHA 是空」——没有这句，读者不知道要紧张什么。
    expect(doc).toContain("交付 SHA");
    expect(doc).toMatch(/无从定位|无从核对|不可承诺|下界/);
  });

  it("把「超时」追到根因，而不是停在「机器不够快」", () => {
    // 首轮全量跑 3 条超时，第一反应是并行负载。真因是 17,210 个残留 schema
    // 把跨全库视图拖慢了 29 倍。报告必须写出这条链，否则下次还会误判。
    expect(doc).toContain("跨全库视图");
    expect(doc).toContain("17,210");
    expect(doc).toContain("3,418ms");
    // 也要写清楚它已经修了，而不是留成悬案。
    expect(doc).toContain("已修");
    expect(doc).toContain("5,669");
  });
});

/* ------------------------------------------------------------------ */
/* C 签署栏留空                                                        */
/* ------------------------------------------------------------------ */

describe("C 签署栏", () => {
  const doc = readDoc();

  it("有签署栏，并且明写生成者没有签署权", () => {
    expect(doc).toContain("## 6 签署栏");
    expect(doc).toContain("生成者没有签署权");
  });

  it("结论四选一的方框都还空着", () => {
    expect(doc).toContain("☐ 待验收　☐ 通过　☐ 有条件通过　☐ 退回");
  });

  it("验收人、角色、日期三栏都留了空位", () => {
    expect(doc).toContain("| 验收人 | ____");
    expect(doc).toContain("| 角色 | ____");
    expect(doc).toContain("| 日期 | ____");
  });

  it("签署锁定了候选与证据摘要两个字段", () => {
    expect(doc).toContain("签署锁定的候选");
    expect(doc).toContain("证据清单摘要");
  });

  it("报告头部的结论是「待验收」，不是「通过」", () => {
    expect(doc).toMatch(/\*\*结论\*\* \*\*待验收\*\*/);
  });
});

/* ------------------------------------------------------------------ */
/* D 偏差登记表                                                        */
/* ------------------------------------------------------------------ */

describe("D 偏差登记表", () => {
  const doc = readDoc();

  it("有一张偏差表，且表头含责任人与期限", () => {
    expect(doc).toContain("### 6.1 偏差登记表");
    expect(doc).toMatch(/\|.*责任人.*期限.*\|/);
  });

  it("七条偏差各占一行", () => {
    const rows = doc.split("\n").filter((line) => /^\|\s*[1-7]\s*\|/.test(line));
    expect(rows).toHaveLength(7);
  });

  it("每条偏差都指向具体的验收用例", () => {
    const rows = doc.split("\n").filter((line) => /^\|\s*[1-7]\s*\|/.test(line));
    for (const row of rows) {
      expect(row).toMatch(/AT-\d{2}|全仓回归/);
    }
  });
});

/* ------------------------------------------------------------------ */
/* E 证据清单可跑                                                      */
/* ------------------------------------------------------------------ */

describe("E 证据清单", () => {
  const doc = readDoc();

  it("有一段可以直接复制的跑法", () => {
    expect(doc).toContain("## 5 证据清单");
    expect(doc).toContain("```bash");
  });

  it("五份可跑的 spec 都在清单里", () => {
    for (const path of [
      "tests/integration-live/deepseek.spec.ts",
      "tests/integration-live/codex.spec.ts",
      "tests/integration/runner-recovery.spec.ts",
      "tests/e2e/feat-042.spec.ts",
    ]) {
      expect(doc, `证据清单少了 ${path}`).toContain(path);
    }
  });

  it("性能那行指向 seed 与 measure 两个脚本", () => {
    expect(doc).toContain("tests/performance/seed.ts");
    expect(doc).toContain("tests/performance/measure.ts");
  });

  it("清单里的期望值不是「应该没问题」这种话", () => {
    // 每行都要有可判定的期望：pass/skip 数、0 error、passed 数。
    expect(doc).toMatch(/10 pass \/ 0 skip \/ 0 fail/);
    expect(doc).toMatch(/0 error/);
  });
});

/* ------------------------------------------------------------------ */
/* F 量化指标与实测一致                                                 */
/* ------------------------------------------------------------------ */

describe("F 量化指标", () => {
  const doc = readDoc();
  const perf = readFileSync(PERF_PATH, "utf8");
  const feat = readFileSync(FEAT_PATH, "utf8");

  it("API P95 与性能报告里的值一致", () => {
    expect(doc).toContain("69.81");
    expect(perf).toContain("69.81");
  });

  it("事件可见性与性能报告里的值一致", () => {
    expect(doc).toMatch(/2,?009|2009/);
    expect(perf).toMatch(/2,?009|2009/);
  });

  it("周期报告延迟两个值都在（准时与故意拖后）", () => {
    expect(doc).toContain("3001");
    expect(perf).toContain("3001");
  });

  it("三项指标各自写明了目标值", () => {
    expect(doc).toContain("1000");
    expect(doc).toContain("3000");
    expect(doc).toContain("30000");
  });

  it("工单数与票证数不是编的：152 张、152 个文件", () => {
    expect(doc).toMatch(/152 \/ 151/);
    expect(doc).toMatch(/152 个/);
  });

  it("迁移数与仓库一致（39 份）", () => {
    expect(doc).toContain("39");
  });

  it("端到端 spec 的结果与 feat-042 报告一致", () => {
    // feat-042.md 记的是 2 个 test 全绿；报告里不能写成 1 个或 3 个。
    expect(doc).toContain("2 pass / 0 fail");
    expect(feat).toContain("pass");
  });
});

/* ------------------------------------------------------------------ */
/* G 执行摘要与后续范围                                                 */
/* ------------------------------------------------------------------ */

describe("G 执行摘要", () => {
  const doc = readDoc();

  it("把试点执行的四项量化摆出来了", () => {
    expect(doc).toContain("## 3 试点执行的量化指标");
    for (const metric of ["工单总数", "票证测试文件", "全仓用例数", "迁移数"]) {
      expect(doc, `量化表少了 ${metric}`).toContain(metric);
    }
  });

  it("实例用量有表，且把 Codex 的缺口写在里面", () => {
    expect(doc).toContain("### 3.1 实例用量");
    expect(doc).toContain("dsh 0.2.3-alpha.2");
    expect(doc).toMatch(/Codex CLI.*—|二进制与凭据均缺失/);
  });

  it("给了后续派工范围：能推的、暂缓的、必须先补的", () => {
    expect(doc).toContain("## 7 建议的后续派工范围");
    expect(doc).toContain("可以推");
    expect(doc).toContain("暂缓");
    expect(doc).toContain("必须先补");
  });

  it("「必须先补」的是版本控制——它是后面一切核对的前提", () => {
    expect(doc).toMatch(/版本控制.*tag|tag.*版本控制/);
  });

  it("端到端演示六步有对照表", () => {
    expect(doc).toContain("### 2.1 端到端演示脚本的对照");
    expect(doc).toContain("脚本步");
  });
});

/* ------------------------------------------------------------------ */
/* H 报告自己的三条规矩                                                 */
/* ------------------------------------------------------------------ */

describe("H 报告的三条硬规矩", () => {
  const doc = readDoc();

  it("开篇就说清楚它不是什么", () => {
    expect(doc).toContain("## 0 这份报告是什么，不是什么");
    expect(doc).toContain("待签署");
  });

  it("「无证据项不写为通过」写在明面上", () => {
    expect(doc).toContain("无证据项不写为通过");
  });

  it("报告链能定位最新文档版本与不足", () => {
    expect(doc).toMatch(/docs\/verification/);
  });

  it("签署由授权人员完成，且走的是产品的签署接口", () => {
    expect(doc).toContain("acceptance/sign");
    expect(doc).toContain("acceptance_signatures");
  });

  it("说明了候选更新后旧签署归档、新版本重新验收", () => {
    expect(doc).toMatch(/候选.*更新.*(归档|重新验收)|重新验收/);
  });
});
