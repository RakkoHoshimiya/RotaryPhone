/**
 * Editing a milestone: a title, one accountable member, an optional target day,
 * and the version the editor started from.
 *
 * Four rules keep this form honest:
 *
 * 1. **Clearing the date is a real edit, not an empty field.** `targetDate`
 *    travels as `null` when the input is empty, which is what the server means by
 *    "planned, not yet dated". Sending `""` would be rejected, and sending the
 *    old date because the field looked empty would be a silent lie.
 * 2. **The date is a calendar day, never an instant.** It stays a `YYYY-MM-DD`
 *    string end to end (RP-D01 projects the column with `to_char` for the same
 *    reason): parsing it into a `Date` here would apply the *browser's* zone and
 *    move the promise by a day for anyone east or west of the project.
 * 3. **The owner must be a current project member**, so the picker only offers
 *    members and the value is checked before it is sent.
 * 4. **A stale version is a prompt, not an overwrite.** The submit carries
 *    `expectedVersion`; a `STALE_VERSION` answer shows "someone else changed
 *    this, reload" and offers the reload — it never retries with a fresh version,
 *    because that would discard the other person's edit.
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

export const MILESTONE_TITLE_MAX = 120;
export const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface MilestoneMember {
  memberId: string;
  role: string;
  displayName?: string | null;
}

export interface EditableMilestone {
  id: string;
  title: string;
  targetDate: string | null;
  ownerId: string;
  version: number;
}

export interface MilestoneDraft {
  title: string;
  /** `""` means "no target date"; the payload turns it into `null`. */
  targetDate: string;
  ownerId: string;
}

export type MilestoneSaver = (input: {
  milestoneId: string;
  expectedVersion: number;
  title: string;
  targetDate: string | null;
  ownerId: string;
}) => Promise<EditableMilestone>;

export interface MilestoneFieldErrors {
  title: string | null;
  targetDate: string | null;
  ownerId: string | null;
}

export const NO_MILESTONE_ERRORS: MilestoneFieldErrors = {
  title: null,
  targetDate: null,
  ownerId: null,
};

/** `YYYY-MM-DD` for a real day, or null. Feb 30 is not a day. */
export function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || day === undefined) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  // Round-trip through UTC: an impossible day normalises to another date.
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function validateTitle(raw: string): string | null {
  const title = raw.trim();
  if (title === "") return "里程碑标题不能为空。";
  if (title.length > MILESTONE_TITLE_MAX) return `里程碑标题最长为 ${MILESTONE_TITLE_MAX} 个字符。`;
  return null;
}

/** Empty is valid and means "no target date", which is why it is not an error. */
export function validateTargetDate(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  if (!isCalendarDate(value)) return "目标日必须是真实存在的日期，格式为 YYYY-MM-DD。";
  return null;
}

export function validateOwner(raw: string, members: readonly MilestoneMember[]): string | null {
  if (raw === "") return "请选择里程碑负责人。";
  if (!members.some((member) => member.memberId === raw)) {
    return "负责人必须是本项目的成员。";
  }
  return null;
}

export function validateMilestoneDraft(
  draft: MilestoneDraft,
  members: readonly MilestoneMember[],
): MilestoneFieldErrors {
  return {
    title: validateTitle(draft.title),
    targetDate: validateTargetDate(draft.targetDate),
    ownerId: validateOwner(draft.ownerId, members),
  };
}

export function hasMilestoneErrors(errors: MilestoneFieldErrors): boolean {
  return errors.title !== null || errors.targetDate !== null || errors.ownerId !== null;
}

/** The wire payload. `""` becomes `null`, and nothing else is transformed. */
export function toMilestonePayload(draft: MilestoneDraft): {
  title: string;
  targetDate: string | null;
  ownerId: string;
} {
  return {
    title: draft.title.trim(),
    targetDate: draft.targetDate.trim() === "" ? null : draft.targetDate.trim(),
    ownerId: draft.ownerId,
  };
}

