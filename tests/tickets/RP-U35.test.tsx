// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  EMPTY_SUBMISSION,
  HUMAN_SUBMIT_PERMISSION,
  KIND_LABELS,
  MAX_EVIDENCE_REFS,
  MAX_SUBMIT_SUMMARY_LENGTH,
  NON_VALIDATION_KINDS,
  ROW_STATUS_LABELS,
  SUBMITTABLE_STATES,
  SUBMITTED_STATE,
  UPLOADABLE_KINDS,
  HumanSubmitForm,
  classifySubmitFailure,
  classifyUploadFailure,
  collectEvidence,
  createHumanArtifactUploader,
  createHumanSubmitTransport,
  formatSubmittedAt,
  mintCommandKey,
  normaliseKind,
  parseEvidenceIds,
  pickFiles,
  readyToSubmit,
  refusalSentence,
  sha256Hex,
  submitAvailability,
  submittedNotice,
  toBase64,
  validateEvidenceIds,
  type HumanArtifactUploader,
  type HumanSubmitResponse,
  type HumanSubmitTransport,
  type PickedFile,
  type SubmittableOrder,
  type UploadRow,
} from "@rotaryphone/web/work-orders/human-submit-form";
import { ApiRequestError } from "@rotaryphone/web/http";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ORDER_ID = "22222222-2222-4222-8222-222222222222";
const ARTIFACT_ONE = "33333333-3333-4333-8333-333333333333";
const ARTIFACT_TWO = "44444444-4444-4444-8444-444444444444";
const ARTIFACT_THREE = "55555555-5555-4555-8555-555555555555";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function order(overrides: Partial<SubmittableOrder> = {}): SubmittableOrder {
  return { id: ORDER_ID, mode: "manual", state: "running", version: 4, key: "WO-007", ...overrides };
}

function row(overrides: Partial<UploadRow> = {}): UploadRow {
  return {
    rowId: "row-1",
    filename: "shot.png",
    kind: "screenshot",
    bytes: 12,
    status: "ready",
    artifactId: ARTIFACT_ONE,
    sha256: "a".repeat(64),
    error: null,
    retryable: false,
    ...overrides,
  };
}

function picked(name: string, text = "hello"): PickedFile {
  return { filename: name, kind: "attachment", bytes: new TextEncoder().encode(text) };
}

function submission(overrides: Partial<HumanSubmitResponse["submission"]> = {}): HumanSubmitResponse {
  return {
    submission: {
      submissionId: "66666666-6666-4666-8666-666666666666",
      workOrderId: ORDER_ID,
      summary: "做完了",
      evidenceRefs: [ARTIFACT_ONE],
      evidenceHash: "b".repeat(64),
      submittedBy: "bob@example.test",
      submittedAt: "2026-11-30T02:00:00.000Z",
      fromState: "running",
      toState: "review",
      ...overrides,
    },
    duplicate: false,
    replayed: false,
  };
}

function apiError(code: string, status: number, kind: string, message = "服务端说的", details?: unknown): ApiRequestError {
  return new ApiRequestError({
    code: code as never,
    status,
    kind: kind as never,
    message,
    details,
    retryable: status >= 500,
  });
}

/** A transport that records what it was asked to send. */
function memoryTransport(): {
  submit: HumanSubmitTransport;
  calls: Array<Parameters<HumanSubmitTransport>[0]>;
} {
  const calls: Array<Parameters<HumanSubmitTransport>[0]> = [];
  return {
    calls,
    submit: async (request: Parameters<HumanSubmitTransport>[0]) => {
      calls.push(request);
      return submission({ evidenceRefs: [...request.evidenceRefs], summary: request.summary });
    },
  };
}

