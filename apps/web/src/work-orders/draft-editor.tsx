/**
 * Drafting a work order: the four types, their mandatory parts, and the
 * dependency list that has to survive a round trip through two separate
 * endpoints.
 *
 * Five rules keep this form honest:
 *
 * 1. **The type decides which fields are mandatory, not the layout.** A design
 *    order may legitimately end in "there is nothing to build", so it needs a
 *    goal, a scope and criteria but no deliverable; every other type produces
 *    something a reviewer will be handed, so an empty deliverable list is a
 *    rejection (RP-W02 rejects it too — this is the same rule, visible earlier).
 * 2. **Publishing and instance selection are separate operations.** Neither
 *    appears on this form. Adding them here would let one save mean three
 *    different commitments, and the caller could no longer say which one failed.
 * 3. **Dependencies are saved after the draft, and the form says so when the
 *    second step fails.** The server keeps them on their own endpoint because a
 *    dependency set replaces the whole edge list and has to be checked for
 *    cycles against every other order; silently reporting "saved" when only the
 *    text landed would leave a draft that dispatches ahead of its predecessors.
 * 4. **A cycle is a field error, not a banner.** The server answers with
 *    `details.cycle`, so the message names the orders and lands on the
 *    dependency field — the one thing the user can actually change.
 * 5. **A stale version is a prompt, not an overwrite.** The second writer's
 *    draft is never silently merged: the form stops, keeps every keystroke, and
 *    asks for a reload.
 */
import { useState, type ReactElement } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Mirrors RP-W02's `WORK_ORDER_TYPES`; the server is the authority. */
export const WORK_ORDER_TYPES = ["design", "development", "test", "acceptance"] as const;
export type WorkOrderType = (typeof WORK_ORDER_TYPES)[number];

export const WORK_ORDER_TYPE_LABELS: Readonly<Record<WorkOrderType, string>> = {
  design: "需求设计单",
  development: "开发单",
  test: "测试单",
  acceptance: "验收单",
};

export const WORK_ORDER_TITLE_MAX = 200;
export const WORK_ORDER_TEXT_MAX = 4000;
export const WORK_ORDER_LIST_MAX = 20;
export const WORK_ORDER_ITEM_MAX = 500;
export const MAX_DEPENDENCIES = 50;

/** Which parts a type must state. Same table as RP-W02's `REQUIRED_PARTS`. */
export const REQUIRED_PARTS: Readonly<
  Record<WorkOrderType, readonly ("goal" | "scope" | "deliverables" | "criteria")[]>
> = {
  design: ["goal", "scope", "criteria"],
  development: ["goal", "scope", "deliverables", "criteria"],
  test: ["goal", "scope", "deliverables", "criteria"],
  acceptance: ["goal", "scope", "deliverables", "criteria"],
};

export const PART_LABELS = {
  goal: "目标",
  scope: "范围",
  deliverables: "产出",
  criteria: "验收标准",
} as const;

export interface FeatureOption {
  id: string;
  label: string;
}

/** A candidate this order may depend on, with its state for the picker. */
export interface OrderOption {
  id: string;
  label: string;
  state?: string;
}

/** One edge of the project's existing dependency graph, for local cycle checks. */
export interface DependencyEdge {
  orderId: string;
  dependsOnId: string;
}

export interface EditableWorkOrder {
  id: string;
  key?: string;
  number?: number;
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  deliverables: string[];
  criteria: string[];
  featureId: string;
  version: number;
  publishedRevision?: number | null;
}

export interface WorkOrderDraft {
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  /** One item per line; the payload splits on newlines. */
  deliverables: string;
  criteria: string;
  featureId: string;
  dependsOn: string[];
}

export interface WorkOrderFieldErrors {
  type: string | null;
  title: string | null;
  goal: string | null;
  scope: string | null;
  deliverables: string | null;
  criteria: string | null;
  featureId: string | null;
  dependencies: string | null;
}

