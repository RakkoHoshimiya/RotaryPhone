// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

import {
  DELIVERED_VERDICTS,
  DELIVERED_VERDICT_LABELS,
  HISTORICAL_NOTICE,
  IMPLEMENTATION_CARD_KEY,
  ImplementationCard,
  LINK_TARGETS,
  MAX_HREF_LENGTH,
  NO_APPROVED_TEXT,
  NO_CARD_TEXT,
  NO_CODE_NOTICE,
  NO_DELIVERY_TEXT,
  NO_EVIDENCE_TEXT,
  NO_PLANNED_PATHS_TEXT,
  PATH_STATUS_LABELS,
  PATH_STATUSES,
  PENDING_LINK_NOTICE,
  describeImplementationCard,
  normalisePseudocode,
  safeInternalHref,
  shortSha,
  type ApprovedCardSource,
  type DeliveredSourceInput,
  type ImplementationCardView,
  type VerifiedEvidenceInput,
} from "@rotaryphone/web/features/implementation-card";

/**
 * 实现卡的两次读数：批准方案（想怎么建）与已交付实现（实际建成了什么）。
 *
 * 这组用例盯六件事：
 *  1. 计划栏在没有证据时依然完整可读——验收情境里最常出现的那一屏。
 *  2. 每条计划路径都带状态，「未执行」要能被一眼看见。
 *  3. **候选换了，上一版不能被标成本次的成绩**——本卡最重要的一条。
 *  4. 伪代码的换行一个都不能少。
 *  5. 只渲染站内链接；没有链接构造器时一个锚点都不出现。
 *  6. 计划库与交付库对不上时要能看出来。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/* ================================================================== */
/* fixtures                                                            */
/* ================================================================== */

function card(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary: "把导出功能做成 Markdown 文件",
    libraries: [
      { name: "pg", purpose: "项目里已经在用，事务和行锁都成熟" },
      { name: "zod", purpose: "接口边界校验" },
    ],
    libraryRationale: "不引入 ORM：这一层的查询都很直接，多一层映射反而难查。",
    flow: ["读工单", "拼 Markdown", "写文件"],
    pseudocode: "for each order:\n  read(order)\n  write(markdown(order))",
    plannedPaths: ["apps/api/src/export/orders.ts", "apps/api/src/export/render.ts"],
    tests: ["导出空工单"],
    rollback: "删掉导出入口即可，没有数据迁移。",
    risks: ["大工单导出会占内存"],
    ...overrides,
  };
}

function approved(overrides: Partial<ApprovedCardSource> = {}): ApprovedCardSource {
  return {
    documentId: "22222222-2222-4222-8222-222222222222",
    rev: 3,
    sha256: "c".repeat(64),
    title: "实施方案",
    structured: { [IMPLEMENTATION_CARD_KEY]: card() },
    ...overrides,
  };
}

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    closureId: "33333333-3333-4333-8333-333333333333",
    candidateSha: SHA_A,
    implementationSummary: {
      libraries: [{ name: "pg", purpose: "照方案用了 pg" }],
      steps: ["加了导出模块", "接到路由上"],
      entryPaths: ["apps/api/src/export/orders.ts"],
      deviations: ["渲染没有单独拆文件，放在同一个模块里"],
    },
    observedPaths: ["apps/api/src/export/orders.ts"],
    claimedPaths: ["apps/api/src/export/orders.ts"],
    noCodeReason: null,
    paths: {
      planned: ["apps/api/src/export/orders.ts", "apps/api/src/export/render.ts"],
      actual: ["apps/api/src/export/orders.ts"],
      matched: ["apps/api/src/export/orders.ts"],
      missing: ["apps/api/src/export/render.ts"],
      unplanned: [],
    },
    reviewer: "carol@example.test",
    decision: "pass",
    decidedAt: "2026-11-30T03:00:00.000Z",
    recordedAt: "2026-11-30T02:00:00.000Z",
    packageRevision: 2,
    ...overrides,
  };
}