/** An uploader that succeeds, or fails for filenames listed in `fail`. */
function memoryUploader(fail: ReadonlySet<string> = new Set()): {
  upload: HumanArtifactUploader;
  calls: Array<Parameters<HumanArtifactUploader>[0]>;
} {
  const calls: Array<Parameters<HumanArtifactUploader>[0]> = [];
  let counter = 0;
  return {
    calls,
    upload: async (request: Parameters<HumanArtifactUploader>[0]) => {
      calls.push(request);
      if (fail.has(request.filename)) {
        throw apiError("INTERNAL", 503, "server", "存储暂时不可用");
      }
      counter += 1;
      const artifactId = counter === 1 ? ARTIFACT_ONE : counter === 2 ? ARTIFACT_TWO : ARTIFACT_THREE;
      return { artifactId, sha256: request.sha256, state: "ready", duplicate: false };
    },
  };
}

// --------------------------------------------------------------------------
// What the form is allowed to do
// --------------------------------------------------------------------------

describe("submittability", () => {
  it("accepts a running manual order from someone who may submit", () => {
    expect(submitAvailability(order(), true)).toEqual({ submittable: true, reason: null, forbidden: false });
  });

  it("names the capability when the reader may only look", () => {
    const availability = submitAvailability(order(), false);
    expect(availability.submittable).toBe(false);
    expect(availability.forbidden).toBe(true);
    expect(availability.reason).toContain(HUMAN_SUBMIT_PERMISSION);
  });

  it("sends agent orders to the run's own closure instead", () => {
    const availability = submitAvailability(order({ mode: "agent" }), true);
    expect(availability.submittable).toBe(false);
    expect(availability.reason).toContain("运行自己结单");
  });

  it("says an order already in review needs nothing more", () => {
    const availability = submitAvailability(order({ state: "review" }), true);
    expect(availability.submittable).toBe(false);
    expect(availability.reason).toContain("审核中");
  });

  it("says a ready order has not started yet", () => {
    const availability = submitAvailability(order({ state: "ready" }), true);
    expect(availability.submittable).toBe(false);
    expect(availability.reason).toContain("还没有开始");
  });

  it("keeps the vocabulary in step with the server", () => {
    expect(SUBMITTABLE_STATES).toEqual(["running"]);
    expect(SUBMITTED_STATE).toBe("review");
    expect(MAX_SUBMIT_SUMMARY_LENGTH).toBe(500);
    expect(MAX_EVIDENCE_REFS).toBe(12);
  });

  it("never offers test-output for upload", () => {
    // A person's transcript is not an independent test record; the option must
    // not exist, and an unknown kind must not sneak past as one.
    expect(UPLOADABLE_KINDS).not.toContain("test-output");
    expect(UPLOADABLE_KINDS).toEqual(["attachment", "screenshot", "log", "report"]);
    expect(normaliseKind("test-output")).toBe("attachment");
    expect(normaliseKind("screenshot")).toBe("screenshot");
    expect(KIND_LABELS.testOutput).toBeUndefined();
  });

  it("keeps the server's non-validation list", () => {
    expect(NON_VALIDATION_KINDS).toEqual(["test-output"]);
  });
});

// --------------------------------------------------------------------------
// Evidence bookkeeping
// --------------------------------------------------------------------------

