// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  DEFAULT_TIME_ZONE,
  ProjectCreateRoute,
  conflictToFieldError,
  createProjectCreateRoute,
  createProjectCreator,
  detectTimeZone,
  slugFromName,
  unwrapProject,
  validateDraft,
  validateName,
  validateSlug,
  validateTimeZone,
  type ProjectCreator,
  type ProjectDraft,
} from "@rotaryphone/web/projects/project-create";

type Gate = "allowed" | "denied" | "unknown";

function renderCreate(createProject: ProjectCreator, gateState: Gate = "allowed") {
  // A boolean default would swallow `undefined`, which is exactly the state
  // ("permission not known yet") the gate has to distinguish.
  const gate = gateState === "allowed" ? true : gateState === "denied" ? false : undefined;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Landed() {
    const location = useLocation();
    return createElement("div", { "data-testid": "landed" }, location.pathname);
  }
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  render(
    createElement(
      MemoryRouter,
      { initialEntries: ["/projects/new"] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: "/projects/new",
          element: createElement(ProjectCreateRoute, { createProject, canCreate: gate }),
        }),
        createElement(Route, { path: "/projects/:projectId", element: createElement(Landed) }),
      ),
    ),
    { wrapper },
  );
  return { queryClient };
}

async function fillForm(values: Partial<ProjectDraft>) {
  if (values.name !== undefined) {
    const name = screen.getByLabelText("项目名称");
    await userEvent.clear(name);
    if (values.name !== "") await userEvent.type(name, values.name);
  }
  if (values.slug !== undefined) {
    const slug = screen.getByLabelText(/slug/);
    await userEvent.clear(slug);
    if (values.slug !== "") await userEvent.type(slug, values.slug);
  }
  if (values.timeZone !== undefined) {
    const zone = screen.getByLabelText("项目时区");
    await userEvent.clear(zone);
    if (values.timeZone !== "") await userEvent.type(zone, values.timeZone);
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RP-U24 slug derivation", () => {
  it("turns a latin name into a slug", () => {
    expect(slugFromName("Apollo Program")).toBe("apollo-program");
    expect(slugFromName("  Apollo  ")).toBe("apollo");
    expect(slugFromName("A/B  C")).toBe("a-b-c");
  });

  it("leaves a non-latin name without a slug instead of inventing pinyin", () => {
    // A transliteration the user cannot predict is worse than an empty field.
    expect(slugFromName("阿波罗计划")).toBe("");
  });

  it("never produces a leading or trailing hyphen", () => {
    expect(slugFromName("--Apollo--")).toBe("apollo");
  });
});

describe("RP-U24 field validation mirrors the server", () => {
  it("accepts the shapes the server accepts", () => {
    expect(validateName("阿波罗")).toBeNull();
    expect(validateSlug("apollo-2")).toBeNull();
    expect(validateSlug("Apollo".toLowerCase())).toBeNull();
    expect(validateTimeZone("Europe/Berlin")).toBeNull();
  });

  it("rejects the shapes the server rejects", () => {
    expect(validateName("   ")).toMatch(/不能为空/);
    expect(validateSlug("-bad")).toMatch(/小写字母/);
    expect(validateSlug("a--b")).toMatch(/连字符/);
    expect(validateSlug("api")).toMatch(/保留字/);
    expect(validateSlug("a".repeat(64))).toMatch(/最长/);
    expect(validateTimeZone("Mars/Olympus")).toMatch(/未知的 IANA 时区/);
    expect(validateName("名".repeat(121))).toMatch(/最长/);
  });

  it("reports all three fields at once so the user does not fix them one by one", () => {
    const errors = validateDraft({ name: "", slug: "", timeZone: "Nowhere/Land" });
    expect(errors.name).not.toBeNull();
    expect(errors.slug).not.toBeNull();
    expect(errors.timeZone).not.toBeNull();
  });

  it("falls back to a real zone when the browser reports none", () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "",
    } as Intl.ResolvedDateTimeFormatOptions);
    expect(detectTimeZone()).toBe(DEFAULT_TIME_ZONE);
    spy.mockRestore();
  });
});

