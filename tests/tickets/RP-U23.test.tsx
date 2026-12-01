// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  CAPABILITY_FLAGS,
  CAPABILITY_LABELS,
  CONFIG_UNAVAILABLE,
  HEALTH_LABELS,
  HEALTH_REASON_LABELS,
  INSTANCES_QUERY_KEY,
  InstancesPage,
  KIND_LABELS,
  MAX_ARGS,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  canWriteInstances,
  classifyInstancesFailure,
  classifySaveFailure,
  createInstanceSaver,
  createInstancesLoader,
  createInstancesRoute,
  createProbeRequester,
  describeProbe,
  dispatchBlocker,
  draftOf,
  normalizeInstance,
  normalizeInstanceList,
  parseArgs,
  parseNames,
  probeIsStale,
  secretMaterialIn,
  toConfigPayload,
  validateDraft,
  writeRefusal,
  type ConfigDraft,
  type InstanceRow,
  type InstanceSaver,
  type ProbeRequester,
} from "@rotaryphone/web/harness/instances-page";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

/** A row as the API hands it over: references only, no material. */
function instance(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "codex-local",
    kind: "codex",
    enabled: true,
    revision: 3,
    configVersion: 2,
    config: {
      executable: "/usr/local/bin/codex",
      args: ["--max-turns", "8"],
      imageDigest: null,
      envRefs: ["CODEX_HOME"],
      credentialRef: "codex-prod",
      concurrency: 4,
      model: "gpt-5-codex",
      reasoningEffort: "medium",
    },
    capabilities: {
      "session.resume": true,
      "activity.stream": true,
      "approval.request": false,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": false,
    },
    health: {
      status: "ready",
      reasonCode: null,
      probedAt: "2026-11-30T02:00:00.000Z",
      updatedAt: "2026-11-30T02:00:00.000Z",
      configVersion: 2,
    },
    ...overrides,
  };
}

function row(overrides: Record<string, unknown> = {}): InstanceRow {
  return normalizeInstance(instance(overrides));
}

function configRead(model: string): {
  executable: string;
  args: readonly string[];
  imageDigest: string | null;
  envRefs: readonly string[];
  credentialRef: string | null;
  concurrency: number;
  model: string | null;
  reasoningEffort: string | null;
} {
  return {
    executable: "/usr/local/bin/codex",
    args: [],
    imageDigest: null,
    envRefs: [],
    credentialRef: null,
    concurrency: 2,
    model,
    reasoningEffort: null,
  };
}

function renderPage(options: {
  rows: InstanceRow[];
  saver?: InstanceSaver;
  requestProbe?: ProbeRequester;
  canWrite?: boolean;
  writeRefusalMessage?: string;
  platformAdminCount?: number;
  onSaved?: (saved: InstanceRow) => void;
} = { rows: [] }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  const saved: InstanceRow[] = [];
  const element = createElement(
    QueryClientProvider,
    { client },
    createElement(
      MemoryRouter,
      {},
      createElement(InstancesPage, {
        loader: async () => options.rows,
        saver: options.saver,
        requestProbe: options.requestProbe,
        canWrite: options.canWrite ?? true,
        writeRefusalMessage: options.writeRefusalMessage,
        platformAdminCount: options.platformAdminCount,
        onSaved: (savedRow: InstanceRow) => {
          saved.push(savedRow);
          options.onSaved?.(savedRow);
        },
      }),
    ),
  );
  render(element);
  return { client, saved };
}