function source(overrides: Partial<DeliveredSourceInput> = {}): DeliveredSourceInput {
  return {
    workOrderId: "44444444-4444-4444-8444-444444444444",
    workOrderKey: "WO-001",
    workOrderType: "development",
    orderState: "done",
    candidateSha: SHA_A,
    link: "current",
    evidence: evidence(),
    ...overrides,
  };
}

function verified(overrides: Partial<VerifiedEvidenceInput> = {}): VerifiedEvidenceInput {
  return {
    schema: 1,
    deliverySha: SHA_A,
    requestedCandidate: null,
    targetSha: SHA_A,
    verified: true,
    historical: false,
    sources: [source()],
    ...overrides,
  };
}

function viewOf(input: { approved?: ApprovedCardSource | null; verified?: VerifiedEvidenceInput | null } = {}): ImplementationCardView {
  return describeImplementationCard({
    approved: input.approved === undefined ? approved() : input.approved,
    verified: input.verified === undefined ? verified() : input.verified,
  });
}

/* ================================================================== */
/* 词表与纯助手                                                        */
/* ================================================================== */

describe("RP-U08 vocabulary", () => {
  it("names the two verdicts a delivery can have", () => {
    expect(DELIVERED_VERDICTS).toEqual(["verified", "pending"]);
    expect(DELIVERED_VERDICT_LABELS.verified).toBe("已核验");
    expect(DELIVERED_VERDICT_LABELS.pending).toBe("待核对");
  });

  it("names the three states a planned path can have", () => {
    expect(PATH_STATUSES).toEqual(["delivered", "missing", "unplanned"]);
    expect(PATH_STATUS_LABELS.missing).toBe("未执行");
  });

  it("keeps only the link slots the card can actually build", () => {
    expect(LINK_TARGETS).toEqual(["document", "workOrder"]);
  });
});

describe("RP-U08 safe links", () => {
  it("accepts an internal path", () => {
    expect(safeInternalHref("/projects/p/features/FEAT-001")).toBe("/projects/p/features/FEAT-001");
  });

  it("refuses a protocol-relative address, which is another site", () => {
    expect(safeInternalHref("//evil.example/x")).toBeNull();
  });

  it("refuses an absolute URL", () => {
    expect(safeInternalHref("https://evil.example/x")).toBeNull();
  });

  it("refuses a backslash, which some browsers read as a slash", () => {
    expect(safeInternalHref("/\\\\evil.example")).toBeNull();
  });

  it("refuses control characters and overlong values", () => {
    expect(safeInternalHref("/a\u0000b")).toBeNull();
    expect(safeInternalHref(`/${"a".repeat(MAX_HREF_LENGTH)}`)).toBeNull();
  });

  it("refuses anything that is not a string", () => {
    expect(safeInternalHref(undefined)).toBeNull();
    expect(safeInternalHref(42)).toBeNull();
  });
});

describe("RP-U08 pseudocode and shas", () => {
  it("unifies CRLF but changes nothing else", () => {
    const raw = "if x:\r\n  y()\r\n\r\n  z()";
    expect(normalisePseudocode(raw)).toBe("if x:\n  y()\n\n  z()");
  });

  it("shows eight characters of a sha and a dash when there is none", () => {
    expect(shortSha(SHA_A)).toBe("aaaaaaaa");
    expect(shortSha(null)).toBe("—");
    expect(shortSha("abc")).toBe("abc");
  });
});

/* ================================================================== */
/* 计划栏                                                              */
/* ================================================================== */

