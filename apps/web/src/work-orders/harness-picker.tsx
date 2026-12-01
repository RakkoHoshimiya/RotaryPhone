/**
 * Choosing the machine a work order will run on: instance, model, and the
 * configuration revision that was frozen at the moment of the choice.
 *
 * Five rules keep this drawer honest:
 *
 * 1. **Unavailable is reported with its reason, never as a greyed-out row.**
 *    A disabled instance and an instance whose probe failed are different
 *    problems with different fixes ("turn it back on" vs "install the runtime"),
 *    so each carries its own sentence. A silent disabled control looks the same
 *    for both and teaches the reader nothing.
 * 2. **An instance with no resolvable model is unavailable, not "use the
 *    default".** The server refuses to look up a default at dispatch time
 *    (RP-W06): picking an instance with nothing to run would only defer the
 *    failure to the moment the work starts.
 * 3. **A queued or running order cannot be re-pointed here.** The controls are
 *    disabled with the reason stated; the server rejects it too, but showing an
 *    enabled button that always fails is worse than showing why.
 * 4. **The choice is a version, not a copy.** `configRevision` is sent with the
 *    selection, so an instance edited between opening the drawer and pressing
 *    save is rejected rather than silently run on the newer configuration.
 * 5. **After saving, the drawer shows what was actually stored** — including the
 *    configuration version and the order version the server returned. "Saved"
 *    without a resolved model is a promise the dispatcher cannot keep.
 */
import { useState, type ReactElement } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Mirrors RP-H01's health statuses. */
export const HEALTH_STATUSES = ["unknown", "ready", "degraded", "unavailable"] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export const HEALTH_LABELS: Readonly<Record<HealthStatus, string>> = {
  unknown: "尚未探测",
  ready: "可派发",
  degraded: "降级",
  unavailable: "不可用",
};

/** Mirrors RP-H01's `HEALTH_REASON_CODES`; the server is the authority. */
export const HEALTH_REASON_LABELS: Readonly<Record<string, string>> = {
  INSTALL_MISSING: "运行时未安装",
  VERSION_MISMATCH: "版本不匹配",
  PROTOCOL_INCOMPATIBLE: "协议不兼容",
  AUTH_MISSING: "缺少凭据",
  MODEL_UNLISTED: "模型不在目录中",
  WORKSPACE_FAILED: "工作区准备失败",
  CAPABILITY_MISSING: "缺少所需能力",
  CONCURRENCY_EXHAUSTED: "并发已满",
  PROBE_STALE: "探测结果过期",
};

/** Mirrors RP-W06's `FROZEN_STATES`: a dispatched order must not be re-pointed. */
export const FROZEN_ORDER_STATES = ["queued", "running", "waiting_input", "canceling"] as const;

export const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  "session.resume": "可恢复会话",
  "activity.stream": "可流式活动",
  "approval.request": "需人工批准",
  "run.cancel": "可中断",
  "end.stopReason": "报告停止原因",
  "session.multiTurn": "多轮会话",
};

export interface PickerInstance {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  /** Bumped by every edit; sent as `configRevision` so a stale pick is rejected. */
  configVersion: number;
  /** Default model from the frozen configuration. */
  model: string | null;
  /** The catalog the instance offers, when it lists one. */
  models?: readonly string[];
  reasoningEffort?: string | null;
  /** Shared slot budget and what is currently taken. */
  concurrency: number;
  inUse?: number;
  health: {
    status: HealthStatus | string;
    reasonCode?: string | null;
    detail?: Readonly<Record<string, unknown>>;
    probedAt?: string | null;
  };
  capabilities?: Readonly<Record<string, boolean>>;
}

/** What the server stored, as of the last successful save. */
export interface StoredSelection {
  workOrderId: string;
  instanceId: string;
  instanceName: string;
  configVersion: number;
  model: string;
  reasoningEffort?: string | null;
  version: number;
  updatedAt?: string;
}

export interface SelectHarnessRequest {
  workOrderId: string;
  instanceId: string;
  configRevision: number;
  model: string;
  expectedVersion: number;
  reason?: string;
}

export type HarnessSelector = (request: SelectHarnessRequest) => Promise<StoredSelection>;

export interface HarnessPickerProps {
  workOrderId: string;
  /** The order's version, for the compare-and-set. */
  version: number;
  /** The order's current state; `queued` and friends freeze the drawer. */
  orderState?: string;
  instances: readonly PickerInstance[];
  selection?: StoredSelection | null;
  select: HarnessSelector;
  canSelect: boolean;
  onSaved?: (selection: StoredSelection) => void;
  onReload?: () => void;
  queryClient?: QueryClient;
  invalidateKeys?: readonly (readonly unknown[])[];
}