describe("RP-U23 instance vocabulary", () => {
  it("labels every health status", () => {
    expect(Object.keys(HEALTH_LABELS).sort()).toEqual(
      ["degraded", "ready", "unavailable", "unknown"].sort(),
    );
    expect(HEALTH_LABELS.unknown).toBe("尚未探测");
    expect(HEALTH_LABELS.ready).toBe("可派发");
  });

  it("explains every reason code with an actionable sentence", () => {
    for (const code of [
      "INSTALL_MISSING",
      "VERSION_MISMATCH",
      "PROTOCOL_INCOMPATIBLE",
      "AUTH_MISSING",
      "MODEL_UNLISTED",
      "WORKSPACE_FAILED",
      "CAPABILITY_MISSING",
      "CONCURRENCY_EXHAUSTED",
      "PROBE_STALE",
    ]) {
      const sentence = HEALTH_REASON_LABELS[code];
      expect(typeof sentence).toBe("string");
      // "unavailable" alone sends the operator elsewhere; each sentence has to
      // say what the state means, not just restate the code.
      expect((sentence as string).length).toBeGreaterThan(8);
      expect(sentence).toContain("：");
    }
  });

  it("labels capabilities and kinds", () => {
    for (const flag of CAPABILITY_FLAGS) {
      expect(typeof CAPABILITY_LABELS[flag]).toBe("string");
    }
    expect(KIND_LABELS["codex"]).toBe("Codex");
    expect(KIND_LABELS["deepseek-acp"]).toBe("DeepSeek ACP");
  });

  it("names one query key so refetches share a cache entry", () => {
    expect(INSTANCES_QUERY_KEY).toEqual(["harness", "instances"]);
  });
});

describe("RP-U23 credential values never reach the page", () => {
  it("recognises token material in free text", () => {
    expect(secretMaterialIn("ghp_abcdefghijklmnop")).not.toBeNull();
    expect(secretMaterialIn("-----BEGIN OPENSSH PRIVATE KEY-----")).not.toBeNull();
    expect(secretMaterialIn("--api-key=abc123")).not.toBeNull();
    expect(secretMaterialIn("api_key: abc123")).not.toBeNull();
    // Ordinary arguments are not credentials; refusing them would push people
    // into one unsplit blob, which is worse.
    expect(secretMaterialIn("--max-turns=8")).toBeNull();
    expect(secretMaterialIn("/usr/local/bin/codex")).toBeNull();
    expect(secretMaterialIn("")).toBeNull();
  });

  it("refuses a draft whose executable holds a token", () => {
    const problems = validateDraft({
      ...draftOf(row()),
      executable: "ghp_realtokenvalue",
    });
    expect(problems.some((problem) => problem.field === "executable")).toBe(true);
  });

  it("refuses credential material in args and points at envRefs", () => {
    const problems = validateDraft({
      ...draftOf(row()),
      args: ["--token=abcdef"],
    });
    const hit = problems.find((problem) => problem.field === "args");
    expect(hit).toBeDefined();
    expect(hit?.message).toContain("envRefs");
  });

  it("demands an entry name, not a value, in credentialRef", () => {
    const problems = validateDraft({
      ...draftOf(row()),
      credentialRef: "sk-live-abcdefghijklmnop",
    });
    expect(problems.some((problem) => problem.field === "credentialRef")).toBe(true);
  });

  it("withholds a whole config that arrived carrying material", () => {
    const loaded = normalizeInstance(
      instance({
        config: {
          executable: "/usr/local/bin/codex",
          args: ["--api-key=abcdef"],
          imageDigest: null,
          envRefs: [],
          credentialRef: null,
          concurrency: 2,
          model: null,
          reasoningEffort: null,
        },
      }),
    );
    expect(loaded.withheld).not.toBeNull();
    expect(loaded.withheld).toContain("args");
    // Not blanked field by field: the rest of the row would still look like a
    // real setup the operator could copy.
    expect(loaded.config.executable).toBe(CONFIG_UNAVAILABLE);
    expect(loaded.config.args).toEqual([]);
  });

  it("never renders the withheld args in the page", async () => {
    renderPage({
      rows: [
        normalizeInstance(
          instance({
            config: {
              executable: "/usr/local/bin/codex",
              args: ["--api-key=supersecretvalue"],
              imageDigest: null,
              envRefs: [],
              credentialRef: null,
              concurrency: 2,
              model: null,
              reasoningEffort: null,
            },
          }),
        ),
      ],
    });
    await screen.findByTestId(/instance-withheld/);
    expect(document.body.textContent).not.toContain("supersecretvalue");
  });

  it("shows a reference field verbatim, because that is the point", async () => {
    renderPage({ rows: [row()] });
    const config = await screen.findByTestId(`instance-config-11111111-1111-4111-8111-111111111111`);
    expect(within(config).getByText("CODEX_HOME")).toBeInTheDocument();
    expect(within(config).getByText("codex-prod")).toBeInTheDocument();
  });
});