describe("evidence ids typed by hand", () => {
  it("splits on any separator a person might type", () => {
    expect(parseEvidenceIds("a, b;c\n d，e；f ")).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("returns nothing for a blank box", () => {
    expect(parseEvidenceIds("   ")).toEqual([]);
  });

  it("rejects ids that are not uuids before sending them", () => {
    const problems = validateEvidenceIds(["not-a-uuid"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("UUID");
  });

  it("says when the same id was written twice", () => {
    const problems = validateEvidenceIds([ARTIFACT_ONE, ARTIFACT_ONE.toUpperCase()]);
    expect(problems.some((problem: string) => problem.includes("不止一次"))).toBe(true);
  });

  it("accepts well-formed ids without complaint", () => {
    expect(validateEvidenceIds([ARTIFACT_ONE, ARTIFACT_TWO])).toEqual([]);
  });
});

describe("collecting what will be sent", () => {
  it("puts uploaded rows first and drops duplicates", () => {
    const evidence = collectEvidence([row()], [ARTIFACT_ONE, ARTIFACT_TWO]);
    expect(evidence).toEqual([ARTIFACT_ONE, ARTIFACT_TWO]);
  });

  it("ignores rows that are not ready", () => {
    const evidence = collectEvidence(
      [row(), row({ rowId: "row-2", status: "failed", artifactId: null })],
      [],
    );
    expect(evidence).toEqual([ARTIFACT_ONE]);
  });

  it("ignores a ready row with no id", () => {
    expect(collectEvidence([row({ artifactId: null })], [])).toEqual([]);
  });
});

describe("readiness", () => {
  it("asks for a summary", () => {
    const check = readyToSubmit([row()], { summary: "   ", manualRefs: "" });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain("交付说明");
  });

  it("refuses an over-long summary with the count", () => {
    const check = readyToSubmit([row()], { summary: "字".repeat(MAX_SUBMIT_SUMMARY_LENGTH + 1), manualRefs: "" });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain(String(MAX_SUBMIT_SUMMARY_LENGTH));
  });

  it("asks for at least one piece of evidence", () => {
    const check = readyToSubmit([], { summary: "做完了", manualRefs: "" });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain("至少附一件证据");
  });

  it("will not submit over a failed file", () => {
    // Filing a claim while a file the person meant to attach is missing is the
    // one thing RP-W12 refuses outright; the form refuses it first, in the same
    // spirit and with the filename named.
    const check = readyToSubmit([row(), row({ rowId: "row-2", filename: "log.txt", status: "failed" })], {
      summary: "做完了",
      manualRefs: "",
    });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain("log.txt");
  });

  it("waits for an upload still in flight", () => {
    const check = readyToSubmit([row({ status: "uploading" })], { summary: "做完了", manualRefs: "" });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain("上传");
  });

  it("is satisfied by a typed id alone", () => {
    const check = readyToSubmit([], { summary: "做完了", manualRefs: ARTIFACT_TWO });
    expect(check.ok).toBe(true);
  });

  it("counts the cap across both sources", () => {
    const rows = Array.from({ length: MAX_EVIDENCE_REFS }, (_, index) =>
      row({ rowId: `row-${String(index)}`, artifactId: `77777777-7777-4777-8777-${String(index).padStart(12, "0")}` }),
    );
    const check = readyToSubmit([...rows], { summary: "做完了", manualRefs: ARTIFACT_TWO });
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toContain(String(MAX_EVIDENCE_REFS));
  });

  it("drops the draft helper's defaults", () => {
    expect(EMPTY_SUBMISSION).toEqual({ summary: "", manualRefs: "" });
  });
});

// --------------------------------------------------------------------------
// Failures
// --------------------------------------------------------------------------

describe("submission failures", () => {
  it("keeps the draft and asks for a retry on a timeout", () => {
    const failure = classifySubmitFailure(apiError("INTERNAL", 0, "timeout"));
    expect(failure.retryable).toBe(true);
    expect(failure.reloadRequired).toBe(true);
    expect(failure.message).toContain("不确定");
  });

  it("treats a stale version as a reload, not a retry", () => {
    const failure = classifySubmitFailure(apiError("STALE_VERSION", 409, "conflict", "工单已被修改"));
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
  });

  it("passes the server's conflict sentence through", () => {
    const failure = classifySubmitFailure(
      apiError("CONFLICT", 409, "conflict", "工单当前处于 review，只有进行中的人工作业才能提交审核"),
    );
    expect(failure.kind).toBe("conflict");
    expect(failure.message).toContain("review");
  });

  it("points at the evidence that was refused", () => {
    const failure = classifySubmitFailure(
      apiError("VALIDATION_FAILED", 422, "invalid", "第 2 条证据属于别的项目", {
        field: "evidenceRefs",
        index: 1,
        refusal: "cross-project-evidence",
      }),
    );
    expect(failure.evidenceIndex).toBe(1);
    expect(failure.refusal).toBe("cross-project-evidence");
    expect(refusalSentence(failure.refusal)).toContain("别的项目");
  });

  it("explains every refusal code the server can send", () => {
    const codes = [
      "no-evidence",
      "unknown-evidence",
      "cross-project-evidence",
      "evidence-not-ready",
      "evidence-not-a-dependency",
      "human-test-output",
      "not-a-manual-order",
      "never-published",
      "order-not-running",
      "not-a-human",
    ];
    const sentences = codes.map((code) => refusalSentence(code));
    expect(sentences.every((sentence) => typeof sentence === "string" && sentence !== "")).toBe(true);
    expect(new Set(sentences).size).toBe(codes.length);
  });

  it("invents nothing for an unknown refusal code", () => {
    expect(refusalSentence("some-future-code")).toBeNull();
    expect(refusalSentence(null)).toBeNull();
  });

  it("does not retry an upload the server will keep refusing", () => {
    const failure = classifyUploadFailure(apiError("FORBIDDEN", 403, "forbidden", "你没有 artifact.uploadHuman 权限"));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("uploadHuman");
  });

  it("retries an upload that hit a 5xx", () => {
    const failure = classifyUploadFailure(apiError("INTERNAL", 503, "server"));
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("没有落盘");
  });
});

// --------------------------------------------------------------------------
// Notices
// --------------------------------------------------------------------------

describe("the line after a submission", () => {
  it("says submitted, not done", () => {
    const notice = submittedNotice(submission(), "bob@example.test");
    expect(notice).toContain("已提交审核");
    expect(notice).toContain("bob@example.test");
    expect(notice).toContain("不代表通过");
    expect(notice.includes("已完成")).toBe(false);
  });

  it("says a replay added no second candidate", () => {
    const notice = submittedNotice({ ...submission(), replayed: true }, "你");
    expect(notice).toContain("重复回放");
    expect(notice).toContain("没有生成第二个审核候选");
  });

  it("shows the raw string rather than inventing a clock", () => {
    expect(formatSubmittedAt("not-a-date")).toBe("not-a-date");
    expect(formatSubmittedAt("")).toBe("未知时间");
    expect(formatSubmittedAt("2026-11-30T02:00:00.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("mints keys that differ", () => {
    expect(mintCommandKey()).not.toBe(mintCommandKey());
  });

  it("names every row status", () => {
    expect(Object.keys(ROW_STATUS_LABELS).sort()).toEqual(["failed", "pending", "ready", "uploading"]);
  });
});

// --------------------------------------------------------------------------
// Hashing and encoding
// --------------------------------------------------------------------------

describe("digests", () => {
  it("hashes the empty string the way sha-256 does", async () => {
    // The canonical vector: e3b0c442… is what every other tool will compute,
    // and the server compares against this value.
    expect(await sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("hashes abc correctly", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashes a longer input correctly", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("base64-encodes with padding", () => {
    expect(toBase64(new TextEncoder().encode("a"))).toBe("YQ==");
    expect(toBase64(new TextEncoder().encode("ab"))).toBe("YWI=");
    expect(toBase64(new TextEncoder().encode("abc"))).toBe("YWJj");
    expect(toBase64(new Uint8Array())).toBe("");
  });

  it("reads picked files into bytes", async () => {
    const file = new File([new TextEncoder().encode("payload")], "p.txt");
    const [read] = await pickFiles([file]);
    expect(read?.filename).toBe("p.txt");
    expect(new TextDecoder().decode(read?.bytes)).toBe("payload");
  });
});

// --------------------------------------------------------------------------
// Transports
// --------------------------------------------------------------------------

describe("transports", () => {
  it("posts the upload to the order's artifact route", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(
        JSON.stringify({ result: { artifact: { id: ARTIFACT_ONE, sha256: "a".repeat(64), state: "ready" } } }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const upload = createHumanArtifactUploader({ projectId: PROJECT_ID, workOrderId: ORDER_ID, fetch: fetchImpl });
    const response = await upload({
      workOrderId: ORDER_ID,
      kind: "screenshot",
      filename: "shot.png",
      bytes: new TextEncoder().encode("abc"),
      sha256: "a".repeat(64),
      commandKey: "k1",
    });
    expect(response.artifactId).toBe(ARTIFACT_ONE);
    expect(calls[0]?.url).toContain(`/projects/${PROJECT_ID}/work-orders/${ORDER_ID}/artifacts`);
    expect(calls[0]?.body.kind).toBe("screenshot");
    expect(calls[0]?.body.contentBase64).toBe("YWJj");
  });

  it("posts the submission to the human-submit route", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ result: submission() }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const submit = createHumanSubmitTransport({ projectId: PROJECT_ID, workOrderId: ORDER_ID, fetch: fetchImpl });
    const response = await submit({
      summary: " 做完了 ",
      evidenceRefs: [ARTIFACT_ONE],
      expectedVersion: 4,
      commandKey: "k2",
    });
    expect(response.submission.toState).toBe("review");
    expect(calls[0]?.url).toContain("/human-submit");
    expect(calls[0]?.body.summary).toBe("做完了");
    expect(calls[0]?.body.expectedVersion).toBe(4);
  });

  it("refuses to build a transport without a project uuid", () => {
    expect(() => createHumanSubmitTransport({ projectId: "nope", workOrderId: ORDER_ID })).toThrow(TypeError);
  });

  it("raises the server's refusal instead of returning a blank success", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ code: "VALIDATION_FAILED", message: "至少一件证据", details: { refusal: "no-evidence" } }), {
        status: 422,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof globalThis.fetch;

    const submit = createHumanSubmitTransport({ projectId: PROJECT_ID, workOrderId: ORDER_ID, fetch: fetchImpl });
    await expect(
      submit({ summary: "x", evidenceRefs: [], expectedVersion: 4, commandKey: "k3" }),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });
});

// --------------------------------------------------------------------------
// The screen
// --------------------------------------------------------------------------

describe("the form on screen", () => {
  it("blocks a reader without the capability and says why", () => {
    render(<HumanSubmitForm workOrder={order()} canSubmit={false} upload={memoryUploader().upload} submit={memoryTransport().submit} />);
    expect(screen.getByTestId("human-submit-refusal").textContent).toContain(HUMAN_SUBMIT_PERMISSION);
    expect(screen.queryByTestId("human-submit-form")).toBeNull();
  });

  it("does not offer the form to an agent order", () => {
    render(<HumanSubmitForm workOrder={order({ mode: "agent" })} canSubmit upload={memoryUploader().upload} submit={memoryTransport().submit} />);
    expect(screen.getByTestId("human-submit-refusal").textContent).toContain("运行自己结单");
  });

  it("keeps submit disabled until there is a summary and evidence", async () => {
    const user = userEvent.setup();
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={memoryTransport().submit} />);

    const button = screen.getByTestId("human-submit-button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    await user.type(screen.getByTestId("human-submit-summary"), "交付了排期页");
    // A summary alone is not a claim a reviewer can check.
    expect((screen.getByTestId("human-submit-button") as HTMLButtonElement).disabled).toBe(true);

    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    expect((screen.getByTestId("human-submit-button") as HTMLButtonElement).disabled).toBe(false);
  });

  it("names the offending id before sending anything", async () => {
    const user = userEvent.setup();
    const transport = memoryTransport();
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={transport.submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.type(screen.getByTestId("human-submit-manual-refs"), "not-a-uuid");
    expect(screen.getByTestId("human-submit-problems").textContent).toContain("UUID");
    expect((screen.getByTestId("human-submit-button") as HTMLButtonElement).disabled).toBe(true);
    expect(transport.calls).toHaveLength(0);
  });

  it("submits the summary and the evidence it showed", async () => {
    const user = userEvent.setup();
    const transport = memoryTransport();
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={transport.submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    expect(screen.getByTestId("human-submit-evidence-count").textContent).toContain("1 件");

    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(transport.calls).toHaveLength(1));
    expect(transport.calls[0]?.summary).toBe("做完了");
    expect(transport.calls[0]?.evidenceRefs).toEqual([ARTIFACT_TWO]);
    expect(transport.calls[0]?.expectedVersion).toBe(4);
    await waitFor(() => expect(screen.getByTestId("human-submit-accepted")).toBeTruthy());
    expect(screen.getByTestId("human-submit-accepted").textContent).toContain("不代表通过");
  });

  it("keeps the summary when the submission is stale, and offers a reload", async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    const submit = vi.fn(async () => {
      throw apiError("STALE_VERSION", 409, "conflict", "工单已被修改（当前版本 5），请刷新后重试");
    }) as unknown as HumanSubmitTransport;
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={submit} onReload={onReload} />);

    await user.type(screen.getByTestId("human-submit-summary"), "三段话的交付说明");
    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    await user.click(screen.getByTestId("human-submit-button"));

    await waitFor(() => expect(screen.getByTestId("human-submit-failure")).toBeTruthy());
    // The draft is the person's work: a race must not eat it.
    expect((screen.getByTestId("human-submit-summary") as HTMLTextAreaElement).value).toBe("三段话的交付说明");
    expect(onReload).toHaveBeenCalled();
    expect(screen.getByTestId("human-submit-reload")).toBeTruthy();
  });

  it("reuses the command key across a retry of the same content", async () => {
    const user = userEvent.setup();
    const keys: string[] = [];
    let attempt = 0;
    const submit = (async (request: Parameters<HumanSubmitTransport>[0]) => {
      keys.push(request.commandKey);
      attempt += 1;
      if (attempt === 1) throw apiError("INTERNAL", 0, "timeout");
      return submission({ evidenceRefs: [...request.evidenceRefs] });
    }) as HumanSubmitTransport;
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(keys).toHaveLength(1));
    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(keys).toHaveLength(2));
    // Same content, same key: a second key would file a second claim.
    expect(keys[1]).toBe(keys[0]);
  });

  it("mints a new key once the content changes", async () => {
    const user = userEvent.setup();
    const keys: string[] = [];
    let attempt = 0;
    const submit = (async (request: Parameters<HumanSubmitTransport>[0]) => {
      keys.push(request.commandKey);
      attempt += 1;
      if (attempt === 1) throw apiError("INTERNAL", 0, "timeout");
      return submission({ evidenceRefs: [...request.evidenceRefs] });
    }) as HumanSubmitTransport;
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(keys).toHaveLength(1));

    await user.type(screen.getByTestId("human-submit-summary"), "（补一句）");
    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(keys).toHaveLength(2));
    // Edited content is a different claim, so it must not replay the old one.
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("keeps a failed upload retryable while the summary survives", async () => {
    const user = userEvent.setup();
    const uploader = memoryUploader(new Set(["bad.png"]));
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={uploader.upload} submit={memoryTransport().submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "交付说明不会丢");
    const input = screen.getByTestId("human-submit-file") as HTMLInputElement;
    const files = [
      new File([new TextEncoder().encode("ok")], "good.log"),
      new File([new TextEncoder().encode("no")], "bad.png"),
    ];
    await user.upload(input, files);

    await waitFor(() => {
      const rows = screen.getAllByTestId("human-submit-row");
      expect(rows).toHaveLength(2);
      expect(rows[0]?.getAttribute("data-status")).toBe("ready");
      expect(rows[1]?.getAttribute("data-status")).toBe("failed");
    });
    // The summary is untouched by the failure, and the failing row carries its
    // own sentence rather than a page-level "出错了".
    expect((screen.getByTestId("human-submit-summary") as HTMLTextAreaElement).value).toBe("交付说明不会丢");
    expect(screen.getByTestId("human-submit-row-error").textContent).toContain("没有落盘");
    // A failed file blocks the submit: filing without it would hide a gap.
    expect((screen.getByTestId("human-submit-button") as HTMLButtonElement).disabled).toBe(true);

    const rowRetry = screen.getByTestId("human-submit-row-retry");
    await user.click(rowRetry);
    await waitFor(() => {
      const rows = screen.getAllByTestId("human-submit-row");
      expect(rows[1]?.getAttribute("data-status")).toBe("failed");
    });
    // Retrying only that row re-uploaded it; the good one was not sent again.
    expect(uploader.calls.filter((call) => call.filename === "good.log")).toHaveLength(1);
    expect(uploader.calls.filter((call) => call.filename === "bad.png")).toHaveLength(2);
  });

  it("drops a row the person removes", async () => {
    const user = userEvent.setup();
    const uploader = memoryUploader();
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={uploader.upload} submit={memoryTransport().submit} />);

    await user.upload(screen.getByTestId("human-submit-file") as HTMLInputElement, [
      new File([new TextEncoder().encode("x")], "a.log"),
    ]);
    await waitFor(() => expect(screen.getAllByTestId("human-submit-row")).toHaveLength(1));
    await user.click(screen.getByTestId("human-submit-row-remove"));
    await waitFor(() => expect(screen.queryAllByTestId("human-submit-row")).toHaveLength(0));
  });

  it("submits with the uploaded artifact id, not the filename", async () => {
    const user = userEvent.setup();
    const uploader = memoryUploader();
    const transport = memoryTransport();
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={uploader.upload} submit={transport.submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.upload(screen.getByTestId("human-submit-file") as HTMLInputElement, [
      new File([new TextEncoder().encode("x")], "a.log"),
    ]);
    await waitFor(() => expect(screen.getAllByTestId("human-submit-row")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("human-submit-evidence-count").textContent).toContain("1 件"));

    await user.click(screen.getByTestId("human-submit-button"));
    await waitFor(() => expect(transport.calls).toHaveLength(1));
    expect(transport.calls[0]?.evidenceRefs).toEqual([ARTIFACT_ONE]);
  });

  it("shows the server's evidence refusal next to the failure", async () => {
    const user = userEvent.setup();
    const submit = (async () => {
      throw apiError("VALIDATION_FAILED", 422, "invalid", "第 1 条证据属于别的项目，不能引用到这里", {
        field: "evidenceRefs",
        index: 0,
        refusal: "cross-project-evidence",
      });
    }) as unknown as HumanSubmitTransport;
    render(<HumanSubmitForm workOrder={order()} canSubmit upload={memoryUploader().upload} submit={submit} />);

    await user.type(screen.getByTestId("human-submit-summary"), "做完了");
    await user.type(screen.getByTestId("human-submit-manual-refs"), ARTIFACT_TWO);
    await user.click(screen.getByTestId("human-submit-button"));

    await waitFor(() => expect(screen.getByTestId("human-submit-failure")).toBeTruthy());
    expect(screen.getByTestId("human-submit-failure-refusal").textContent).toContain("别的项目");
    expect(screen.getByTestId("human-submit-failure-index").textContent).toContain("第 1 条");
    expect((screen.getByTestId("human-submit-summary") as HTMLTextAreaElement).value).toBe("做完了");
  });

  it("shows an existing submission without offering to file another", () => {
    render(
      <HumanSubmitForm
        workOrder={order({ state: "review" })}
        canSubmit
        submission={submission()}
        upload={memoryUploader().upload}
        submit={memoryTransport().submit}
      />,
    );
    expect(screen.getByTestId("human-submit-accepted").textContent).toContain("已提交审核");
    expect(screen.queryByTestId("human-submit-form")).toBeNull();
  });
});
