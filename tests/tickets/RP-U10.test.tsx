// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  DOCUMENT_BODY_MAX_BYTES,
  DOCUMENT_TITLE_MAX,
  DocumentEditor,
  classifyDocumentFailure,
  createDocumentEditorRoute,
  deepestHeading,
  draftFromDocument,
  hasDocumentErrors,
  newCommandKey,
  parseMarkdown,
  parseStructured,
  utf8Bytes,
  validateDocumentBody,
  validateDocumentDraft,
  validateDocumentTitle,
  type DocumentSaveInput,
  type DocumentSaver,
  type EditableDocument,
} from "@rotaryphone/web/documents/document-editor";
import { ApiRequestError } from "@rotaryphone/web/http";

const DOCUMENT: EditableDocument = {
  id: "doc-1",
  scope: "feature",
  kind: "requirement",
  featureId: "f-1",
  title: "登录需求",
  currentRev: 3,
  body: "# 登录\n\n用户可以用邮箱登录。",
  structured: { criteria: [] },
};

function renderEditor(overrides: {
  document?: EditableDocument | null;
  save?: DocumentSaver;
  canEdit?: boolean;
  onCreated?: (document: EditableDocument) => void;
  onCompareRemote?: (id: string, rev: number) => void;
  onReload?: (id: string) => void;
  onSaved?: (document: EditableDocument) => void;
  invalidateKeys?: readonly (readonly unknown[])[];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const save = overrides.save ?? (vi.fn(async () => DOCUMENT) as unknown as DocumentSaver);
  render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(DocumentEditor, {
        document: overrides.document === undefined ? DOCUMENT : overrides.document,
        save,
        canEdit: overrides.canEdit ?? true,
        onCreated: overrides.onCreated,
        onCompareRemote: overrides.onCompareRemote,
        onReload: overrides.onReload,
        onSaved: overrides.onSaved,
        queryClient,
        invalidateKeys: overrides.invalidateKeys,
      }),
    ),
    { wrapper },
  );
  return { save, queryClient };
}

function staleError(currentRev: number | null): ApiRequestError {
  return new ApiRequestError({
    code: "STALE_VERSION",
    status: 409,
    kind: "conflict",
    message: "文档已被修改",
    details: currentRev === null ? {} : { currentRev },
    retryable: false,
  });
}

afterEach(cleanup);

describe("draft rules", () => {
  it("measures the body in bytes rather than code units", () => {
    // "登" is one code unit but three UTF-8 bytes.
    expect(utf8Bytes("登")).toBe(3);
    expect(utf8Bytes("😀")).toBe(4);
  });

  it("refuses an over-long title", () => {
    expect(validateDocumentTitle("x".repeat(DOCUMENT_TITLE_MAX))).toBeNull();
    expect(validateDocumentTitle("x".repeat(DOCUMENT_TITLE_MAX + 1))).toContain("不能超过");
  });

  it("refuses an empty body and an over-long one", () => {
    expect(validateDocumentBody("   ")).toContain("正文不能为空");
    const big = "a".repeat(DOCUMENT_BODY_MAX_BYTES + 1);
    expect(validateDocumentBody(big)).toContain("字节");
  });

  it("counts heading depth only outside fenced code", () => {
    expect(deepestHeading("# a\n## b")).toBe(2);
    expect(deepestHeading("```\n##### not a heading\n```\n## real")).toBe(2);
    expect(deepestHeading("no headings")).toBe(0);
  });

  it("refuses headings deeper than the structural limit", () => {
    expect(validateDocumentBody("##### too deep")).toContain("最多 4 级");
    expect(validateDocumentBody("#### just fine")).toBeNull();
  });

  it("treats an empty structured field as an empty object", () => {
    expect(parseStructured("")).toEqual({ value: {}, error: null });
  });

  it("explains malformed JSON instead of throwing", () => {
    const parsed = parseStructured("{nope}");
    expect(parsed.error).toContain("不是合法 JSON");
  });

  it("refuses a non-object structured value", () => {
    expect(parseStructured("[1,2]").error).toContain("必须是 JSON 对象");
    expect(parseStructured("null").error).toContain("必须是 JSON 对象");
  });

  it("reports all draft problems at once", () => {
    const errors = validateDocumentDraft({ title: "x".repeat(500), body: "", structuredText: "{" });
    expect(hasDocumentErrors(errors)).toBe(true);
    expect(errors.title).not.toBeNull();
    expect(errors.body).not.toBeNull();
    expect(errors.structured).not.toBeNull();
  });

  it("round-trips a document into a draft", () => {
    const draft = draftFromDocument(DOCUMENT);
    expect(draft.body).toBe(DOCUMENT.body);
    expect(JSON.parse(draft.structuredText)).toEqual({ criteria: [] });
  });
});