describe("RP-U23 an old probe never covers a new configuration", () => {
  it("treats a reading from an older version as stale", () => {
    const stale = row({ configVersion: 5, health: { status: "ready", reasonCode: null, configVersion: 2 } });
    expect(probeIsStale(stale)).toBe(true);
    const described = describeProbe(stale);
    expect(described.stale).toBe(true);
    // The badge drops back to "not probed": "ready" from two versions ago is not
    // permission to dispatch.
    expect(described.status).toBe("unknown");
    expect(described.label).toBe(HEALTH_LABELS.unknown);
    expect(described.reasonCode).toBe("PROBE_STALE");
    expect(described.detail).toContain("配置已更新到版本 5");
    expect(described.detail).toContain("版本 2");
  });

  it("keeps a ready reading when it matches the current version", () => {
    const fresh = row();
    expect(probeIsStale(fresh)).toBe(false);
    const described = describeProbe(fresh);
    expect(described.status).toBe("ready");
    expect(described.stale).toBe(false);
    expect(dispatchBlocker(fresh)).toBeNull();
  });

  it("blocks dispatch on a stale reading even when it said ready", () => {
    const stale = row({ configVersion: 9, health: { status: "ready", configVersion: 1 } });
    expect(dispatchBlocker(stale)).toContain("重新探测");
  });

  it("does not invent a reason when the instance was never probed", () => {
    const never = row({ health: { status: "unknown", reasonCode: null, configVersion: 2 } });
    const described = describeProbe(never);
    expect(described.stale).toBe(false);
    expect(described.label).toBe(HEALTH_LABELS.unknown);
    expect(described.detail).toContain("还没有探测结果");
  });

  it("keeps the failure reason for a degraded reading", () => {
    const degraded = row({
      health: { status: "degraded", reasonCode: "CONCURRENCY_EXHAUSTED", configVersion: 2 },
    });
    const described = describeProbe(degraded);
    expect(described.detail).toContain("并发已满");
    expect(dispatchBlocker(degraded)).toContain("降级");
  });

  it("renders the stale reading as not-current in the page", async () => {
    renderPage({
      rows: [row({ configVersion: 7, health: { status: "ready", reasonCode: null, configVersion: 3 } })],
    });
    const probe = await screen.findByTestId(`instance-probe-11111111-1111-4111-8111-111111111111`);
    expect(probe).toHaveAttribute("data-stale", "true");
    expect(probe.textContent).toContain("过期");
  });
});

