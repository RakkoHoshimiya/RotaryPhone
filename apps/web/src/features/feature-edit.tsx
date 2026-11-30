/**
 * Creating or editing a feature: title, owner, milestone, parent, requirement
 * summary — plus the version the editor started from.
 *
 * Four rules that keep this form from lying to the user:
 *
 * 1. **Conflicts keep what the user typed.** A `STALE_VERSION` or a parent-cycle
 *    rejection must not clear the form. The plan asks for "保留用户输入并刷新候选"
 *    and that is exactly the split here: `draft` is never discarded on failure,
 *    but the *candidate lists* (members, milestones, possible parents) are asked
 *    to refresh so the next attempt works against current data.
 * 2. **The parent candidate list excludes the feature itself and its subtree.**
 *    The server detects cycles anyway (`RP-D02`), but offering the feature's own
 *    descendant as a parent is a trap the form can simply not set.
 * 3. **Clearing the milestone or the parent is a real edit.** `""` becomes `null`,
 *    because `null` is how the API expresses "no milestone" / "top level".
 * 4. **The number is not editable and never sent.** `FEAT-042` is assigned by the
 *    server (`MAX(number)+1` under the project row lock); the form only displays
 *    it, and shows the assigned key once the server answers.
 */
import { useState, type ReactElement } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

export const FEATURE_TITLE_MAX = 200;
export const FEATURE_SUMMARY_MAX = 2000;

export interface FeatureOption {
  id: string;
  label: string;
}

export interface FeatureMemberOption {
  memberId: string;
  role: string;
  displayName?: string | null;
}

export interface EditableFeature {
  id: string;
  /** `FEAT-042`; assigned by the server, never edited here. */
  key?: string;
  number?: number;
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string | null;
  parentId: string | null;
  /** The version this editor started from; `1` for a feature that does not exist yet. */
  version: number;
}

export interface FeatureDraft {
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string;
  parentId: string;
}

export interface FeatureFieldErrors {
  title: string | null;
  summary: string | null;
  ownerId: string | null;
  milestoneId: string | null;
  parentId: string | null;
}

export const NO_FEATURE_ERRORS: FeatureFieldErrors = {
  title: null,
  summary: null,
  ownerId: null,
  milestoneId: null,
  parentId: null,
};

export type FeatureSaveInput = {
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string | null;
  parentId: string | null;
} & ({ mode: "create" } | { mode: "update"; expectedVersion: number });

export type FeatureSaver = (input: FeatureSaveInput) => Promise<EditableFeature>;

export function draftFromFeature(feature: EditableFeature): FeatureDraft {
  return {
    title: feature.title,
    summary: feature.summary ?? "",
    ownerId: feature.ownerId,
    milestoneId: feature.milestoneId ?? "",
    parentId: feature.parentId ?? "",
  };
}

export function validateFeatureTitle(raw: string): string | null {
  const title = raw.trim();
  if (title === "") return "功能标题不能为空。";
  if (title.length > FEATURE_TITLE_MAX) return `功能标题不能超过 ${FEATURE_TITLE_MAX} 个字符。`;
  return null;
}

export function validateFeatureSummary(raw: string): string | null {
  // A list-friendly abstract, not a specification: the requirement itself goes
  // into a document (RP-D03). The cap is the server's, mirrored.
  if (raw.length > FEATURE_SUMMARY_MAX) return `需求摘要不能超过 ${FEATURE_SUMMARY_MAX} 个字符。`;
  return null;
}

export function validateFeatureOwner(raw: string, members: readonly FeatureMemberOption[]): string | null {
  if (raw === "") return "请选择功能负责人。";
  if (!members.some((member) => member.memberId === raw)) return "负责人必须是本项目的成员。";
  return null;
}

export function validateFeatureMilestone(raw: string, milestones: readonly FeatureOption[]): string | null {
  if (raw === "") return null;
  if (!milestones.some((milestone) => milestone.id === raw)) return "里程碑必须属于本项目。";
  return null;
}

/**
 * Parent candidates: everything except the feature itself and its descendants.
 *
 * `descendantsOf` walks the tree the caller already loaded. When the subtree is
 * not known (a shallow page), the server's cycle check is the backstop — this is
 * a convenience, not the guarantee.
 */
export function parentCandidates(
  all: readonly FeatureOption[],
  self: { id: string; parentId?: string | null } | null,
  childrenOf: ReadonlyMap<string, readonly string[]>,
): FeatureOption[] {
  if (self === null) return [...all];
  const excluded = new Set<string>([self.id]);
  const queue = [self.id];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of childrenOf.get(current) ?? []) {
      if (excluded.has(child)) continue;
      excluded.add(child);
      queue.push(child);
    }
  }
  return all.filter((option) => !excluded.has(option.id));
}