describe("markdown preview", () => {
  it("turns headings, lists and code into blocks", () => {
    const blocks = parseMarkdown("# 标题\n\n- 一\n- 二\n\n```\ncode\n```\n\n正文段落");
    expect(blocks.some((block) => block.kind === "heading")).toBe(true);
    expect(blocks.some((block) => block.kind === "list")).toBe(true);
    expect(blocks.some((block) => block.kind === "code")).toBe(true);
    expect(blocks.some((block) => block.kind === "paragraph")).toBe(true);
  });

  it("renders raw HTML as text, never as markup", async () => {
    const user = userEvent.setup();
    renderEditor();
    // Type first: the preview tab replaces the form, so the textarea is gone afterwards.
    fireEvent.change(screen.getByLabelText("正文（Markdown）"), {
      target: { value: "<script>alert(1)</script>" },
    });
    await user.click(screen.getByTestId("document-tab-preview"));
    const preview = screen.getByTestId("document-preview");
    expect(preview.querySelector("script")).toBeNull();
    expect(preview.textContent).toContain("<script>");
  });
});

describe("saving", () => {
  it("creates when there is no document yet, then hands the id back", async () => {
    const user = userEvent.setup();
    const created = { ...DOCUMENT, id: "doc-new", currentRev: 1 };
    const save = vi.fn(async () => created) as unknown as DocumentSaver;
    const onCreated = vi.fn();
    renderEditor({ document: null, save, onCreated });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 新需求" } });
    await user.click(screen.getByTestId("document-save"));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const input = (save as unknown as { mock: { calls: [DocumentSaveInput][] } }).mock.calls[0]![0];
    expect(input.mode).toBe("create");
    expect(typeof input.commandKey).toBe("string");
    expect(onCreated).toHaveBeenCalledWith(created);
  });

  it("appends a revision with the revision the editor started from", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => ({ ...DOCUMENT, currentRev: 4 })) as unknown as DocumentSaver;
    renderEditor({ save });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 改过" } });
    await user.click(screen.getByTestId("document-save"));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const input = (save as unknown as { mock: { calls: [DocumentSaveInput][] } }).mock.calls[0]![0];
    expect(input.mode).toBe("revision");
    if (input.mode !== "revision") throw new Error("unreachable");
    expect(input.documentId).toBe("doc-1");
    expect(input.expectedVersion).toBe(3);
  });

  it("replays the same command key when a failed save is retried", async () => {
    const user = userEvent.setup();
    const save = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiRequestError({
          code: "NETWORK",
          status: 0,
          kind: "network",
          message: "网络中断",
          retryable: true,
        }),
      )
      .mockResolvedValue({ ...DOCUMENT, currentRev: 4 }) as unknown as DocumentSaver;
    renderEditor({ save });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 改过" } });
    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(screen.getByTestId("document-editor-failure")).toBeTruthy());

    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));

    const calls = (save as unknown as { mock: { calls: [DocumentSaveInput][] } }).mock.calls;
    expect(calls[0]![0].commandKey).toBe(calls[1]![0].commandKey);
  });

  it("mints a fresh key after a successful save", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => ({ ...DOCUMENT, currentRev: 4 })) as unknown as DocumentSaver;
    renderEditor({ save });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 一" } });
    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 二" } });
    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));

    const calls = (save as unknown as { mock: { calls: [DocumentSaveInput][] } }).mock.calls;
    expect(calls[0]![0].commandKey).not.toBe(calls[1]![0].commandKey);
  });

  it("refreshes the caches named by the caller after a save", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => ({ ...DOCUMENT, currentRev: 4 })) as unknown as DocumentSaver;
    const { queryClient } = renderEditor({ save, invalidateKeys: [["projects", "p-1", "documents"]] });
    const spy = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 改过" } });
    await user.click(screen.getByTestId("document-save"));

    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0]![0]).toEqual({ queryKey: ["projects", "p-1", "documents"] });
  });

  it("does not call the server when the draft is invalid", async () => {
    const user = userEvent.setup();
    const save = vi.fn() as unknown as DocumentSaver;
    renderEditor({ save });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "" } });
    await user.click(screen.getByTestId("document-save"));

    expect(save).not.toHaveBeenCalled();
    expect(screen.getByText(/正文不能为空/)).toBeTruthy();
  });
});