describe("RP-U08 plan column", () => {
  it("says there is no approved plan when there is none", () => {
    const view = viewOf({ approved: null, verified: null });
    expect(view.approved.present).toBe(false);
    expect(view.approved.emptyText).toBe(NO_APPROVED_TEXT);
  });

  it("says the plan has no card when the revision carries none", () => {
    const view = viewOf({ approved: approved({ structured: {} }) });
    expect(view.approved.present).toBe(true);
    expect(view.approved.emptyText).toBe(NO_CARD_TEXT);
    expect(view.approved.plannedPaths).toEqual([]);
  });

  it("flattens the approved card into readable fields", () => {
    const view = viewOf();
    expect(view.approved.rev).toBe(3);
    expect(view.approved.summary).toContain("Markdown");
    expect(view.approved.libraries.map((library) => library.name)).toEqual(["pg", "zod"]);
    expect(view.approved.flow).toEqual(["读工单", "拼 Markdown", "写文件"]);
    expect(view.approved.plannedPaths.map((row) => row.path)).toEqual([
      "apps/api/src/export/orders.ts",
      "apps/api/src/export/render.ts",
    ]);
  });

  it("surfaces per-field problems instead of pretending the card is absent", () => {
    const broken = approved({ structured: { [IMPLEMENTATION_CARD_KEY]: { libraries: [], flow: [] } } });
    const view = viewOf({ approved: broken });
    expect(view.approved.present).toBe(true);
    expect(Object.keys(view.approved.errors).length).toBeGreaterThan(0);
    expect(view.approved.emptyText).toContain("不合法");
  });

  it("reads the card even when nothing has been delivered yet", () => {
    // 这是验收情境要求的「计划栏不受影响」：没有证据也要读得懂方案。
    const view = viewOf({ verified: null });
    expect(view.approved.summary).toContain("Markdown");
    expect(view.approved.pseudocode).toContain("read(order)");
    expect(view.delivered.note).toBe(NO_EVIDENCE_TEXT);
  });
});

/* ================================================================== */
/* 路径状态                                                            */
/* ================================================================== */

describe("RP-U08 planned path status", () => {
  it("marks a planned path the delivery observed as delivered", () => {
    const view = viewOf();
    const row = view.approved.plannedPaths.find((item) => item.path === "apps/api/src/export/orders.ts");
    expect(row?.status).toBe("delivered");
    expect(row?.candidateSha).toBe(SHA_A);
  });

  it("marks a planned path the delivery did not touch as not executed", () => {
    const view = viewOf();
    const row = view.approved.plannedPaths.find((item) => item.path === "apps/api/src/export/render.ts");
    expect(row?.status).toBe("missing");
    expect(row?.note).toContain("没改");
    expect(view.missingPaths).toEqual(["apps/api/src/export/render.ts"]);
  });

  it("says no delivery has been checked when there is no evidence at all", () => {
    const view = viewOf({ verified: null });
    expect(view.approved.plannedPaths.every((row) => row.status === "missing")).toBe(true);
    expect(view.approved.plannedPaths[0]?.note).toBe("还没有可核对的交付");
  });

  it("never marks a path delivered from somebody else's commit", () => {
    // 目标提交是 SHA_B，而唯一一份说明属于 SHA_A：计划路径一条都不能算交付。
    const view = viewOf({
      verified: verified({
        deliverySha: SHA_A,
        targetSha: SHA_B,
        historical: true,
        sources: [source({ candidateSha: SHA_A, link: "pending-link" })],
      }),
    });
    expect(view.approved.plannedPaths.every((row) => row.status === "missing")).toBe(true);
    expect(view.delivered.verdict).toBe("pending");
    expect(view.delivered.historical).toBe(true);
    expect(view.delivered.candidateSha).toBe(SHA_B);
  });

  it("puts an unplanned change in its own list rather than in the plan", () => {
    const view = viewOf({
      verified: verified({
        sources: [
          source({
            evidence: evidence({
              observedPaths: ["apps/api/src/export/orders.ts", "apps/api/src/export/extra.ts"],
              paths: {
                planned: ["apps/api/src/export/orders.ts", "apps/api/src/export/render.ts"],
                actual: ["apps/api/src/export/orders.ts", "apps/api/src/export/extra.ts"],
                matched: ["apps/api/src/export/orders.ts"],
                missing: ["apps/api/src/export/render.ts"],
                unplanned: ["apps/api/src/export/extra.ts"],
              },
            }),
          }),
        ],
      }),
    });
    expect(view.unplannedPaths).toEqual(["apps/api/src/export/extra.ts"]);
    // 计划栏里只有计划：计划外的文件不能凭空出现在「计划位置」里。
    expect(view.approved.plannedPaths.map((row) => row.path)).not.toContain("apps/api/src/export/extra.ts");
  });

  it("reports a plan with no paths as such, not as fully delivered", () => {
    const view = viewOf({
      approved: approved({ structured: { [IMPLEMENTATION_CARD_KEY]: card({ plannedPaths: [] }) } }),
    });
    expect(view.approved.plannedPaths).toEqual([]);
    expect(view.fullyDelivered).toBe(false);
    expect(view.headline).toBe(NO_PLANNED_PATHS_TEXT);
  });

  it("calls it fully delivered only when every path matched and nothing extra moved", () => {
    const view = viewOf({
      approved: approved({
        structured: { [IMPLEMENTATION_CARD_KEY]: card({ plannedPaths: ["apps/api/src/export/orders.ts"] }) },
      }),
      verified: verified({
        sources: [
          source({
            evidence: evidence({
              observedPaths: ["apps/api/src/export/orders.ts"],
              paths: {
                planned: ["apps/api/src/export/orders.ts"],
                actual: ["apps/api/src/export/orders.ts"],
                matched: ["apps/api/src/export/orders.ts"],
                missing: [],
                unplanned: [],
              },
            }),
          }),
        ],
      }),
    });
    expect(view.fullyDelivered).toBe(true);
    expect(view.headline).toBe("1/1 个计划文件已交付");
  });
});