export function validateFeatureDraft(
  draft: FeatureDraft,
  members: readonly FeatureMemberOption[],
  milestones: readonly FeatureOption[],
): FeatureFieldErrors {
  return {
    title: validateFeatureTitle(draft.title),
    summary: validateFeatureSummary(draft.summary),
    ownerId: validateFeatureOwner(draft.ownerId, members),
    milestoneId: validateFeatureMilestone(draft.milestoneId, milestones),
    parentId: null,
  };
}

export function hasFeatureErrors(errors: FeatureFieldErrors): boolean {
  return Object.values(errors).some((value) => value !== null);
}

/** `""` → `null`; everything else is sent as typed (trimmed). */
export function toFeaturePayload(draft: FeatureDraft): {
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string | null;
  parentId: string | null;
} {
  return {
    title: draft.title.trim(),
    summary: draft.summary.trim(),
    ownerId: draft.ownerId,
    milestoneId: draft.milestoneId === "" ? null : draft.milestoneId,
    parentId: draft.parentId === "" ? null : draft.parentId,
  };
}

export interface FeatureFailure {
  stale: boolean;
  /** Fields the server blamed, already mapped to this form. */
  field: keyof FeatureFieldErrors | null;
  message: string;
  /** True when the candidate lists are probably out of date. */
  refreshCandidates: boolean;
}

const KNOWN_FEATURE_FIELDS: ReadonlyArray<keyof FeatureFieldErrors> = [
  "title",
  "summary",
  "ownerId",
  "milestoneId",
  "parentId",
];

export function classifyFeatureFailure(error: unknown): FeatureFailure {
  if (!isApiRequestError(error)) {
    return { stale: false, field: null, message: "保存失败，请稍后重试。", refreshCandidates: false };
  }
  if (error.code === "STALE_VERSION") {
    return {
      stale: true,
      field: null,
      message: "该功能已被他人修改，请重新载入后再保存。",
      refreshCandidates: true,
    };
  }
  const details = error.details as { field?: unknown } | undefined;
  const claimed =
    details !== undefined && details !== null && typeof details.field === "string"
      ? (details.field as keyof FeatureFieldErrors)
      : null;
  const field = claimed !== null && KNOWN_FEATURE_FIELDS.includes(claimed) ? claimed : null;
  return {
    stale: false,
    field,
    // A rejection about the owner, milestone or parent means the candidate list
    // the user chose from is stale, even though the draft itself is fine.
    refreshCandidates: field === "ownerId" || field === "milestoneId" || field === "parentId",
    message: toDisplayMessage(error),
  };
}