export interface Availability {
  selectable: boolean;
  /** Why not, in one sentence the reader can act on. `null` when selectable. */
  reason: string | null;
}

export function isFrozenState(state: string | undefined): boolean {
  return state !== undefined && (FROZEN_ORDER_STATES as readonly string[]).includes(state);
}

/** The models this instance can actually run right now. */
export function modelsFor(instance: PickerInstance): string[] {
  const listed = instance.models ?? [];
  if (listed.length > 0) return [...listed];
  // No catalog: the frozen default is the only thing that can be started.
  return instance.model === null || instance.model === "" ? [] : [instance.model];
}

export function capacityLabel(instance: PickerInstance): string {
  const taken = instance.inUse ?? 0;
  return `并发 ${taken}/${instance.concurrency}`;
}

/**
 * Whether this instance can be picked, and if not, what is wrong.
 *
 * Capacity is *reported* rather than checked: a full instance turns into a
 * `CONCURRENCY_EXHAUSTED` health state (RP-H01), so blocking here would double
 * the rule and the two would eventually disagree. The one place it matters is a
 * slot that is full *right now* while health is still `ready` — that is a
 * transient, and the dispatcher's lease is the authority.
 */
export function instanceAvailability(instance: PickerInstance): Availability {
  if (!instance.enabled) {
    return { selectable: false, reason: "该实例已停用，需管理员在实例目录中重新启用。" };
  }
  const status = instance.health.status;
  if (status !== "ready") {
    const label = HEALTH_LABELS[status as HealthStatus] ?? `状态异常（${status}）`;
    const code = instance.health.reasonCode ?? null;
    const spelled = code === null ? null : (HEALTH_REASON_LABELS[code] ?? code);
    return {
      selectable: false,
      reason:
        spelled === null
          ? `该实例当前${label}，不能派工。`
          : `该实例当前${label}：${spelled}（${code}），不能派工。`,
    };
  }
  if (modelsFor(instance).length === 0) {
    return {
      selectable: false,
      reason: "该实例既没有配置默认模型，也没有提供模型目录，无法确定要运行什么。",
    };
  }
  return { selectable: true, reason: null };
}

/** The model the drawer should start from for this instance. */
export function initialModel(instance: PickerInstance, selection: StoredSelection | null | undefined): string {
  const models = modelsFor(instance);
  const preferred =
    selection !== null && selection !== undefined && selection.instanceId === instance.id ? selection.model : null;
  if (preferred !== null && models.includes(preferred)) return preferred;
  if (instance.model !== null && models.includes(instance.model)) return instance.model;
  return models[0] ?? "";
}

export interface PickerDraft {
  instanceId: string;
  model: string;
  reason: string;
}

export interface PickerFieldErrors {
  instanceId: string | null;
  model: string | null;
}

export const NO_PICKER_ERRORS: PickerFieldErrors = { instanceId: null, model: null };

export function defaultDraft(
  instances: readonly PickerInstance[],
  selection: StoredSelection | null | undefined,
): PickerDraft {
  const current = selection == null ? undefined : instances.find((instance) => instance.id === selection.instanceId);
  const firstUsable = current !== undefined && instanceAvailability(current).selectable ? current : undefined;
  const fallback = firstUsable ?? instances.find((instance) => instanceAvailability(instance).selectable);
  if (fallback === undefined) return { instanceId: "", model: "", reason: "" };
  return { instanceId: fallback.id, model: initialModel(fallback, selection), reason: "" };
}

export function validateDraft(
  draft: PickerDraft,
  instances: readonly PickerInstance[],
): PickerFieldErrors {
  const instance = instances.find((candidate) => candidate.id === draft.instanceId);
  if (instance === undefined) {
    return { instanceId: "必须选择一个执行实例。", model: null };
  }
  const usable = instanceAvailability(instance);
  if (!usable.selectable) {
    return { instanceId: usable.reason, model: null };
  }
  const models = modelsFor(instance);
  if (!models.includes(draft.model)) {
    return { instanceId: null, model: `「${draft.model}」不是该实例可运行的模型。` };
  }
  return NO_PICKER_ERRORS;
}

export function hasPickerErrors(errors: PickerFieldErrors): boolean {
  return Object.values(errors).some((value) => value !== null);
}

export interface PickerFailure {
  stale: boolean;
  field: keyof PickerFieldErrors | null;
  message: string;
  /** Set when the rejection was "that instance cannot take work right now". */
  unavailable: boolean;
}