export const NO_WORK_ORDER_ERRORS: WorkOrderFieldErrors = {
  type: null,
  title: null,
  goal: null,
  scope: null,
  deliverables: null,
  criteria: null,
  featureId: null,
  dependencies: null,
};

/** What the caller persists. The two halves go to two endpoints. */
export interface WorkOrderDraftPayload {
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  deliverables: string[];
  criteria: string[];
  featureId: string;
}

export type WorkOrderSaveInput =
  | { mode: "create"; draft: WorkOrderDraftPayload }
  | { mode: "update"; workOrderId: string; expectedVersion: number; draft: WorkOrderDraftPayload };

export type WorkOrderSaver = (input: WorkOrderSaveInput) => Promise<EditableWorkOrder>;
export type DependencySaver = (input: {
  workOrderId: string;
  dependencies: string[];
}) => Promise<void>;

export interface WorkOrderEditorProps {
  /** `null` for a new order. */
  workOrder: EditableWorkOrder | null;
  features: readonly FeatureOption[];
  candidates: readonly OrderOption[];
  /** The project's current edges, so a cycle can be caught before sending. */
  edges?: readonly DependencyEdge[];
  saveDraft: WorkOrderSaver;
  saveDependencies?: DependencySaver;
  canEdit: boolean;
  onSaved?: (workOrder: EditableWorkOrder) => void;
  onReload?: () => void;
  queryClient?: QueryClient;
  invalidateKeys?: readonly (readonly unknown[])[];
}

/** Split a textarea into items: one per line, trimmed, empties dropped. */
export function linesToItems(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function itemsToLines(items: readonly string[]): string {
  return items.join("\n");
}

/**
 * Index of the first repeated item, or -1.
 *
 * Duplicates are rejected rather than collapsed: two identical criteria usually
 * mean the same rule was written twice by accident, and quietly merging them
 * would hide that the second one was meant to differ.
 */
export function duplicateIndex(items: readonly string[]): number {
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as string;
    if (seen.has(item)) return index;
    seen.add(item);
  }
  return -1;
}

export function missingParts(type: WorkOrderType): readonly ("goal" | "scope" | "deliverables" | "criteria")[] {
  return REQUIRED_PARTS[type];
}

export function draftFromWorkOrder(order: EditableWorkOrder, dependsOn: readonly string[] = []): WorkOrderDraft {
  return {
    type: order.type,
    title: order.title,
    goal: order.goal,
    scope: order.scope,
    deliverables: itemsToLines(order.deliverables),
    criteria: itemsToLines(order.criteria),
    featureId: order.featureId,
    dependsOn: [...dependsOn],
  };
}

export function emptyDraft(features: readonly FeatureOption[]): WorkOrderDraft {
  return {
    type: "design",
    title: "",
    goal: "",
    scope: "",
    deliverables: "",
    criteria: "",
    featureId: features[0]?.id ?? "",
    dependsOn: [],
  };
}

function validateText(value: string, max: number, required: boolean, label: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "" && required) return `${label}不能为空。`;
  if (trimmed === "" && !required) return null;
  if (trimmed.length > max) return `${label}最多 ${max} 个字符，当前 ${trimmed.length} 个。`;
  return null;
}

function validateItems(text: string, required: boolean, label: string): string | null {
  const items = linesToItems(text);
  if (items.length === 0 && required) return `${label}至少需要一项（每行一项）。`;
  if (items.length > WORK_ORDER_LIST_MAX) return `${label}最多 ${WORK_ORDER_LIST_MAX} 项，当前 ${items.length} 项。`;
  const tooLong = items.find((item) => item.length > WORK_ORDER_ITEM_MAX);
  if (tooLong !== undefined) return `${label}的每一项最多 ${WORK_ORDER_ITEM_MAX} 个字符：「${tooLong.slice(0, 20)}…」。`;
  const duplicate = duplicateIndex(items);
  if (duplicate >= 0) return `${label}第 ${duplicate + 1} 项与前面重复：「${items[duplicate] as string}」。`;
  return null;
}