describe("RP-U23 a user without write access cannot write", () => {
  it("refuses to hand write access to a service identity", () => {
    expect(canWriteInstances({ isPlatformAdmin: true, principalKind: "runner" })).toBe(false);
    expect(canWriteInstances({ isPlatformAdmin: true, principalKind: "coordinator" })).toBe(false);
    expect(canWriteInstances({ isPlatformAdmin: true, principalKind: "human" })).toBe(true);
    expect(canWriteInstances({ isPlatformAdmin: false, principalKind: "human" })).toBe(false);
  });

  it("explains an empty admin list as a deployment problem", () => {
    expect(writeRefusal(0)).toContain("platformAdmins");
    expect(writeRefusal(2)).toContain("平台管理员");
  });

  it("disables every mutating control for a reader", async () => {
    renderPage({ rows: [row()], canWrite: false, platformAdminCount: 1 });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    expect(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111")).toBeDisabled();
    expect(screen.getByTestId("instance-toggle-11111111-1111-4111-8111-111111111111")).toBeDisabled();
    expect(
      screen.getByTestId("instance-probe-11111111-1111-4111-8111-111111111111-action"),
    ).toBeDisabled();
    expect(screen.getByTestId("instances-readonly").textContent).toContain("只读");
  });

  it("says why writing is off when there are no admins", async () => {
    renderPage({ rows: [row()], canWrite: false, platformAdminCount: 0 });
    const notice = await screen.findByTestId("instances-readonly");
    expect(notice.textContent).toContain("platformAdmins");
  });

  it("lets an admin open the editor", async () => {
    const user = userEvent.setup();
    renderPage({ rows: [row()], canWrite: true, saver: async () => row() });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    expect(await screen.findByTestId("instance-editor-11111111-1111-4111-8111-111111111111"))
      .toBeInTheDocument();
  });

  it("does nothing when a reader somehow clicks a disabled control", async () => {
    const user = userEvent.setup();
    let saves = 0;
    renderPage({
      rows: [row()],
      canWrite: false,
      saver: async () => {
        saves += 1;
        return row();
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    expect(screen.queryByTestId("instance-editor-11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(saves).toBe(0);
  });
});

describe("RP-U23 saving", () => {
  it("sends the revision the form was built from", async () => {
    const user = userEvent.setup();
    const seen: { expectedRevision: number; config?: unknown }[] = [];
    renderPage({
      rows: [row({ revision: 6 })],
      saver: async (input) => {
        seen.push({ expectedRevision: input.expectedRevision, config: input.config });
        return row({ revision: 7, configVersion: 3 });
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    await user.click(screen.getByTestId("draft-save"));

    await waitFor(() => {
      expect(seen.length).toBe(1);
    });
    expect(seen[0]?.expectedRevision).toBe(6);
    expect(seen[0]?.config).toMatchObject({ executable: "/usr/local/bin/codex", concurrency: 4 });
  });

  it("reports a stale save as a refresh, not a generic failure", async () => {
    const user = userEvent.setup();
    renderPage({
      rows: [row()],
      saver: async () => {
        throw new ApiRequestError({
          code: "STALE_VERSION",
          status: 409,
          kind: "conflict",
          message: "执行实例已被修改（当前版本 9），请刷新后重试",
          retryable: true,
        });
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    await user.click(screen.getByTestId("draft-save"));
    const banner = await screen.findByTestId("instances-save-error");
    expect(banner).toHaveAttribute("data-stale", "true");
    expect(banner.textContent).toContain("刷新");
  });

  it("blocks the request when the draft is invalid", async () => {
    const user = userEvent.setup();
    let saves = 0;
    renderPage({
      rows: [row()],
      saver: async () => {
        saves += 1;
        return row();
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    const executable = screen.getByTestId("draft-executable");
    await user.clear(executable);
    await user.click(screen.getByTestId("draft-save"));

    expect(await screen.findByTestId("instances-problems")).toBeInTheDocument();
    expect(saves).toBe(0);
  });

  it("after saving, says the old probe is void", async () => {
    const user = userEvent.setup();
    const onSaved: InstanceRow[] = [];
    renderPage({
      rows: [row()],
      saver: async () => row({ revision: 4, configVersion: 3 }),
      onSaved: (saved) => onSaved.push(saved),
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-edit-11111111-1111-4111-8111-111111111111"));
    await user.click(screen.getByTestId("draft-save"));

    const notice = await screen.findByTestId("instances-notice");
    expect(notice.textContent).toContain("重新探测");
    expect(onSaved.length).toBe(1);
    expect(onSaved[0]?.configVersion).toBe(3);
  });

  it("toggles enabled without touching the config version", async () => {
    const user = userEvent.setup();
    const seen: { enabled?: boolean; expectedRevision: number; config?: unknown }[] = [];
    renderPage({
      rows: [row({ revision: 2 })],
      saver: async (input) => {
        seen.push({ enabled: input.enabled, expectedRevision: input.expectedRevision, config: input.config });
        return row({ enabled: false, revision: 3 });
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-toggle-11111111-1111-4111-8111-111111111111"));

    await waitFor(() => {
      expect(seen.length).toBe(1);
    });
    expect(seen[0]?.enabled).toBe(false);
    expect(seen[0]?.config).toBeUndefined();
  });

  it("records a probe request without claiming a result", async () => {
    const user = userEvent.setup();
    const asked: string[] = [];
    renderPage({
      rows: [row()],
      saver: async () => row(),
      requestProbe: async (instanceId) => {
        asked.push(instanceId);
        return { probeId: "probe-1", configVersion: 2 };
      },
    });
    await screen.findByTestId("instance-11111111-1111-4111-8111-111111111111");
    await user.click(screen.getByTestId("instance-probe-11111111-1111-4111-8111-111111111111-action"));

    const notice = await screen.findByTestId("instances-notice");
    expect(asked).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(notice.textContent).toContain("登记探测请求");
    // "Requested" must not read as "measured".
    expect(notice.textContent).toContain("等 runner 执行");
  });
});

describe("RP-U23 reading the catalog", () => {
  it("shows an empty catalog as a dispatch problem, not a blank page", async () => {
    renderPage({ rows: [] });
    const empty = await screen.findByTestId("instances-empty");
    expect(empty.textContent).toContain("无法派工");
  });

  it("counts what can actually be dispatched", async () => {
    renderPage({
      rows: [
        row({ name: "a", health: { status: "ready", configVersion: 2 } }),
        row({ name: "b", id: "22222222-2222-4222-8222-222222222222", enabled: false }),
        row({
          name: "c",
          id: "33333333-3333-4333-8333-333333333333",
          health: { status: "unavailable", reasonCode: "INSTALL_MISSING", configVersion: 2 },
        }),
      ],
    });
    await screen.findByTestId("instances-list");
    const counts = await screen.findByTestId("instances-counts");
    expect(counts.textContent).toContain("共 3 个实例");
    expect(counts.textContent).toContain("可派发 1 个");
  });

  it("drops rows without an id instead of rendering dead buttons", () => {
    const rows = normalizeInstanceList({
      instances: [
        instance(),
        { name: "no-id" },
        { id: "x" },
        instance({ id: "44444444-4444-4444-8444-444444444444", name: "second" }),
      ],
    });
    expect(rows.map((r) => r.name)).toEqual(["codex-local", "second"]);
  });

  it("classifies a forbidden read using the server's own sentence", () => {
    const failure = classifyInstancesFailure(
      new ApiRequestError({
        code: "FORBIDDEN",
        status: 403,
        kind: "forbidden",
        message: "只有项目负责人或管理员可以查看执行实例",
        retryable: false,
      }),
    );
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toContain("项目负责人");
    expect(failure.retryable).toBe(false);
  });

  it("classifies a network failure as retryable", () => {
    const failure = classifyInstancesFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "offline", retryable: true }),
    );
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
  });

  it("keeps a 422 message verbatim so the link can be fixed", () => {
    const failure = classifySaveFailure(
      new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "实例配置不能包含凭据或控制字符（字段 args）",
        retryable: false,
      }),
    );
    expect(failure.message).toContain("字段 args");
    expect(failure.stale).toBe(false);
  });
});

describe("RP-U23 loaders and transport", () => {
  it("reads the platform path, not a project path", async () => {
    const calls: string[] = [];
    const loader = createInstancesLoader({
      basePrefix: "/api/v1",
      fetch: async (input) => {
        calls.push(input);
        return new Response(JSON.stringify([instance()]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const rows = await loader();
    expect(calls).toEqual(["/api/v1/harness/instances"]);
    expect(rows[0]?.name).toBe("codex-local");
  });

  it("sends the revision on a patch", async () => {
    const seen: { url: string; method: string; body: string }[] = [];
    const saver = createInstanceSaver({
      basePrefix: "/api/v1",
      fetch: async (input, init) => {
        seen.push({ url: input, method: init.method ?? "", body: String(init.body ?? "") });
        return new Response(JSON.stringify(instance({ revision: 3 })), { status: 200 });
      },
    });
    const saved = await saver({
      instanceId: "abc",
      expectedRevision: 2,
      config: {
        executable: "/bin/codex",
        args: [],
        imageDigest: null,
        envRefs: [],
        credentialRef: null,
        concurrency: 1,
        model: null,
        reasoningEffort: null,
      },
    });
    expect(seen[0]?.url).toBe("/api/v1/harness/instances/abc");
    expect(seen[0]?.method).toBe("PATCH");
    expect(JSON.parse(seen[0]?.body ?? "{}")).toMatchObject({ expectedRevision: 2 });
    expect(saved.revision).toBe(3);
  });

  it("posts a probe request and returns the intent", async () => {
    const seen: string[] = [];
    const request = createProbeRequester({
      basePrefix: "/api/v1",
      fetch: async (input, init) => {
        seen.push(`${init.method} ${input}`);
        return new Response(JSON.stringify({ probeId: "p1", configVersion: 4 }), { status: 200 });
      },
    });
    const intent = await request("abc");
    expect(seen).toEqual(["POST /api/v1/harness/instances/abc/probe"]);
    expect(intent).toEqual({ probeId: "p1", configVersion: 4 });
  });

  it("turns a failed save into a typed error carrying the code", async () => {
    const saver = createInstanceSaver({
      basePrefix: "/api/v1",
      fetch: async () =>
        new Response(JSON.stringify({ code: "STALE_VERSION", message: "旧了" }), { status: 409 }),
    });
    await expect(
      saver({ instanceId: "abc", expectedRevision: 1, enabled: false }),
    ).rejects.toMatchObject({ code: "STALE_VERSION", status: 409 });
  });
});

describe("RP-U23 drafts", () => {
  it("parses args one per line and drops blanks", () => {
    expect(parseArgs("  --a  \n\n --b=2 \n")).toEqual(["--a", "--b=2"]);
  });

  it("parses env names with no repeats and keeps order", () => {
    expect(parseNames("HOME, PATH PATH\nUSER")).toEqual(["HOME", "PATH", "USER"]);
  });

  it("rejects a concurrency outside the server's band", () => {
    const low = validateDraft({ ...draftOf(row()), concurrency: MIN_CONCURRENCY - 1 });
    const high = validateDraft({ ...draftOf(row()), concurrency: MAX_CONCURRENCY + 1 });
    const fractional = validateDraft({ ...draftOf(row()), concurrency: 2.5 });
    expect(low.some((p) => p.field === "concurrency")).toBe(true);
    expect(high.some((p) => p.field === "concurrency")).toBe(true);
    expect(fractional.some((p) => p.field === "concurrency")).toBe(true);
  });

  it("rejects too many args", () => {
    const args = Array.from({ length: MAX_ARGS + 1 }, (_, i) => `--a${i}`);
    expect(validateDraft({ ...draftOf(row()), args }).some((p) => p.field === "args")).toBe(true);
  });

  it("requires a digest when an image is given", () => {
    expect(
      validateDraft({ ...draftOf(row()), imageDigest: "ghcr.io/x/y:latest" }).some(
        (p) => p.field === "imageDigest",
      ),
    ).toBe(true);
    expect(
      validateDraft({ ...draftOf(row()), imageDigest: `sha256:${"a".repeat(64)}` }),
    ).toEqual([]);
  });

  it("turns an empty optional field into null on the wire", () => {
    const payload = toConfigPayload({
      executable: "  /bin/codex ",
      args: ["--x"],
      imageDigest: "",
      envRefs: ["HOME"],
      credentialRef: "",
      concurrency: 2,
      model: "",
      reasoningEffort: "",
    });
    expect(payload.executable).toBe("/bin/codex");
    expect(payload.imageDigest).toBeNull();
    expect(payload.credentialRef).toBeNull();
    expect(payload.model).toBeNull();
    expect(payload.reasoningEffort).toBeNull();
  });

  it("accepts a clean draft", () => {
    expect(validateDraft(draftOf(row()))).toEqual([]);
  });

  it("builds the route without claiming the project scope", () => {
    const route = createInstancesRoute({ loader: async () => [], canWrite: false });
    expect(route.path).toBe("/harness/instances");
    expect(route.label).toBe("执行实例");
  });
});