export function classifyPickerFailure(error: unknown): PickerFailure {
  if (!isApiRequestError(error)) {
    return { stale: false, field: null, message: "保存失败，请稍后重试。", unavailable: false };
  }
  if (error.code === "STALE_VERSION") {
    return {
      stale: true,
      field: null,
      message: "该工单已被他人修改，或实例配置已更新；请重新载入后再选。",
      unavailable: false,
    };
  }
  if (error.code === "CONFLICT") {
    const details = error.details as { reasonCode?: unknown } | undefined;
    const code =
      details !== undefined && details !== null && typeof details.reasonCode === "string"
        ? details.reasonCode
        : null;
    const spelled = code === null ? null : (HEALTH_REASON_LABELS[code] ?? code);
    return {
      stale: false,
      field: "instanceId",
      message: spelled === null ? "该实例当前不能派工。" : `该实例当前不能派工：${spelled}（${code}）。`,
      unavailable: true,
    };
  }
  const details = error.details as { field?: unknown } | undefined;
  const claimed =
    details !== undefined && details !== null && typeof details.field === "string"
      ? details.field
      : null;
  return {
    stale: false,
    field: claimed === "instanceId" || claimed === "model" ? claimed : null,
    message: toDisplayMessage(error),
    unavailable: false,
  };
}

interface RowProps {
  instance: PickerInstance;
  checked: boolean;
  disabled: boolean;
  onSelect: () => void;
}

function InstanceRow({ instance, checked, disabled, onSelect }: RowProps) {
  const usable = instanceAvailability(instance);
  const capabilities = Object.entries(CAPABILITY_LABELS)
    .filter(([flag]) => instance.capabilities?.[flag] === true)
    .map(([, label]) => label);
  const status = instance.health.status as HealthStatus;
  return (
    <li
      className={`harness-instance${usable.selectable ? "" : " is-unusable"}`}
      data-testid={`harness-instance-${instance.id}`}
    >
      <label>
        <input
          type="radio"
          name="harness-instance"
          value={instance.id}
          checked={checked}
          disabled={disabled || !usable.selectable}
          onChange={onSelect}
        />
        <span className="harness-instance-name">{instance.name}</span>
        <span className="harness-instance-kind">{instance.kind}</span>
      </label>
      <p className="harness-instance-health" data-testid={`harness-health-${instance.id}`}>
        健康：{HEALTH_LABELS[status] ?? status}
        {instance.health.reasonCode == null
          ? ""
          : ` · ${HEALTH_REASON_LABELS[instance.health.reasonCode] ?? instance.health.reasonCode}`}
        {" · "}
        <span className="harness-instance-capacity">{capacityLabel(instance)}</span>
        {instance.reasoningEffort == null ? "" : ` · 思考强度 ${instance.reasoningEffort}`}
      </p>
      {capabilities.length === 0 ? null : (
        <p className="harness-instance-capabilities" data-testid={`harness-capabilities-${instance.id}`}>
          能力：{capabilities.join("、")}
        </p>
      )}
      {usable.selectable ? null : (
        <p className="harness-instance-blocked" data-testid={`harness-blocked-${instance.id}`} role="note">
          {usable.reason}
        </p>
      )}
    </li>
  );
}