export function draftFromMilestone(milestone: EditableMilestone): MilestoneDraft {
  return {
    title: milestone.title,
    targetDate: milestone.targetDate ?? "",
    ownerId: milestone.ownerId,
  };
}

export function memberLabel(member: MilestoneMember): string {
  const name = typeof member.displayName === "string" && member.displayName !== "" ? member.displayName : member.memberId;
  return `${name}（${member.role}）`;
}

/**
 * Turns a failed save into what the user needs to see.
 *
 * `stale` is separate from `banner` because it has a different remedy: the user
 * must reload and re-apply their edit, and the form must stop offering to save
 * the stale version again.
 */
export function classifySaveFailure(error: unknown): {
  stale: boolean;
  field: keyof MilestoneFieldErrors | null;
  message: string;
} {
  if (!isApiRequestError(error)) {
    return { stale: false, field: null, message: "保存失败，请稍后重试。" };
  }
  if (error.code === "STALE_VERSION") {
    return { stale: true, field: null, message: "该里程碑已被他人修改，请重新载入后再保存。" };
  }
  const details = error.details as { field?: unknown } | undefined;
  const field =
    details !== undefined && details !== null && typeof details.field === "string"
      ? (details.field as keyof MilestoneFieldErrors)
      : null;
  const known: Array<keyof MilestoneFieldErrors> = ["title", "targetDate", "ownerId"];
  return {
    stale: false,
    field: field !== null && known.includes(field) ? field : null,
    message: toDisplayMessage(error),
  };
}