/**
 * Applies the type's requirements to a draft, so the caller sees the same rule
 * the server will apply. Errors are reported per field, all at once.
 */
export function validateWorkOrderDraft(
  draft: WorkOrderDraft,
  features: readonly FeatureOption[],
): WorkOrderFieldErrors {
  if (!(WORK_ORDER_TYPES as readonly string[]).includes(draft.type)) {
    return { ...NO_WORK_ORDER_ERRORS, type: `未知的工单类型：${String(draft.type)}` };
  }
  const required = REQUIRED_PARTS[draft.type];
  const needs = (part: "goal" | "scope" | "deliverables" | "criteria"): boolean =>
    required.includes(part);
  return {
    type: null,
    title: validateText(draft.title, WORK_ORDER_TITLE_MAX, true, "标题"),
    goal: validateText(draft.goal, WORK_ORDER_TEXT_MAX, needs("goal"), PART_LABELS.goal),
    scope: validateText(draft.scope, WORK_ORDER_TEXT_MAX, needs("scope"), PART_LABELS.scope),
    deliverables: validateItems(draft.deliverables, needs("deliverables"), PART_LABELS.deliverables),
    criteria: validateItems(draft.criteria, needs("criteria"), PART_LABELS.criteria),
    featureId:
      draft.featureId === ""
        ? "必须选择所属功能。"
        : features.length > 0 && !features.some((feature) => feature.id === draft.featureId)
          ? "所选功能不在本项目的功能列表中，请刷新后重选。"
          : null,
    dependencies:
      draft.dependsOn.length > MAX_DEPENDENCIES
        ? `依赖最多 ${MAX_DEPENDENCIES} 项，当前 ${draft.dependsOn.length} 项。`
        : duplicateIndex(draft.dependsOn) >= 0
          ? "同一个工单被重复选为依赖。"
          : null,
  };
}

export function hasWorkOrderErrors(errors: WorkOrderFieldErrors): boolean {
  return Object.values(errors).some((value) => value !== null);
}

export function toDraftPayload(draft: WorkOrderDraft): WorkOrderDraftPayload {
  return {
    type: draft.type,
    title: draft.title.trim(),
    goal: draft.goal.trim(),
    scope: draft.scope.trim(),
    deliverables: linesToItems(draft.deliverables),
    criteria: linesToItems(draft.criteria),
    featureId: draft.featureId,
  };
}

/**
 * The cycle that adding `adds` to `orderId` would create, or `null`.
 *
 * Mirrors RP-W03's rule so the user gets the answer without a round trip; the
 * server still decides, because this graph may be one refresh stale. Written
 * iteratively with an explicit stack: a dependency chain can be deeper than the
 * call stack, and a cycle must be reported, not crash the page.
 */
export function cycleIfAdded(
  edges: readonly DependencyEdge[],
  orderId: string,
  adds: readonly string[],
): string[] | null {
  const forward = new Map<string, string[]>();
  const push = (from: string, to: string): void => {
    const list = forward.get(from) ?? [];
    list.push(to);
    forward.set(from, list);
  };
  for (const edge of edges) push(edge.orderId, edge.dependsOnId);
  for (const add of adds) push(orderId, add);

  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>();
  const path: string[] = [];

  const nodes = [...forward.keys(), ...[...forward.values()].flat()];
  for (const start of nodes) {
    if ((colour.get(start) ?? WHITE) !== WHITE) continue;
    const stack: Array<{ node: string; index: number }> = [{ node: start, index: 0 }];
    colour.set(start, GREY);
    path.push(start);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { node: string; index: number };
      const children = forward.get(frame.node) ?? [];
      if (frame.index >= children.length) {
        colour.set(frame.node, BLACK);
        stack.pop();
        path.pop();
        continue;
      }
      const child = children[frame.index] as string;
      frame.index += 1;
      const state = colour.get(child) ?? WHITE;
      if (state === GREY) {
        const from = path.indexOf(child);
        return [...path.slice(from >= 0 ? from : 0), child];
      }
      if (state === BLACK) continue;
      colour.set(child, GREY);
      stack.push({ node: child, index: 0 });
      path.push(child);
    }
  }
  return null;
}