/* ================================================================== */
/* 交付栏                                                              */
/* ================================================================== */

describe("RP-U08 delivered column", () => {
  it("shows the candidate, reviewer and steps of the verified delivery", () => {
    const view = viewOf();
    expect(view.delivered.verdict).toBe("verified");
    expect(view.delivered.candidateSha).toBe(SHA_A);
    expect(view.delivered.sources[0]?.reviewer).toBe("carol@example.test");
    expect(view.delivered.steps).toEqual(["加了导出模块", "接到路由上"]);
    expect(view.delivered.entryPaths).toEqual(["apps/api/src/export/orders.ts"]);
    expect(view.delivered.deviations).toHaveLength(1);
  });

  it("stays pending when there is no evidence at all", () => {
    const view = viewOf({ verified: null });
    expect(view.delivered.verdict).toBe("pending");
    expect(view.delivered.verdictLabel).toBe("待核对");
    expect(view.delivered.note).toBe(NO_EVIDENCE_TEXT);
  });

  it("says there is no candidate at all when the feature has none", () => {
    const view = viewOf({ verified: verified({ deliverySha: null, targetSha: null, sources: [] }) });
    expect(view.delivered.note).toBe(NO_DELIVERY_TEXT);
    expect(view.delivered.candidateSha).toBeNull();
  });

  it("keeps sources from other commits out of the current column", () => {
    const view = viewOf({
      verified: verified({
        deliverySha: SHA_B,
        targetSha: SHA_B,
        historical: false,
        sources: [
          source({ workOrderId: "55555555-5555-4555-8555-555555555555", workOrderKey: "WO-002", candidateSha: SHA_B, link: "current", evidence: evidence({ candidateSha: SHA_B }) }),
          source({ workOrderId: "66666666-6666-4666-8666-666666666666", workOrderKey: "WO-003", candidateSha: SHA_A, link: "pending-link" }),
        ],
      }),
    });
    expect(view.delivered.sources.map((item) => item.workOrderKey)).toEqual(["WO-002"]);
    expect(view.delivered.otherSources.map((item) => item.workOrderKey)).toEqual(["WO-003"]);
    expect(view.delivered.otherSources[0]?.note).toContain("不是本次目标");
  });

  it("says a delivery with no code changes is exactly that", () => {
    const view = viewOf({
      verified: verified({
        sources: [
          source({
            evidence: evidence({
              noCodeReason: "只是评审，没有改动",
              observedPaths: [],
              implementationSummary: {},
              paths: null,
            }),
          }),
        ],
      }),
    });
    expect(view.delivered.sources[0]?.note).toContain(NO_CODE_NOTICE);
    expect(view.delivered.sources[0]?.note).toContain("只是评审");
    expect(view.delivered.actualPaths).toEqual([]);
  });

  it("marks historical readings as historical and names the live delivery", () => {
    const view = viewOf({
      verified: verified({
        deliverySha: SHA_B,
        targetSha: SHA_A,
        historical: true,
        sources: [source({ candidateSha: SHA_A, link: "historical" })],
      }),
    });
    expect(view.delivered.historical).toBe(true);
    expect(view.delivered.note).toContain(HISTORICAL_NOTICE);
    expect(view.delivered.note).toContain(shortSha(SHA_B));
  });

  it("parks a source without a reviewed closure outside the current reading", () => {
    const view = viewOf({
      verified: verified({ sources: [source({ evidence: null, link: "unverified" })] }),
    });
    // 没有已审核结单的来源没有被观测过任何路径，归属不了目标提交，
    // 所以它不进本次读数，但也不能消失。
    expect(view.delivered.verdict).toBe("pending");
    expect(view.delivered.sources).toEqual([]);
    expect(view.delivered.otherSources).toHaveLength(1);
    expect(view.delivered.otherSources[0]?.reviewer).toBeNull();
    expect(view.delivered.otherSources[0]?.note).toContain("还没有已审核的结单");
  });

  it("tells the reader when a verified delivery still has sources waiting on integration", () => {
    const view = viewOf({
      verified: verified({
        deliverySha: SHA_A,
        targetSha: SHA_A,
        sources: [
          source({ candidateSha: SHA_A, link: "current" }),
          source({
            workOrderId: "77777777-7777-4777-8777-777777777777",
            workOrderKey: "WO-009",
            candidateSha: SHA_B,
            link: "pending-link",
            evidence: evidence({ candidateSha: SHA_B }),
          }),
        ],
      }),
    });
    expect(view.delivered.note).toBe(PENDING_LINK_NOTICE);
  });
});

