/**
 * Editing a document draft: Markdown body, structured fields, a preview, and
 * the revision the editor started from.
 *
 * The four rules this form exists to get right:
 *
 * 1. **The first save creates, every later save appends.** Before the server has
 *    given us a document id there is nothing to revise, so the first save is a
 *    `POST /documents`; once it answers, the caller replaces the route with the
 *    real document and every save carries `expectedVersion`.
 * 2. **A retry after a dropped response must not create a second document.** The
 *    command key is minted once and only rotated *after* a successful save. A
 *    timeout therefore replays the same key, and the server's receipt returns
 *    the document that the lost response was about.
 * 3. **A 409 never overwrites anything.** The local draft stays exactly as typed;
 *    the editor says which revision the server has and offers to compare. Losing
 *    someone's paragraph to a silent reload is the failure mode this test file
 *    spends most of its budget on.
 * 4. **Unsaved text survives the page.** If a newer revision of the same document
 *    arrives while the draft is dirty, the draft is kept and the newer revision is
 *    offered as something to load on purpose.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";

import { ApiRequestError, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

export const DOCUMENT_TITLE_MAX = 200;
export const DOCUMENT_BODY_MAX_BYTES = 256 * 1024;
export const DOCUMENT_HEADING_MAX_DEPTH = 4;
export const DOCUMENT_KINDS = [
  "requirement",
  "plan",
  "acceptance_report",
  "overview",
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export const DOCUMENT_SCOPES = ["feature", "project"] as const;
export type DocumentScope = (typeof DOCUMENT_SCOPES)[number];

export const DOCUMENT_KIND_LABELS: Readonly<Record<DocumentKind, string>> = {
  requirement: "需求",
  plan: "实施方案",
  acceptance_report: "验收报告",
  overview: "项目概览",
};

export interface EditableDocument {
  id: string;
  scope: DocumentScope;
  kind: DocumentKind;
  featureId: string | null;
  title: string;
  /** The revision a save must be based on. `0` for a document that does not exist yet. */
  currentRev: number;
  body: string;
  structured: Record<string, unknown>;
}

export interface DocumentDraft {
  title: string;
  body: string;
  /** Structured fields, held as JSON text: the shape is per-kind, not generic. */
  structuredText: string;
}

export interface DocumentFieldErrors {
  title: string | null;
  body: string | null;
  structured: string | null;
}

export const NO_DOCUMENT_ERRORS: DocumentFieldErrors = {
  title: null,
  body: null,
  structured: null,
};

export type DocumentSaveInput =
  | {
      mode: "create";
      scope: DocumentScope;
      kind: DocumentKind;
      featureId: string | null;
      title: string;
      body: string;
      structured: Record<string, unknown>;
      commandKey: string;
    }
  | {
      mode: "revision";
      documentId: string;
      expectedVersion: number;
      body: string;
      structured: Record<string, unknown>;
      commandKey: string;
    };

export type DocumentSaver = (input: DocumentSaveInput) => Promise<EditableDocument>;

export interface DocumentEditorProps {
  /** `null` for a document that has not been created yet. */
  document: EditableDocument | null;
  /** Used for the create request when `document` is null. */
  scope?: DocumentScope;
  kind?: DocumentKind;
  featureId?: string | null;
  save: DocumentSaver;
  canEdit: boolean;
  /** Called with the newly created document so the caller can replace the route. */
  onCreated?: (document: EditableDocument) => void;
  /** Called when the user asked to compare against the server's revision. */
  onCompareRemote?: (documentId: string, remoteRev: number) => void;
  /** Called when the user asked for the newest revision of the document. */
  onReload?: (documentId: string) => void;
  onSaved?: (document: EditableDocument) => void;
  /** Injected so a test can prove the list/detail caches are refreshed. */
  queryClient?: QueryClient;
  invalidateKeys?: readonly (readonly unknown[])[];
}

export function emptyDraft(): DocumentDraft {
  return { title: "", body: "", structuredText: "{}" };
}

export function draftFromDocument(document: EditableDocument): DocumentDraft {
  return {
    title: document.title,
    body: document.body,
    structuredText: JSON.stringify(document.structured ?? {}, null, 2),
  };
}

export function validateDocumentTitle(raw: string): string | null {
  const title = raw.trim();
  if (title.length > DOCUMENT_TITLE_MAX) return `标题不能超过 ${DOCUMENT_TITLE_MAX} 个字符。`;
  return null;
}

export function utf8Bytes(text: string): number {
  // TextEncoder is cheaper and more faithful than counting code units: an
  // emoji is one code unit pair but four bytes, and the server counts bytes.
  return new TextEncoder().encode(text).length;
}