export function cycleMessage(cycle: readonly string[]): string {
  return `依赖会形成环：${cycle.join(" → ")}`;
}

export interface WorkOrderFailure {
  stale: boolean;
  field: keyof WorkOrderFieldErrors | null;
  message: string;
  /** The cycle the server named, when the rejection was about dependencies. */
  cycle: readonly string[];
  /** The draft landed but the dependency set did not. */
  partial: boolean;
}

const KNOWN_FIELDS: ReadonlyArray<keyof WorkOrderFieldErrors> = [
  "type",
  "title",
  "goal",
  "scope",
  "deliverables",
  "criteria",
  "featureId",
  "dependencies",
];

export function classifyWorkOrderFailure(error: unknown): WorkOrderFailure {
  if (!isApiRequestError(error)) {
    return { stale: false, field: null, message: "保存失败，请稍后重试。", cycle: [], partial: false };
  }
  if (error.code === "STALE_VERSION") {
    return {
      stale: true,
      field: null,
      message: "该工单已被他人修改，请重新载入后再保存。",
      cycle: [],
      partial: false,
    };
  }
  const details = error.details as { field?: unknown; cycle?: unknown } | undefined;
  const cycle =
    details !== undefined &&
    details !== null &&
    Array.isArray(details.cycle) &&
    details.cycle.every((step) => typeof step === "string")
      ? (details.cycle as string[])
      : [];
  const claimed =
    details !== undefined && details !== null && typeof details.field === "string"
      ? (details.field as keyof WorkOrderFieldErrors)
      : null;
  const field = claimed !== null && KNOWN_FIELDS.includes(claimed) ? claimed : null;
  return {
    stale: false,
    field: field ?? (cycle.length > 0 ? "dependencies" : null),
    message: cycle.length > 0 ? cycleMessage(cycle) : toDisplayMessage(error),
    cycle,
    partial: false,
  };
}

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  required?: boolean;
  error: string | null;
  children: (props: {
    id: string;
    name: string;
    "aria-invalid": boolean;
    "aria-describedby": string;
  }) => ReactElement;
}