/* ================================================================== */
/* 库的对照                                                            */
/* ================================================================== */

describe("RP-U08 library comparison", () => {
  it("marks a planned library the delivery also names", () => {
    const view = viewOf();
    const pg = view.approved.libraries.find((library) => library.name === "pg");
    const zod = view.approved.libraries.find((library) => library.name === "zod");
    expect(pg?.delivered).toBe(true);
    expect(zod?.delivered).toBe(false);
  });

  it("compares library names case-insensitively", () => {
    const view = viewOf({
      verified: verified({
        sources: [
          source({ evidence: evidence({ implementationSummary: { libraries: [{ name: "PG", purpose: "同一个库" }] } }) }),
        ],
      }),
    });
    expect(view.approved.libraries.find((library) => library.name === "pg")?.delivered).toBe(true);
  });

  it("reads a bare-string library as a name with no rationale", () => {
    const view = viewOf({
      verified: verified({ sources: [source({ evidence: evidence({ implementationSummary: { libraries: ["pg"] } }) })] }),
    });
    expect(view.delivered.libraries).toEqual([{ name: "pg", purpose: "", delivered: true }]);
  });
});

/* ================================================================== */
/* 渲染                                                                */
/* ================================================================== */

describe("RP-U08 rendering", () => {
  it("renders both columns", () => {
    render(<ImplementationCard approved={approved()} verified={verified()} />);
    expect(screen.getByTestId("impl-card-plan")).toBeTruthy();
    expect(screen.getByTestId("impl-card-delivered")).toBeTruthy();
    expect(screen.getByTestId("impl-card-verdict").dataset.verdict).toBe("verified");
  });

  it("renders the plan even when the delivery is missing", () => {
    render(<ImplementationCard approved={approved()} verified={null} />);
    expect(screen.getByTestId("impl-card-plan").textContent).toContain("Markdown");
    expect(screen.getByTestId("impl-card-delivered-note").textContent).toBe(NO_EVIDENCE_TEXT);
  });

  it("keeps every newline of the pseudocode", () => {
    render(<ImplementationCard approved={approved()} verified={null} />);
    const pre = screen.getByTestId("impl-card-pseudocode");
    expect(pre.tagName).toBe("PRE");
    expect(pre.textContent).toBe("for each order:\n  read(order)\n  write(markdown(order))");
    expect(pre.textContent?.split("\n")).toHaveLength(3);
  });

  it("does not render HTML found inside the card fields", () => {
    const hostile = approved({
      structured: {
        [IMPLEMENTATION_CARD_KEY]: card({
          summary: "<img src=x onerror=alert(1)>",
          pseudocode: "<script>alert(1)</script>",
        }),
      },
    });
    const { container } = render(<ImplementationCard approved={hostile} verified={null} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("impl-card-summary").textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("renders no anchors at all when no link builder is given", () => {
    const { container } = render(<ImplementationCard approved={approved()} verified={verified()} />);
    expect(container.querySelectorAll("a")).toHaveLength(0);
  });

  it("renders internal links when a builder is given", () => {
    render(
      <ImplementationCard
        approved={approved()}
        verified={verified()}
        links={{
          document: ({ documentId, rev }) => `/projects/p/documents/${documentId}?rev=${rev}`,
          workOrder: ({ workOrderId }) => `/projects/p/work-orders/${workOrderId}`,
        }}
      />,
    );
    const docLink = screen.getByTestId("impl-card-plan-document-link") as HTMLAnchorElement;
    expect(docLink.getAttribute("href")).toBe(
      "/projects/p/documents/22222222-2222-4222-8222-222222222222?rev=3",
    );
    const orderLink = screen.getByTestId("impl-card-work-order-link") as HTMLAnchorElement;
    expect(orderLink.getAttribute("href")).toBe("/projects/p/work-orders/44444444-4444-4444-8444-444444444444");
  });

  it("drops a link builder that returns another site", () => {
    render(
      <ImplementationCard
        approved={approved()}
        verified={verified()}
        links={{ document: () => "//evil.example/x", workOrder: () => "https://evil.example/y" }}
      />,
    );
    expect(screen.queryByTestId("impl-card-plan-document-link")?.tagName).toBe("SPAN");
    expect(screen.queryByTestId("impl-card-work-order-link")?.tagName).toBe("SPAN");
  });

  it("marks each planned path in place", () => {
    render(<ImplementationCard approved={approved()} verified={verified()} />);
    const rows = screen.getAllByTestId("impl-card-planned-path");
    expect(rows).toHaveLength(2);
    const statuses = rows.map((row) => ({ path: row.dataset.path, status: row.dataset.status }));
    expect(statuses).toEqual([
      { path: "apps/api/src/export/orders.ts", status: "delivered" },
      { path: "apps/api/src/export/render.ts", status: "missing" },
    ]);
    const missingRow = rows[1]!;
    expect(within(missingRow).getByTestId("impl-card-path-status").textContent).toBe("未执行");
  });

  it("shows the headline with the delivery counts", () => {
    render(<ImplementationCard approved={approved()} verified={verified()} />);
    expect(screen.getByTestId("impl-card-headline").textContent).toBe("1/2 个计划文件已交付，1 个未执行");
  });

  it("shows the unplanned change in its own block", () => {
    render(
      <ImplementationCard
        approved={approved()}
        verified={verified({
          sources: [
            source({
              evidence: evidence({
                observedPaths: ["apps/api/src/export/extra.ts"],
                paths: {
                  planned: ["apps/api/src/export/orders.ts"],
                  actual: ["apps/api/src/export/extra.ts"],
                  matched: [],
                  missing: ["apps/api/src/export/orders.ts"],
                  unplanned: ["apps/api/src/export/extra.ts"],
                },
              }),
            }),
          ],
        })}
      />,
    );
    expect(screen.getByTestId("impl-card-unplanned").textContent).toContain("apps/api/src/export/extra.ts");
  });

  it("renders the empty-plan sentence when there is no approved plan", () => {
    render(<ImplementationCard approved={null} verified={null} />);
    expect(screen.getByTestId("impl-card-plan-empty").textContent).toBe(NO_APPROVED_TEXT);
  });
});