export function HarnessPicker({
  workOrderId,
  version,
  orderState,
  instances,
  selection = null,
  select,
  canSelect,
  onSaved,
  onReload,
  queryClient,
  invalidateKeys = [],
}: HarnessPickerProps) {
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;
  const [draft, setDraft] = useState<PickerDraft>(() => defaultDraft(instances, selection));
  const [errors, setErrors] = useState<PickerFieldErrors>(NO_PICKER_ERRORS);
  const [failure, setFailure] = useState<PickerFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [stored, setStored] = useState<StoredSelection | null>(selection);

  const frozen = isFrozenState(orderState);
  const locked = !canSelect || frozen;
  const selected = instances.find((instance) => instance.id === draft.instanceId);
  const models = selected === undefined ? [] : modelsFor(selected);
  const noneUsable = instances.every((instance) => !instanceAvailability(instance).selectable);

  const chooseInstance = (instanceId: string) => {
    const instance = instances.find((candidate) => candidate.id === instanceId);
    setDraft((current) => ({
      ...current,
      instanceId,
      model: instance === undefined ? "" : initialModel(instance, stored),
    }));
    setErrors(NO_PICKER_ERRORS);
    setFailure(null);
  };

  const submit = async () => {
    if (locked) return;
    const next = validateDraft(draft, instances);
    setErrors(next);
    if (hasPickerErrors(next)) return;
    if (selected === undefined) return;

    setSaving(true);
    setFailure(null);
    try {
      const saved = await select({
        workOrderId,
        instanceId: selected.id,
        // The revision that was on screen. An instance edited meanwhile answers
        // with STALE_VERSION instead of quietly running something else.
        configRevision: selected.configVersion,
        model: draft.model,
        expectedVersion: version,
        ...(draft.reason.trim() === "" ? {} : { reason: draft.reason.trim() }),
      });
      setStored(saved);
      for (const queryKey of invalidateKeys) {
        void client.invalidateQueries({ queryKey: queryKey as unknown[] });
      }
      onSaved?.(saved);
    } catch (error) {
      const classified = classifyPickerFailure(error);
      setFailure(classified);
      if (classified.field !== null && !classified.stale) {
        setErrors((current) => ({ ...current, [classified.field as keyof PickerFieldErrors]: classified.message }));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="harness-picker" aria-labelledby="harness-picker-heading" data-testid="harness-picker">
      <h2 id="harness-picker-heading">选择执行实例</h2>
      <p className="harness-picker-meta" data-testid="harness-picker-meta">
        工单版本 {version}
        {orderState === undefined ? "" : ` · 工单状态 ${orderState}`}
        {canSelect ? null : "（只读：你的项目角色不能派工）"}
      </p>

      {frozen ? (
        <p className="harness-picker-frozen" data-testid="harness-picker-frozen" role="note">
          工单已进入「{orderState}」，不能更改执行实例；请等本次运行结束后再改派。
        </p>
      ) : null}

      {stored === null ? (
        <p className="harness-picker-none" data-testid="harness-picker-none">
          尚未选择执行实例，派工前必须选定。
        </p>
      ) : (
        <p className="harness-picker-current" data-testid="harness-picker-current">
          当前选择：{stored.instanceName} · 配置版本 {stored.configVersion} · 模型 {stored.model}
          {stored.reasoningEffort == null ? "" : ` · 思考强度 ${stored.reasoningEffort}`}
        </p>
      )}

      {instances.length === 0 ? (
        <p className="harness-picker-empty" data-testid="harness-picker-empty" role="alert">
          还没有登记任何执行实例，请先由管理员在实例目录中登记并完成探测。
        </p>
      ) : null}

      {instances.length > 0 && noneUsable ? (
        <p className="harness-picker-empty" data-testid="harness-picker-unusable" role="alert">
          所有实例当前都不能派工，原因见下方每一条。
        </p>
      ) : null}

      {failure === null ? null : (
        <p className="harness-picker-failure" data-testid="harness-picker-failure" role="alert">
          {failure.message}
        </p>
      )}
      {failure?.stale === true && onReload !== undefined ? (
        <button type="button" className="harness-picker-reload" onClick={onReload}>
          重新载入
        </button>
      ) : null}

      <ul className="harness-instance-list">
        {instances.map((instance) => (
          <InstanceRow
            key={instance.id}
            instance={instance}
            checked={draft.instanceId === instance.id}
            disabled={locked}
            onSelect={() => chooseInstance(instance.id)}
          />
        ))}
      </ul>
      {errors.instanceId === null ? null : (
        <p className="harness-picker-error" data-testid="harness-picker-error-instanceId" role="alert">
          {errors.instanceId}
        </p>
      )}

      {selected === undefined ? null : (
        <div className="harness-model">
          <label htmlFor="harness-model">
            模型
            {models.length === 0 ? "（该实例没有可用模型）" : ""}
          </label>
          <select
            id="harness-model"
            name="harness-model"
            value={draft.model}
            disabled={locked || models.length === 0}
            aria-invalid={errors.model !== null}
            onChange={(event) => {
              const model = event.target.value;
              setDraft((current) => ({ ...current, model }));
              setErrors((current) => ({ ...current, model: null }));
            }}
          >
            {models.length === 0 ? <option value="">无可用模型</option> : null}
            {models.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
          {errors.model === null ? null : (
            <p className="harness-picker-error" data-testid="harness-picker-error-model" role="alert">
              {errors.model}
            </p>
          )}
          <p className="harness-hint">
            选择时会把实例的配置版本一起钉住；实例配置之后被修改，本次选择会被拒绝而不是静默换用新配置。
          </p>
        </div>
      )}

      {locked ? null : (
        <div className="harness-picker-actions">
          <label htmlFor="harness-reason">改派理由（可选，记入审计）</label>
          <textarea
            id="harness-reason"
            name="harness-reason"
            rows={2}
            value={draft.reason}
            onChange={(event) => {
              const reason = event.target.value;
              setDraft((current) => ({ ...current, reason }));
            }}
          />
          <button type="button" onClick={() => void submit()} disabled={saving}>
            {saving ? "正在保存…" : "保存选择"}
          </button>
        </div>
      )}
    </section>
  );
}

export function createHarnessPickerRoute(
  options: HarnessPickerProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const { path = "/work-orders/:workOrderId/harness", label = "执行实例", order = 5, ...props } = options;
  return { path, label, order, element: <HarnessPicker {...props} /> };
}