describe("RP-U24 the entry point is gated", () => {
  it("shows no form at all without permission", () => {
    renderCreate(vi.fn(), "denied");
    expect(screen.getByTestId("project-create-gate")).toBeTruthy();
    // No disabled button: there is nothing the user could do to enable it.
    expect(screen.queryByRole("button", { name: "创建项目" })).toBeNull();
    expect(screen.queryByLabelText("项目名称")).toBeNull();
  });

  it("withholds the form while permission is still unknown", () => {
    renderCreate(vi.fn(), "unknown");
    expect(screen.getByTestId("project-create-gate")).toBeTruthy();
  });

  it("shows the form when the session may create projects", () => {
    renderCreate(vi.fn(), "allowed");
    expect(screen.getByLabelText("项目名称")).toBeTruthy();
    expect(screen.queryByTestId("project-create-gate")).toBeNull();
  });
});

describe("RP-U24 submit", () => {
  it("sends the draft and navigates to the new project by id", async () => {
    const createProject = vi.fn(async (draft: ProjectDraft) => ({
      id: "99999999-9999-4999-8999-999999999999",
      slug: draft.slug,
      name: draft.name,
      timeZone: draft.timeZone,
    }));
    const { queryClient } = renderCreate(createProject);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await fillForm({ name: "Apollo", timeZone: "UTC" });
    // The slug followed the name until someone types in it.
    expect((screen.getByLabelText(/slug/) as HTMLInputElement).value).toBe("apollo");

    await userEvent.click(screen.getByRole("button", { name: "创建项目" }));

    expect(await screen.findByTestId("landed")).toBeTruthy();
    expect(screen.getByTestId("landed").textContent).toBe(
      "/projects/99999999-9999-4999-8999-999999999999",
    );
    expect(createProject).toHaveBeenCalledWith({ name: "Apollo", slug: "apollo", timeZone: "UTC" });
    // The list the user came from must show the new project.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["projects", "list"] });
  });

  it("does not send an invalid form and marks every bad field", async () => {
    const createProject = vi.fn();
    renderCreate(createProject as unknown as ProjectCreator);

    await fillForm({ name: "", slug: "a--b", timeZone: "Nowhere/Land" });
    await userEvent.click(screen.getByRole("button", { name: "创建项目" }));

    expect(createProject).not.toHaveBeenCalled();
    const alerts = screen.getAllByRole("alert").map((node) => node.textContent ?? "");
    expect(alerts.join(" ")).toMatch(/项目名称不能为空/);
    expect(alerts.join(" ")).toMatch(/连字符/);
    expect(alerts.join(" ")).toMatch(/未知的 IANA 时区/);
  });

  it("keeps the typed slug when the name changes afterwards", async () => {
    renderCreate(vi.fn(), "allowed");
    await fillForm({ name: "Apollo" });
    await fillForm({ slug: "apollo-custom" });
    await fillForm({ name: "Apollo Two" });
    expect((screen.getByLabelText(/slug/) as HTMLInputElement).value).toBe("apollo-custom");
  });

  it("turns a duplicate slug into a field message instead of a dead-end banner", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const createProject = vi.fn(async () => {
      throw new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "项目 slug 已被占用：apollo",
        details: { field: "slug" },
        retryable: false,
      });
    });
    renderCreate(createProject as unknown as ProjectCreator);

    await fillForm({ name: "Apollo", timeZone: "UTC" });
    await userEvent.click(screen.getByRole("button", { name: "创建项目" }));

    const alert = await screen.findByText(/已被占用，请换一个/);
    expect(alert.textContent).toContain("apollo");
    // And the user stays on the form, with the slug still editable.
    expect((screen.getByLabelText(/slug/) as HTMLInputElement).value).toBe("apollo");
    expect(screen.queryByTestId("landed")).toBeNull();
  });

  it("shows a generic banner for failures that are not about the slug", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const createProject = vi.fn(async () => {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "boom",
        retryable: true,
      });
    });
    renderCreate(createProject as unknown as ProjectCreator);
    await fillForm({ name: "Apollo", timeZone: "UTC" });
    await userEvent.click(screen.getByRole("button", { name: "创建项目" }));

    const banner = await screen.findByTestId("project-create-banner");
    expect(banner.textContent).toBe("服务暂时不可用，请稍后重试。");
    expect(screen.getByRole("button", { name: "创建项目" })).toBeTruthy();
  });

  it("disables submit while a request is in flight so one click makes one project", async () => {
    let release: ((value: { id: string; slug: string; name: string; timeZone: string }) => void) | null = null;
    const createProject = vi.fn(
      () =>
        new Promise<{ id: string; slug: string; name: string; timeZone: string }>((resolve) => {
          release = resolve;
        }),
    );
    renderCreate(createProject as unknown as ProjectCreator);
    await fillForm({ name: "Apollo", timeZone: "UTC" });

    const submit = screen.getByRole("button", { name: "创建项目" });
    await userEvent.click(submit);
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));
    // A second click while pending must not fire a second POST.
    await userEvent.click(screen.getByRole("button", { name: "正在创建…" }));
    expect(createProject).toHaveBeenCalledTimes(1);

    release!({ id: "abc", slug: "apollo", name: "Apollo", timeZone: "UTC" });
    await screen.findByTestId("landed");
  });
});