export interface MilestoneEditorProps {
  milestone: EditableMilestone;
  members: readonly MilestoneMember[];
  save: MilestoneSaver;
  /** Readers see the same values without any way to change them. */
  canEdit: boolean;
  /**
   * Called when a stale edit has been detected and the user chose to reload.
   * Returned to the caller because only it knows how to refetch.
   */
  onReload?: () => void;
  queryClient?: QueryClient;
  /** Query keys to invalidate after a successful save. */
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
    <div className={`milestone-field${error === null ? "" : " is-invalid"}`}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        name: id,
        "aria-invalid": error !== null,
        "aria-describedby": describedBy,
      })}
      {hint === undefined ? null : (
        <p className="milestone-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error === null ? null : (
        <p className="milestone-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function MilestoneEditRoute({
  milestone,
  members,
  save,
  canEdit,
  onReload,
  queryClient,
  invalidateKeys = [],
}: MilestoneEditorProps) {
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;

  const [draft, setDraft] = useState<MilestoneDraft>(() => draftFromMilestone(milestone));
  const [errors, setErrors] = useState<MilestoneFieldErrors>(NO_MILESTONE_ERRORS);
  const [banner, setBanner] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  // A reload hands back a newer milestone; the form must follow it rather than
  // keep showing the version the user was told to abandon.
  useEffect(() => {
    setDraft(draftFromMilestone(milestone));
    setStale(false);
  }, [milestone.id, milestone.version]);

  const dirty = useMemo(() => {
    const original = draftFromMilestone(milestone);
    return (
      draft.title !== original.title ||
      draft.targetDate !== original.targetDate ||
      draft.ownerId !== original.ownerId
    );
  }, [draft, milestone]);

  const submit = async () => {
    if (!canEdit || stale) return;
    const next = validateMilestoneDraft(draft, members);
    setErrors(next);
    if (hasMilestoneErrors(next)) {
      setBanner("请先修正标出的字段。");
      return;
    }
    setSaving(true);
    setBanner(null);
    setSaved(false);
    try {
      const payload = toMilestonePayload(draft);
      await save({
        milestoneId: milestone.id,
        expectedVersion: milestone.version,
        ...payload,
      });
      for (const queryKey of invalidateKeys) {
        void client.invalidateQueries({ queryKey: queryKey as unknown[] });
      }
      setSaved(true);
    } catch (error) {
      const failure = classifySaveFailure(error);
      if (failure.stale) {
        setStale(true);
        setBanner(failure.message);
      } else if (failure.field !== null) {
        setErrors((current) => ({ ...current, [failure.field as keyof MilestoneFieldErrors]: failure.message }));
        setBanner("请先修正标出的字段。");
      } else {
        setBanner(failure.message);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="milestone-editor" aria-labelledby="milestone-editor-heading">
      <h2 id="milestone-editor-heading">里程碑</h2>
      <p className="milestone-meta" data-testid="milestone-version">
        版本 {milestone.version}
        {canEdit ? null : "（只读：你的项目角色只能查看排期）"}
      </p>

      {banner === null ? null : (
        <p className="milestone-banner" data-testid="milestone-banner" role="alert">
          {banner}
        </p>
      )}
      {stale && onReload !== undefined ? (
        <button type="button" className="milestone-reload" onClick={onReload}>
          重新载入
        </button>
      ) : null}
      {saved ? (
        <p className="milestone-saved" data-testid="milestone-saved" role="status">
          已保存。
        </p>
      ) : null}

      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field id="title" label="标题" hint={`最多 ${MILESTONE_TITLE_MAX} 个字符。`} error={errors.title}>
          {(props) => (
            <input
              {...props}
              type="text"
              value={draft.title}
              readOnly={!canEdit}
              onChange={(event) => {
                const title = event.target.value;
                setDraft((current) => ({ ...current, title }));
                setErrors((current) => ({ ...current, title: null }));
                setSaved(false);
              }}
            />
          )}
        </Field>

        <Field
          id="ownerId"
          label="负责人"
          hint="只能从本项目成员中选择。"
          error={errors.ownerId}
        >
          {(props) => (
            <select
              {...props}
              value={draft.ownerId}
              disabled={!canEdit}
              onChange={(event) => {
                const ownerId = event.target.value;
                setDraft((current) => ({ ...current, ownerId }));
                setErrors((current) => ({ ...current, ownerId: null }));
                setSaved(false);
              }}
            >
              {members.some((member) => member.memberId === draft.ownerId) ? null : (
                // A milestone whose owner has since left the project still has to
                // render: hiding the value would show a different person than the
                // one the record names.
                <option value={draft.ownerId}>{draft.ownerId}（已不是项目成员）</option>
              )}
              {members.map((member) => (
                <option key={member.memberId} value={member.memberId}>
                  {memberLabel(member)}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field
          id="targetDate"
          label="目标日"
          hint="留空表示尚未确定目标日，可以随时再填。"
          error={errors.targetDate}
        >
          {(props) => (
            <input
              {...props}
              type="date"
              value={draft.targetDate}
              readOnly={!canEdit}
              onChange={(event) => {
                const targetDate = event.target.value;
                setDraft((current) => ({ ...current, targetDate }));
                setErrors((current) => ({ ...current, targetDate: null }));
                setSaved(false);
              }}
            />
          )}
        </Field>

        {canEdit ? (
          <div className="milestone-actions">
            <button type="submit" disabled={saving || stale || !dirty}>
              {saving ? "正在保存…" : "保存"}
            </button>
            <span className="milestone-dirty" data-testid="milestone-dirty">
              {dirty ? "有未保存的修改" : "没有修改"}
            </span>
          </div>
        ) : null}
      </form>
    </section>
  );
}

export function createMilestoneEditRoute(options: {
  milestone: EditableMilestone;
  members: readonly MilestoneMember[];
  save: MilestoneSaver;
  canEdit: boolean;
  onReload?: () => void;
  path?: string;
  label?: string;
  order?: number;
  invalidateKeys?: readonly (readonly unknown[])[];
}): ShellRoute {
  const { path = "/milestones/:milestoneId", label = "里程碑", order = 2, ...props } = options;
  return { path, label, order, element: <MilestoneEditRoute {...props} /> };
}

/** Reads a `STALE_VERSION` answer from a saver that surfaces raw responses. */
export function staleVersionFrom(error: unknown): number | null {
  if (!(error instanceof ApiRequestError)) return null;
  const details = error.details as { currentVersion?: unknown } | undefined;
  if (details === undefined || details === null) return null;
  const current = details.currentVersion;
  return typeof current === "number" && Number.isInteger(current) && current > 0 ? current : null;
}