describe("concurrent saves", () => {
  it("keeps the typed text when another tab saved first", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => {
      throw staleError(4);
    }) as unknown as DocumentSaver;
    renderEditor({ save, onCompareRemote: vi.fn() });

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 我的修改" } });
    await user.click(screen.getByTestId("document-save"));

    await waitFor(() => expect(screen.getByTestId("document-conflict")).toBeTruthy());
    const body = screen.getByLabelText("正文（Markdown）") as HTMLTextAreaElement;
    expect(body.value).toBe("# 我的修改");
    expect(screen.getByTestId("document-editor-failure").textContent).toContain("第 4 版");
  });

  it("offers to compare instead of silently reloading", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => {
      throw staleError(4);
    }) as unknown as DocumentSaver;
    const onCompareRemote = vi.fn();
    renderEditor({ save, onCompareRemote });

    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(screen.getByTestId("document-compare")).toBeTruthy());
    await user.click(screen.getByTestId("document-compare"));

    expect(onCompareRemote).toHaveBeenCalledWith("doc-1", 4);
  });

  it("blocks further saves until the conflict is looked at", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => {
      throw staleError(4);
    }) as unknown as DocumentSaver;
    renderEditor({ save });

    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(screen.getByTestId("document-conflict")).toBeTruthy());
    await user.click(screen.getByTestId("document-save"));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("names the remote revision even when the server did not say which", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => {
      throw staleError(null);
    }) as unknown as DocumentSaver;
    renderEditor({ save });

    await user.click(screen.getByTestId("document-save"));
    await waitFor(() => expect(screen.getByTestId("document-editor-failure")).toBeTruthy());
    expect(screen.getByTestId("document-editor-failure").textContent).toContain("已被修改");
  });
});

describe("unsaved work", () => {
  it("does not clobber a dirty draft when a newer revision arrives", async () => {
    const user = userEvent.setup();
    const save = vi.fn() as unknown as DocumentSaver;
    const view = render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, { document: DOCUMENT, save, canEdit: true }),
      ),
    );

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 我正在写" } });

    view.rerender(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, {
          document: { ...DOCUMENT, currentRev: 4, body: "# 别人写的" },
          save,
          canEdit: true,
        }),
      ),
    );

    await user.click(screen.getByTestId("document-load-incoming"));
    const body = screen.getByLabelText("正文（Markdown）") as HTMLTextAreaElement;
    expect(body.value).toBe("# 别人写的");
  });

  it("shows the newer revision as something to load, not something applied", () => {
    const view = render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, {
          document: DOCUMENT,
          save: vi.fn() as unknown as DocumentSaver,
          canEdit: true,
        }),
      ),
    );

    fireEvent.change(screen.getByLabelText("正文（Markdown）"), { target: { value: "# 我正在写" } });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, {
          document: { ...DOCUMENT, currentRev: 4, body: "# 别人写的" },
          save: vi.fn() as unknown as DocumentSaver,
          canEdit: true,
        }),
      ),
    );

    expect(screen.getByTestId("document-incoming")).toBeTruthy();
    expect((screen.getByLabelText("正文（Markdown）") as HTMLTextAreaElement).value).toBe("# 我正在写");
  });

  it("follows a newer revision when the draft is clean", () => {
    const view = render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, {
          document: DOCUMENT,
          save: vi.fn() as unknown as DocumentSaver,
          canEdit: true,
        }),
      ),
    );

    view.rerender(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DocumentEditor, {
          document: { ...DOCUMENT, currentRev: 4, body: "# 别人写的" },
          save: vi.fn() as unknown as DocumentSaver,
          canEdit: true,
        }),
      ),
    );

    expect((screen.getByLabelText("正文（Markdown）") as HTMLTextAreaElement).value).toBe("# 别人写的");
  });
});

describe("failure classification", () => {
  it("marks a stale save so the caller can offer comparison", () => {
    const failure = classifyDocumentFailure(staleError(7));
    expect(failure.stale).toBe(true);
    expect(failure.remoteRev).toBe(7);
    expect(failure.message).toContain("第 7 版");
  });

  it("explains an idempotency mismatch instead of inviting a blind retry", () => {
    const failure = classifyDocumentFailure(
      new ApiRequestError({
        code: "IDEMPOTENCY_MISMATCH",
        status: 409,
        kind: "conflict",
        message: "replayed with different content",
        retryable: false,
      }),
    );
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("内容不同");
  });

  it("routes a field error to the field that caused it", () => {
    const failure = classifyDocumentFailure(
      new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "结构化字段最多嵌套 6 层",
        details: { field: "structured" },
        retryable: false,
      }),
    );
    expect(failure.field).toBe("structured");
  });
});

describe("permissions and wiring", () => {
  it("does not offer to create a document the role cannot edit", () => {
    renderEditor({ document: null, canEdit: false });
    expect(screen.getByTestId("document-editor-gate")).toBeTruthy();
    expect(screen.queryByTestId("document-save")).toBeNull();
  });

  it("mounts at a route that can be registered", () => {
    const route = createDocumentEditorRoute({ document: DOCUMENT, save: vi.fn(), canEdit: true });
    expect(route.path).toBe("/documents/:documentId/edit");
    expect(route.label).toBe("文档");
  });

  it("generates distinct command keys", () => {
    expect(newCommandKey()).not.toBe(newCommandKey());
  });
});