function Field({ id, label, hint, required = false, error, children }: FieldProps) {
  const describedBy = [hint === undefined ? null : `work-order-${id}-hint`, error === null ? null : `work-order-${id}-error`]
    .filter((value): value is string => value !== null)
    .join(" ");
  return (
    <div className={`work-order-field${error === null ? "" : " is-invalid"}`}>
      <label htmlFor={`work-order-${id}`}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {children({
        id: `work-order-${id}`,
        name: `work-order-${id}`,
        "aria-invalid": error !== null,
        "aria-describedby": describedBy,
      })}
      {hint === undefined ? null : (
        <p className="work-order-hint" id={`work-order-${id}-hint`}>
          {hint}
        </p>
      )}
      {error === null ? null : (
        <p className="work-order-error" id={`work-order-${id}-error`} data-testid={`work-order-error-${id}`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function WorkOrderDraftEditor({
  workOrder,
  features,
  candidates,
  edges = [],
  saveDraft,
  saveDependencies,
  canEdit,
  onSaved,
  onReload,
  queryClient,
  invalidateKeys = [],
}: WorkOrderEditorProps) {
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;
  const creating = workOrder === null;
  const [draft, setDraft] = useState<WorkOrderDraft>(() =>
    workOrder === null ? emptyDraft(features) : draftFromWorkOrder(workOrder),
  );
  const [errors, setErrors] = useState<WorkOrderFieldErrors>(NO_WORK_ORDER_ERRORS);
  const [failure, setFailure] = useState<WorkOrderFailure | null>(null);
  const [saving, setSaving] = useState(false);

  const stale = failure?.stale === true;
  const required = REQUIRED_PARTS[draft.type];

  const update = <K extends keyof WorkOrderDraft>(key: K, value: WorkOrderDraft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: null }));
  };

  const toggleDependency = (orderId: string) => {
    setDraft((current) => ({
      ...current,
      dependsOn: current.dependsOn.includes(orderId)
        ? current.dependsOn.filter((id) => id !== orderId)
        : [...current.dependsOn, orderId],
    }));
    setErrors((current) => ({ ...current, dependencies: null }));
  };

  const submit = async () => {
    if (!canEdit || stale) return;
    const next = validateWorkOrderDraft(draft, features);
    setErrors(next);
    if (hasWorkOrderErrors(next)) return;

    // The graph check runs after the field checks: a draft that cannot be sent
    // at all should not be reported as a dependency problem.
    if (!creating) {
      const cycle = cycleIfAdded(edges, workOrder.id, draft.dependsOn);
      if (cycle !== null) {
        setErrors((current) => ({ ...current, dependencies: cycleMessage(cycle) }));
        setFailure({
          stale: false,
          field: "dependencies",
          message: cycleMessage(cycle),
          cycle,
          partial: false,
        });
        return;
      }
    }

    setSaving(true);
    setFailure(null);
    const payload = toDraftPayload(draft);
    try {
      const saved = await saveDraft(
        creating
          ? { mode: "create", draft: payload }
          : { mode: "update", workOrderId: workOrder.id, expectedVersion: workOrder.version, draft: payload },
      );
      if (saveDependencies !== undefined) {
        try {
          await saveDependencies({ workOrderId: saved.id, dependencies: draft.dependsOn });
        } catch (error) {
          const classified = classifyWorkOrderFailure(error);
          // The draft is on the server; only the edges are not. Reporting a
          // plain failure here would invite a retry that rewrites the draft too.
          setFailure({ ...classified, partial: true, field: "dependencies" });
          setErrors((current) => ({ ...current, dependencies: classified.message }));
          onSaved?.(saved);
          return;
        }
      }
      for (const queryKey of invalidateKeys) {
        void client.invalidateQueries({ queryKey: queryKey as unknown[] });
      }
      onSaved?.(saved);
    } catch (error) {
      const classified = classifyWorkOrderFailure(error);
      setFailure(classified);
      if (classified.field !== null && !classified.stale) {
        setErrors((current) => ({ ...current, [classified.field as string]: classified.message }));
      }
    } finally {
      setSaving(false);
    }
  };

  const typeLabel = WORK_ORDER_TYPE_LABELS[draft.type];

  return (
    <section className="work-order-editor" aria-labelledby="work-order-editor-heading" data-testid="work-order-editor">
      <h2 id="work-order-editor-heading">{creating ? "新建工单" : "编辑工单草稿"}</h2>
      <p className="work-order-meta" data-testid="work-order-meta">
        {workOrder?.key === undefined ? "编号由系统分配" : `编号 ${workOrder.key}`}
        {creating ? null : ` · 版本 ${workOrder.version}`}
        {workOrder?.publishedRevision != null && workOrder.publishedRevision > 0
          ? ` · 已发布第 ${workOrder.publishedRevision} 版（草稿字段已冻结）`
          : ""}
        {canEdit ? null : "（只读：你的项目角色不能修改工单）"}
      </p>
      <p className="work-order-note">
        发布与执行实例选择是独立操作，不在此表单内。
      </p>

      {failure === null ? null : (
        <p className="work-order-failure" data-testid="work-order-failure" role="alert">
          {failure.partial ? `草稿已保存，但依赖未保存：${failure.message}` : failure.message}
        </p>
      )}
      {stale && onReload !== undefined ? (
        <button type="button" className="work-order-reload" onClick={onReload}>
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
        <Field id="type" label="工单类型" required error={errors.type}>
          {(props) => (
            <select
              {...props}
              value={draft.type}
              disabled={!canEdit || !creating}
              onChange={(event) => update("type", event.target.value as WorkOrderType)}
            >
              {WORK_ORDER_TYPES.map((type) => (
                <option key={type} value={type}>
                  {WORK_ORDER_TYPE_LABELS[type]}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field id="title" label="标题" required hint={`最多 ${WORK_ORDER_TITLE_MAX} 个字符。`} error={errors.title}>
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
          id="feature"
          label="所属功能"
          required
          hint="跨项目的功能不能选。"
          error={errors.featureId}
        >
          {(props) => (
            <select
              {...props}
              value={draft.featureId}
              disabled={!canEdit}
              onChange={(event) => update("featureId", event.target.value)}
            >
              <option value="">选择功能</option>
              {features.map((feature) => (
                <option key={feature.id} value={feature.id}>
                  {feature.label}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field
          id="goal"
          label={`${PART_LABELS.goal}（${typeLabel}）`}
          required={required.includes("goal")}
          error={errors.goal}
        >
          {(props) => (
            <textarea
              {...props}
              rows={3}
              value={draft.goal}
              readOnly={!canEdit}
              onChange={(event) => update("goal", event.target.value)}
            />
          )}
        </Field>

        <Field
          id="scope"
          label={`${PART_LABELS.scope}（${typeLabel}）`}
          required={required.includes("scope")}
          error={errors.scope}
        >
          {(props) => (
            <textarea
              {...props}
              rows={3}
              value={draft.scope}
              readOnly={!canEdit}
              onChange={(event) => update("scope", event.target.value)}
            />
          )}
        </Field>

        <Field
          id="deliverables"
          label={`${PART_LABELS.deliverables}（每行一项）`}
          required={required.includes("deliverables")}
          hint={
            required.includes("deliverables")
              ? `${typeLabel}必须说明要交出的东西。`
              : `${typeLabel}可以不产出任何东西，留空即可。`
          }
          error={errors.deliverables}
        >
          {(props) => (
            <textarea
              {...props}
              rows={3}
              value={draft.deliverables}
              readOnly={!canEdit}
              onChange={(event) => update("deliverables", event.target.value)}
            />
          )}
        </Field>

        <Field
          id="criteria"
          label={`${PART_LABELS.criteria}（每行一项）`}
          required={required.includes("criteria")}
          error={errors.criteria}
        >
          {(props) => (
            <textarea
              {...props}
              rows={3}
              value={draft.criteria}
              readOnly={!canEdit}
              onChange={(event) => update("criteria", event.target.value)}
            />
          )}
        </Field>

        <fieldset className="work-order-dependencies">
          <legend>前置工单（首期只有 depends_on 会阻塞）</legend>
          {errors.dependencies === null ? null : (
            <p className="work-order-error" data-testid="work-order-error-dependencies" role="alert">
              {errors.dependencies}
            </p>
          )}
          {candidates.length === 0 ? (
            <p className="work-order-hint">本项目还没有其他工单可以依赖。</p>
          ) : (
            <ul>
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <label>
                    <input
                      type="checkbox"
                      name="work-order-dependencies"
                      value={candidate.id}
                      checked={draft.dependsOn.includes(candidate.id)}
                      disabled={!canEdit}
                      onChange={() => toggleDependency(candidate.id)}
                    />
                    {candidate.label}
                    {candidate.state === undefined ? "" : `（${candidate.state}）`}
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        {canEdit ? (
          <div className="work-order-actions">
            <button type="submit" disabled={saving || stale}>
              {saving ? "正在保存…" : creating ? "创建草稿" : "保存草稿"}
            </button>
          </div>
        ) : null}
      </form>
    </section>
  );
}

export function createWorkOrderDraftRoute(
  options: WorkOrderEditorProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const { path = "/work-orders/:workOrderId/edit", label = "工单", order = 4, ...props } = options;
  return { path, label, order, element: <WorkOrderDraftEditor {...props} /> };
}