describe("RP-U24 response and error mapping", () => {
  it("accepts both a bare project and a wrapped one", () => {
    const bare = unwrapProject({ id: "a", slug: "s", name: "n", timeZone: "UTC" });
    expect(bare?.id).toBe("a");
    const wrapped = unwrapProject({ project: { id: "b", slug: "s", name: "n", timeZone: "UTC" } });
    expect(wrapped?.id).toBe("b");
    expect(unwrapProject({ slug: "s" })).toBeNull();
    expect(unwrapProject(null)).toBeNull();
  });

  it("surfaces only slug conflicts on the slug field", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const draft: ProjectDraft = { name: "n", slug: "taken", timeZone: "UTC" };
    const slugConflict = new ApiRequestError({
      code: "CONFLICT",
      status: 409,
      kind: "conflict",
      message: "项目 slug 已被占用：taken",
      details: { field: "slug" },
      retryable: false,
    });
    const mapped = conflictToFieldError(slugConflict, draft);
    expect(mapped.slug).toBe("slug「taken」已被占用，请换一个。");
    expect(mapped.banner).toBeNull();

    // A conflict about something else must not be blamed on the slug.
    const other = conflictToFieldError(
      new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "项目已存在",
        details: { field: "name" },
        retryable: false,
      }),
      draft,
    );
    expect(other.slug).toBeNull();
    expect(other.banner).not.toBeNull();
  });

  it("posts name, slug and timeZone, and carries the token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const creator = createProjectCreator({
      getAccessToken: () => "tok-3",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({ id: "p-1", slug: "apollo", name: "Apollo", timeZone: "UTC" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });
    const created = await creator({ name: "Apollo", slug: "apollo", timeZone: "UTC" });
    expect(created.id).toBe("p-1");
    expect(calls[0]!.url).toBe("/api/v1/projects");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok-3");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      name: "Apollo",
      slug: "apollo",
      timeZone: "UTC",
    });
  });

  it("maps a 409 to a conflict carrying the server's details", async () => {
    const creator = createProjectCreator({
      fetch: async () =>
        new Response(JSON.stringify({ code: "CONFLICT", message: "slug 重复", details: { field: "slug" } }), {
          status: 409,
        }),
    });
    await expect(creator({ name: "n", slug: "s", timeZone: "UTC" })).rejects.toMatchObject({
      kind: "conflict",
      details: { field: "slug" },
    });
  });

  it("refuses to navigate when the server echoes an incomplete project", async () => {
    const creator = createProjectCreator({
      fetch: async () => new Response(JSON.stringify({ slug: "s" }), { status: 201 }),
    });
    await expect(creator({ name: "n", slug: "s", timeZone: "UTC" })).rejects.toMatchObject({
      code: "UNPARSEABLE_RESPONSE",
    });
  });

  it("exports a route object whose path is not baked into the module", () => {
    const route = createProjectCreateRoute({ createProject: vi.fn() as unknown as ProjectCreator, canCreate: true });
    expect(route.path).toBe("/projects/new");
    const custom = createProjectCreateRoute({
      createProject: vi.fn() as unknown as ProjectCreator,
      canCreate: true,
      path: "/new",
    });
    expect(custom.path).toBe("/new");
  });
});