export interface FeatureEditorProps {
  /** `null` for a new feature. */
  feature: EditableFeature | null;
  members: readonly FeatureMemberOption[];
  milestones: readonly FeatureOption[];
  parents: readonly FeatureOption[];
  save: FeatureSaver;
  canEdit: boolean;
  /** Called when the caller should refetch members / milestones / parents. */
  onRefreshCandidates?: () => void;
  /** Called when a stale edit was detected and the user asked to reload. */
  onReload?: () => void;
  /** Called with the saved feature, e.g. to navigate to its detail page. */
  onSaved?: (feature: EditableFeature) => void;
  queryClient?: QueryClient;
  invalidateKeys?: readonly (readonly unknown[])[];
}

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
    <div className={`feature-field${error === null ? "" : " is-invalid"}`}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        name: id,
        "aria-invalid": error !== null,
        "aria-describedby": describedBy,
      })}
      {hint === undefined ? null : (
        <p className="feature-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error === null ? null : (
        <p className="feature-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function FeatureEditRoute({
  feature,
  members,
  milestones,
  parents,
  save,
  canEdit,
  onRefreshCandidates,
  onReload,
  onSaved,
  queryClient,
  invalidateKeys = [],
}: FeatureEditorProps) {
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;
  const creating = feature === null;

  const [draft, setDraft] = useState<FeatureDraft>(() =>
    feature === null
      ? { title: "", summary: "", ownerId: members[0]?.memberId ?? "", milestoneId: "", parentId: "" }
      : draftFromFeature(feature),
  );
  const [errors, setErrors] = useState<FeatureFieldErrors>(NO_FEATURE_ERRORS);
  const [failure, setFailure] = useState<FeatureFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [assigned, setAssigned] = useState<string | null>(feature?.key ?? null);

  const stale = failure?.stale === true;

  const update = <K extends keyof FeatureDraft>(key: K, value: FeatureDraft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: null }));
  };

  const submit = async () => {
    if (!canEdit || stale) return;
    const next = validateFeatureDraft(draft, members, milestones);
    setErrors(next);
    if (hasFeatureErrors(next)) return;

    setSaving(true);
    setFailure(null);
    try {
      const payload = toFeaturePayload(draft);
      const saved = await save(
        creating ? { mode: "create", ...payload } : { mode: "update", expectedVersion: feature.version, ...payload },
      );
      setAssigned(saved.key ?? null);
      for (const queryKey of invalidateKeys) {
        void client.invalidateQueries({ queryKey: queryKey as unknown[] });
      }
      onSaved?.(saved);
    } catch (error) {
      const classified = classifyFeatureFailure(error);
      setFailure(classified);
      if (classified.field !== null && !classified.stale) {
        setErrors((current) => ({ ...current, [classified.field as keyof FeatureFieldErrors]: classified.message }));
      }
      // The draft stays exactly as typed — a conflict is not a reason to make the
      // user retype the summary. Only the candidate lists are refreshed.
      if (classified.refreshCandidates) onRefreshCandidates?.();
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="feature-editor" aria-labelledby="feature-editor-heading">
      <h2 id="feature-editor-heading">{creating ? "新建功能" : "编辑功能"}</h2>
      <p className="feature-meta" data-testid="feature-editor-meta">
        {assigned === null ? "编号由系统分配" : `编号 ${assigned}`}
        {creating ? null : ` · 版本 ${feature.version}`}
        {canEdit ? null : "（只读：你的项目角色不能修改功能）"}
      </p>

      {failure === null ? null : (
        <p className="feature-failure" data-testid="feature-editor-failure" role="alert">
          {failure.message}
        </p>
      )}
      {stale && onReload !== undefined ? (
        <button type="button" className="feature-reload" onClick={onReload}>
          重新载入
        </button>
      ) : null}

      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field id="title" label="标题" hint={`最多 ${FEATURE_TITLE_MAX} 个字符。`} error={errors.title}>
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

        <Field id="ownerId" label="负责人" hint="只能从本项目成员中选择。" error={errors.ownerId}>
          {(props) => (
            <select
              {...props}
              value={draft.ownerId}
              disabled={!canEdit}
              onChange={(event) => update("ownerId", event.target.value)}
            >
              {members.some((member) => member.memberId === draft.ownerId) ? null : (
                // A feature whose owner has left the project must still render as
                // that person; silently showing someone else would misattribute it.
                <option value={draft.ownerId}>{draft.ownerId}（已不是项目成员）</option>
              )}
              {members.map((member) => (
                <option key={member.memberId} value={member.memberId}>
                  {(member.displayName ?? member.memberId) + `（${member.role}）`}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field id="milestoneId" label="里程碑" hint="留空表示暂不归属任何里程碑。" error={errors.milestoneId}>
          {(props) => (
            <select
              {...props}
              value={draft.milestoneId}
              disabled={!canEdit}
              onChange={(event) => update("milestoneId", event.target.value)}
            >
              <option value="">不归属里程碑</option>
              {milestones.map((milestone) => (
                <option key={milestone.id} value={milestone.id}>
                  {milestone.label}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field id="parentId" label="父功能" hint="不能选择自己或自己的子功能。" error={errors.parentId}>
          {(props) => (
            <select
              {...props}
              value={draft.parentId}
              disabled={!canEdit}
              onChange={(event) => update("parentId", event.target.value)}
            >
              <option value="">顶层功能</option>
              {parents.map((parent) => (
                <option key={parent.id} value={parent.id}>
                  {parent.label}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field
          id="summary"
          label="需求摘要"
          hint={`列表用摘要，最多 ${FEATURE_SUMMARY_MAX} 个字符；完整需求请写文档。`}
          error={errors.summary}
        >
          {(props) => (
            <textarea
              {...props}
              rows={4}
              value={draft.summary}
              readOnly={!canEdit}
              onChange={(event) => update("summary", event.target.value)}
            />
          )}
        </Field>

        {canEdit ? (
          <div className="feature-actions">
            <button type="submit" disabled={saving || stale}>
              {saving ? "正在保存…" : creating ? "创建功能" : "保存"}
            </button>
          </div>
        ) : null}
      </form>
    </section>
  );
}

export function createFeatureEditRoute(options: FeatureEditorProps & { path?: string; label?: string; order?: number }): ShellRoute {
  const { path = "/features/:featureId/edit", label = "功能", order = 3, ...props } = options;
  return { path, label, order, element: <FeatureEditRoute {...props} /> };
}