export function validateDocumentBody(raw: string): string | null {
  const bytes = utf8Bytes(raw);
  if (bytes > DOCUMENT_BODY_MAX_BYTES) {
    return `正文不能超过 ${DOCUMENT_BODY_MAX_BYTES} 字节（当前 ${bytes} 字节）。`;
  }
  if (raw.trim() === "") return "正文不能为空。";
  const deepest = deepestHeading(raw);
  if (deepest > DOCUMENT_HEADING_MAX_DEPTH) {
    return `标题最多 ${DOCUMENT_HEADING_MAX_DEPTH} 级（发现 ${deepest} 级）；更细的层级请放进结构化字段。`;
  }
  return null;
}

/** Heading depth outside fenced code blocks; `0` when there is no heading. */
export function deepestHeading(body: string): number {
  let inFence = false;
  let deepest = 0;
  for (const line of body.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+\S/.exec(line);
    if (match !== null) deepest = Math.max(deepest, match[1]!.length);
  }
  return deepest;
}

export function parseStructured(text: string): { value: Record<string, unknown>; error: string | null } {
  if (text.trim() === "") return { value: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return { value: {}, error: `结构化字段不是合法 JSON：${(cause as Error).message}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { value: {}, error: "结构化字段必须是 JSON 对象（用 { } 包起来）。" };
  }
  return { value: parsed as Record<string, unknown>, error: null };
}

export function validateDocumentDraft(draft: DocumentDraft): DocumentFieldErrors {
  const structured = parseStructured(draft.structuredText);
  return {
    title: validateDocumentTitle(draft.title),
    body: validateDocumentBody(draft.body),
    structured: structured.error,
  };
}

export function hasDocumentErrors(errors: DocumentFieldErrors): boolean {
  return errors.title !== null || errors.body !== null || errors.structured !== null;
}

export interface DocumentFailure {
  message: string;
  field: keyof DocumentFieldErrors | null;
  /** The save lost a race: the server has a newer revision. */
  stale: boolean;
  /** Revision the server reported, when it said. */
  remoteRev: number | null;
  /** Safe to retry with the same command key. */
  retryable: boolean;
}

export function classifyDocumentFailure(error: unknown): DocumentFailure {
  if (!isApiRequestError(error)) {
    return {
      message: toDisplayMessage(error),
      field: null,
      stale: false,
      remoteRev: null,
      retryable: false,
    };
  }

  if (error.code === "STALE_VERSION") {
    const details = error.details as { currentRev?: unknown; currentVersion?: unknown } | null;
    const reported = details?.currentRev ?? details?.currentVersion;
    const remoteRev = typeof reported === "number" ? reported : null;
    return {
      message:
        remoteRev === null
          ? "这份文档在你编辑期间已被修改。你的输入保留在这里，请先比较远端修订。"
          : `这份文档在你编辑期间已更新到第 ${remoteRev} 版。你的输入保留在这里，请先比较远端修订。`,
      field: null,
      stale: true,
      remoteRev,
      retryable: false,
    };
  }

  if (error.code === "IDEMPOTENCY_MISMATCH") {
    return {
      message:
        "这次保存的内容与你上次超时提交的内容不同，服务器拒绝把它当成同一次操作。请刷新确认已保存的版本，再决定要不要重新提交。",
      field: null,
      stale: false,
      remoteRev: null,
      retryable: false,
    };
  }

  const field = readField(error.details);
  return {
    message: toDisplayMessage(error),
    field,
    stale: false,
    remoteRev: null,
    retryable: error.retryable,
  };
}

function readField(details: unknown): keyof DocumentFieldErrors | null {
  if (details === null || typeof details !== "object") return null;
  const raw = (details as { field?: unknown }).field;
  if (raw === "title" || raw === "body" || raw === "structured") return raw;
  return null;
}

export function newCommandKey(): string {
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto !== undefined && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- preview ---------------------------------------------------------------

export type PreviewBlock =
  | { kind: "heading"; depth: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "code"; text: string };

/**
 * A deliberately small Markdown reader: headings, lists, fenced code, paragraphs.
 *
 * It returns a list of blocks rather than an HTML string, so the preview cannot
 * be a script-injection point even when the document body contains `<script>`.
 * Emphasis and links are left unrendered on purpose — a half-supported inline
 * syntax that silently drops `**` is worse than showing the source.
 */
export function parseMarkdown(body: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = [];
  const lines = body.split("\n");
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  const flushList = () => {
    if (list.length > 0) blocks.push({ kind: "list", items: [...list] });
    list = [];
  };

  for (const line of lines) {
    if (code !== null) {
      if (/^\s*(?:```|~~~)\s*$/.test(line)) {
        blocks.push({ kind: "code", text: code.join("\n") });
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^\s*(?:```|~~~)/.test(line)) {
      flushParagraph();
      flushList();
      code = [];
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      flushParagraph();
      flushList();
      blocks.push({ kind: "heading", depth: heading[1]!.length, text: heading[2]!.trim() });
      continue;
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item !== null) {
      flushParagraph();
      list.push(item[1]!.trim());
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }

  if (code !== null) blocks.push({ kind: "code", text: code.join("\n") });
  flushParagraph();
  flushList();
  return blocks;
}

function PreviewView({ body }: { body: string }) {
  const blocks = useMemo(() => parseMarkdown(body), [body]);
  if (blocks.length === 0) {
    return <p className="document-preview-empty">还没有正文。</p>;
  }
  return (
    <div className="document-preview" data-testid="document-preview">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          const Tag = `h${Math.min(block.depth + 1, 6)}` as "h2" | "h3" | "h4" | "h5" | "h6";
          return <Tag key={index}>{block.text}</Tag>;
        }
        if (block.kind === "list") {
          return (
            <ul key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{item}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === "code") {
          return (
            <pre key={index}>
              <code>{block.text}</code>
            </pre>
          );
        }
        return <p key={index}>{block.text}</p>;
      })}
    </div>
  );
}

// --- editor ----------------------------------------------------------------

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error: string | null;
  children: (props: {
    id: string;
    name: string;
    "aria-invalid": boolean;
    "aria-describedby": string;
  }) => ReactElement;
}

function Field({ id, label, hint, error, children }: FieldProps) {
  const describedBy = [hint === undefined ? null : `${id}-hint`, error === null ? null : `${id}-error`]
    .filter((value): value is string => value !== null)
    .join(" ");
  return (
    <div className={`document-field${error === null ? "" : " is-invalid"}`}>
      <label htmlFor={id}>{label}</label>
      {children({ id, name: id, "aria-invalid": error !== null, "aria-describedby": describedBy })}
      {hint === undefined ? null : (
        <p className="document-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error === null ? null : (
        <p className="document-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function DocumentEditor({
  document,
  save,
  canEdit,
  scope = "feature",
  kind = "requirement",
  featureId = null,
  onCreated,
  onCompareRemote,
  onReload,
  onSaved,
  queryClient,
  invalidateKeys = [],
}: DocumentEditorProps) {
  const creating = document === null;
  const [draft, setDraft] = useState<DocumentDraft>(() =>
    document === null ? emptyDraft() : draftFromDocument(document),
  );
  const [errors, setErrors] = useState<DocumentFieldErrors>(NO_DOCUMENT_ERRORS);
  const [failure, setFailure] = useState<DocumentFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [dirty, setDirty] = useState(false);
  const [incoming, setIncoming] = useState<EditableDocument | null>(null);
  const [saved, setSaved] = useState<EditableDocument | null>(document);

  // The key survives a failed attempt so that retrying replays instead of
  // creating a second document (create) or a second revision (save).
  const commandKey = useRef(newCommandKey());
  const seenRev = useRef<number | null>(document === null ? null : document.currentRev);

  useEffect(() => {
    if (document === null) return;
    if (seenRev.current === document.currentRev) return;
    if (dirty) {
      // Never clobber what the user is typing; offer the newer revision instead.
      setIncoming(document);
      return;
    }
    seenRev.current = document.currentRev;
    setSaved(document);
    setDraft(draftFromDocument(document));
  }, [document, dirty]);

  const current = saved ?? document;
  const conflictingRev = failure?.stale === true ? failure.remoteRev : null;

  const update = <K extends keyof DocumentDraft>(key: K, value: DocumentDraft[K]) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => ({ ...previous, [key === "structuredText" ? "structured" : key]: null }));
    setDirty(true);
  };

  const submit = async () => {
    if (!canEdit || failure?.stale === true) return;
    const next = validateDocumentDraft(draft);
    setErrors(next);
    if (hasDocumentErrors(next)) {
      setTab("edit");
      return;
    }
    const structured = parseStructured(draft.structuredText).value;

    setSaving(true);
    setFailure(null);
    try {
      const input: DocumentSaveInput =
        current === null
          ? {
              mode: "create",
              scope,
              kind,
              featureId,
              title: draft.title.trim(),
              body: draft.body,
              structured,
              commandKey: commandKey.current,
            }
          : {
              mode: "revision",
              documentId: current.id,
              expectedVersion: current.currentRev,
              body: draft.body,
              structured,
              commandKey: commandKey.current,
            };
      const result = await save(input);
      // Only a success rotates the key: a retry of this very save must replay.
      commandKey.current = newCommandKey();
      seenRev.current = result.currentRev;
      setSaved(result);
      setDirty(false);
      setIncoming(null);
      setDraft(draftFromDocument(result));
      for (const key of invalidateKeys) {
        void queryClient?.invalidateQueries({ queryKey: key as unknown[] });
      }
      if (creating) onCreated?.(result);
      onSaved?.(result);
    } catch (error) {
      const classified = classifyDocumentFailure(error);
      setFailure(classified);
      if (classified.field !== null && !classified.stale) {
        setErrors((previous) => ({
          ...previous,
          [classified.field as keyof DocumentFieldErrors]: classified.message,
        }));
      }
      // The draft is left exactly as typed — that is the whole point.
    } finally {
      setSaving(false);
    }
  };

  const loadIncoming = () => {
    if (incoming === null) return;
    seenRev.current = incoming.currentRev;
    setSaved(incoming);
    setDraft(draftFromDocument(incoming));
    setIncoming(null);
    setFailure(null);
    setDirty(false);
  };

  if (!canEdit && current === null) {
    return (
      <section className="document-editor" aria-labelledby="document-editor-heading">
        <h2 id="document-editor-heading">文档</h2>
        <p className="document-gate" data-testid="document-editor-gate">
          你的项目角色不能编辑文档。
        </p>
      </section>
    );
  }

  return (
    <section className="document-editor" aria-labelledby="document-editor-heading" data-testid="document-editor">
      <h2 id="document-editor-heading">{creating ? `新建${DOCUMENT_KIND_LABELS[kind]}` : "编辑文档"}</h2>
      <p className="document-meta" data-testid="document-editor-meta">
        {current === null
          ? "首次保存后才有文档编号"
          : `文档 ${current.id} · 第 ${current.currentRev} 版`}
        {dirty ? " · 有未保存的修改" : ""}
        {canEdit ? null : "（只读）"}
      </p>

      {failure === null ? null : (
        <p className="document-failure" data-testid="document-editor-failure" role="alert">
          {failure.message}
        </p>
      )}

      {conflictingRev !== null && current !== null ? (
        <div className="document-conflict" data-testid="document-conflict">
          <p>你基于第 {current.currentRev} 版编辑，服务器已经是第 {conflictingRev} 版。</p>
          <button
            type="button"
            onClick={() => onCompareRemote?.(current.id, conflictingRev)}
            data-testid="document-compare"
          >
            比较远端修订
          </button>
          {onReload === undefined ? null : (
            <button type="button" onClick={() => onReload(current.id)} data-testid="document-reload">
              放弃我的修改，载入远端
            </button>
          )}
        </div>
      ) : null}

      {incoming === null ? null : (
        <div className="document-incoming" data-testid="document-incoming">
          <p>服务器上有更新的第 {incoming.currentRev} 版；你未保存的内容仍然保留在这里。</p>
          <button type="button" onClick={loadIncoming} data-testid="document-load-incoming">
            载入远端版本
          </button>
        </div>
      )}

      <div className="document-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "edit"}
          data-testid="document-tab-edit"
          onClick={() => setTab("edit")}
        >
          编辑
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "preview"}
          data-testid="document-tab-preview"
          onClick={() => setTab("preview")}
        >
          预览
        </button>
      </div>

      {tab === "preview" ? (
        <PreviewView body={draft.body} />
      ) : (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field id="title" label="标题" hint={`最多 ${DOCUMENT_TITLE_MAX} 个字符。`} error={errors.title}>
            {(props) => (
              <input
                {...props}
                type="text"
                value={draft.title}
                readOnly={!canEdit}
                onChange={(event) => update("title", event.target.value)}
              />
            )}
          </Field>

          <Field
            id="body"
            label="正文（Markdown）"
            hint={`支持标题（最多 ${DOCUMENT_HEADING_MAX_DEPTH} 级）、列表、代码块；最多 ${DOCUMENT_BODY_MAX_BYTES} 字节。`}
            error={errors.body}
          >
            {(props) => (
              <textarea
                {...props}
                rows={16}
                value={draft.body}
                readOnly={!canEdit}
                onChange={(event) => update("body", event.target.value)}
              />
            )}
          </Field>

          <Field
            id="structured"
            label="结构化字段（JSON）"
            hint="验收标准、实现卡等都放在这里；留空表示 {}。"
            error={errors.structured}
          >
            {(props) => (
              <textarea
                {...props}
                rows={8}
                value={draft.structuredText}
                readOnly={!canEdit}
                onChange={(event) => update("structuredText", event.target.value)}
              />
            )}
          </Field>

          {canEdit ? (
            <div className="document-actions">
              <button type="submit" disabled={saving} data-testid="document-save">
                {saving ? "正在保存…" : creating ? "创建文档" : "保存修订"}
              </button>
            </div>
          ) : null}
        </form>
      )}
    </section>
  );
}

export function createDocumentEditorRoute(
  options: DocumentEditorProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const { path = "/documents/:documentId/edit", label = "文档", order = 7, ...props } = options;
  return { path, label, order, element: <DocumentEditor {...props} /> };
}

/** Convenience guard so a caller can rethrow non-API errors rather than swallow them. */
export function isDocumentConflict(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === "STALE_VERSION";
}
