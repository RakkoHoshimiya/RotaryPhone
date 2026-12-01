/**
 * Creating a project is the one write that happens before a project exists, so
 * this module has to answer three questions the server cannot answer for it:
 *
 * 1. **Is the form even there?** A person with no permission to create projects
 *    must not be shown a button that will fail. The entry is gated on a
 *    capability the caller computes from the session (RP-F12 returns the role);
 *    the server still re-checks, this is only about not lying to the user.
 * 2. **Is this a legal slug?** The rules are duplicated from
 *    `code/apps/api/src/projects/create.ts` on purpose: a round trip per
 *    keystroke is worse, and a mismatch shows up as a server `VALIDATION_FAILED`
 *    rendered next to the offending field.
 * 3. **What happens on a duplicate slug?** That is the one failure users hit
 *    routinely, so it gets its own message pointing at the slug field, not a
 *    generic banner.
 *
 * The creator automatically becomes `owner` — that is `createProject`'s contract
 * on the server (RP-F05), so this form does not ask for a role.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import { PROJECT_LIST_QUERY_KEY, projectPath } from "./project-list.tsx";
import type { ShellRoute } from "../shell.tsx";

export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const NAME_MAX = 120;
export const SLUG_MAX = 63;

/** Slug rules, mirrored from the server so the field can complain immediately. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Slugs that collide with infrastructure paths in a normal deployment. Allowing
 * one makes the project unreachable in at least one of the two.
 */
export const RESERVED_SLUGS: readonly string[] = ["api", "health", "assets", "static"];

/** A short curated list; the field accepts any zone the runtime knows. */
export const SUGGESTED_TIME_ZONES: readonly string[] = [
  "Asia/Shanghai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Los_Angeles",
  "UTC",
];

export interface ProjectDraft {
  name: string;
  slug: string;
  timeZone: string;
}

export interface CreatedProject {
  id: string;
  slug: string;
  name: string;
  timeZone: string;
}

export type ProjectCreator = (draft: ProjectDraft) => Promise<CreatedProject>;

export interface FieldErrors {
  name: string | null;
  slug: string | null;
  timeZone: string | null;
}

export const NO_FIELD_ERRORS: FieldErrors = { name: null, slug: null, timeZone: null };

/**
 * Derive a candidate slug from the project name.
 *
 * Non-ASCII names produce an empty result on purpose — transliterating a Chinese
 * name into pinyin behind the user's back produces a slug they cannot predict or
 * remember. An empty suggestion leaves the field blank and visible.
 */
export function slugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

export function validateName(raw: string): string | null {
  const name = raw.trim();
  if (name === "") return "项目名称不能为空。";
  if (name.length > NAME_MAX) return `项目名称最长为 ${NAME_MAX} 个字符。`;
  return null;
}

export function validateSlug(raw: string): string | null {
  const slug = raw.trim().toLowerCase();
  if (slug === "") return "slug 不能为空。";
  if (slug.length > SLUG_MAX) return `slug 最长为 ${SLUG_MAX} 个字符。`;
  if (!SLUG_PATTERN.test(slug) || slug.includes("--")) {
    return "slug 只能包含小写字母、数字与单个连字符，且首尾须为字母或数字。";
  }
  if (RESERVED_SLUGS.includes(slug)) return `slug 不能使用保留字：${slug}。`;
  return null;
}

export function validateTimeZone(raw: string): string | null {
  const timeZone = raw.trim();
  if (timeZone === "") return "项目时区不能为空。";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return `未知的 IANA 时区：${timeZone}。`;
  }
  return null;
}

export function validateDraft(draft: ProjectDraft): FieldErrors {
  return {
    name: validateName(draft.name),
    slug: validateSlug(draft.slug),
    timeZone: validateTimeZone(draft.timeZone),
  };
}

export function hasErrors(errors: FieldErrors): boolean {
  return errors.name !== null || errors.slug !== null || errors.timeZone !== null;
}

/** Best-guess zone for a browser, used only as the form's initial value. */
export function detectTimeZone(): string {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone !== "" ? zone : DEFAULT_TIME_ZONE;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/**
 * Default creator: `POST /api/v1/projects`.
 *
 * Not via `createHttpClient`, for the same reason as the list loader — that
 * client speaks project-scoped paths only. Between the two modules the entire
 * pre-project surface is exactly two calls.
 */
export function createProjectCreator(
  options: {
    basePrefix?: string;
    fetch?: (input: string, init: RequestInit) => Promise<Response>;
    getAccessToken?: () => string | null | undefined;
    idempotencyKey?: () => string;
  } = {},
): ProjectCreator {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (draft) => {
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
    };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
    const key = options.idempotencyKey?.();
    if (key !== undefined && key !== "") headers["idempotency-key"] = key;

    const response = await fetchImpl(`${basePrefix}/projects`, {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify({
        name: draft.name,
        slug: draft.slug,
        timeZone: draft.timeZone,
      }),
    });
    const requestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const code = typeof record.code === "string" ? (record.code as never) : "INTERNAL";
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status === 409
              ? "conflict"
              : response.status === 422
                ? "invalid"
                : response.status >= 500
                  ? "server"
                  : "unknown";
      throw new ApiRequestError({
        code,
        status: response.status,
        kind,
        message: typeof record.message === "string" && record.message !== "" ? record.message : "创建项目失败。",
        requestId: typeof record.requestId === "string" ? record.requestId : requestId,
        details: record.details,
        retryable: response.status >= 500,
      });
    }
    const project = unwrapProject(body);
    if (project === null) {
      throw new ApiRequestError({
        code: "UNPARSEABLE_RESPONSE",
        status: response.status,
        kind: "unknown",
        message: "服务返回的项目信息不完整。",
        requestId,
        retryable: false,
      });
    }
    return project;
  };
}

/** Accepts both a bare project object and a `{project: {...}}` envelope. */
export function unwrapProject(body: unknown): CreatedProject | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  const candidate =
    typeof record.project === "object" && record.project !== null
      ? (record.project as Record<string, unknown>)
      : record;
  if (typeof candidate.id !== "string" || candidate.id === "") return null;
  return {
    id: candidate.id,
    slug: typeof candidate.slug === "string" ? candidate.slug : "",
    name: typeof candidate.name === "string" ? candidate.name : "",
    timeZone: typeof candidate.timeZone === "string" ? candidate.timeZone : "",
  };
}

/**
 * A duplicate slug is the routine failure, so it is turned into a field message
 * the user can act on: change the slug, not "try again".
 */
export function conflictToFieldError(error: unknown, draft: ProjectDraft): { slug: string | null; banner: string | null } {
  if (!isApiRequestError(error) || error.kind !== "conflict") {
    return { slug: null, banner: toDisplayMessage(error) };
  }
  const details = error.details as { field?: unknown } | undefined;
  const onSlug =
    (details !== undefined && details !== null && details.field === "slug") ||
    /slug/i.test(error.message);
  if (!onSlug) return { slug: null, banner: toDisplayMessage(error) };
  return {
    slug: `slug「${draft.slug}」已被占用，请换一个。`,
    banner: null,
  };
}

export interface ProjectCreateProps {
  createProject: ProjectCreator;
  /**
   * Whether this session may create projects. `undefined` means "not known yet"
   * — the form is withheld rather than shown and then failing.
   */
  canCreate: boolean | undefined;
  queryClient?: QueryClient;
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
    <div className={`project-create-field${error === null ? "" : " is-invalid"}`}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        name: id,
        "aria-invalid": error !== null,
        "aria-describedby": describedBy,
      })}
      {hint === undefined ? null : (
        <p className="project-create-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error === null ? null : (
        <p className="project-create-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function ProjectCreateRoute({ createProject, canCreate, queryClient }: ProjectCreateProps) {
  const navigate = useNavigate();
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;

  const [draft, setDraft] = useState<ProjectDraft>(() => ({
    name: "",
    slug: "",
    timeZone: "",
  }));
  const [errors, setErrors] = useState<FieldErrors>(NO_FIELD_ERRORS);
  const [banner, setBanner] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const slugTouched = useRef(false);

  // The zone is read from the browser only after mount: doing it during render
  // makes the first client render differ from the server-rendered one.
  useEffect(() => {
    setDraft((current) => (current.timeZone === "" ? { ...current, timeZone: detectTimeZone() } : current));
  }, []);

  // Deliberately NOT gated on validation: a button that goes dead without saying
  // why leaves the user with no way to learn what is wrong. The click validates,
  // marks the fields, and explains itself. Only an in-flight request disables it,
  // which is what stops a double click from creating two projects.
  const canSubmit = canCreate === true && !submitting;

  if (canCreate === false || canCreate === undefined) {
    // No entry point at all: rendering a disabled button invites the user to
    // look for a way to enable it, and there is none.
    return (
      <section className="project-create-gate" data-testid="project-create-gate" role="status">
        <h2>只有平台管理员可以创建项目</h2>
        <p>请联系平台管理员为你开通建项目权限，或让已有项目的负责人把你加入成员。</p>
      </section>
    );
  }

  const submit = async () => {
    const next = validateDraft(draft);
    setErrors(next);
    if (hasErrors(next)) {
      setBanner("请先修正标出的字段。");
      return;
    }
    setSubmitting(true);
    setBanner(null);
    try {
      const created = await createProject({
        name: draft.name.trim(),
        slug: draft.slug.trim().toLowerCase(),
        timeZone: draft.timeZone.trim(),
      });
      // The new project must appear in the list the user came from.
      void client.invalidateQueries({ queryKey: PROJECT_LIST_QUERY_KEY });
      await navigate(projectPath(created.id));
    } catch (error) {
      const fieldError = conflictToFieldError(error, draft);
      if (fieldError.slug !== null) {
        setErrors((current) => ({ ...current, slug: fieldError.slug }));
        setBanner("项目名称或 slug 需要调整。");
      } else {
        setBanner(fieldError.banner);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="project-create" aria-labelledby="project-create-heading">
      <h2 id="project-create-heading">新建项目</h2>
      <p className="project-create-lead">创建后你将成为该项目的负责人，可以邀请成员并开始排期。</p>
      {banner === null ? null : (
        <p className="project-create-banner" data-testid="project-create-banner" role="alert">
          {banner}
        </p>
      )}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field id="name" label="项目名称" hint={`最多 ${NAME_MAX} 个字符。`} error={errors.name}>
          {(props) => (
            <input
              {...props}
              type="text"
              autoComplete="off"
              value={draft.name}
              onChange={(event) => {
                const name = event.target.value;
                setDraft((current) => {
                  // The slug follows the name until the user edits it, then it
                  // stops: silently rewriting a slug someone typed is worse than
                  // leaving it wrong and visible.
                  const nextSlug = slugTouched.current ? current.slug : slugFromName(name);
                  return { ...current, name, slug: nextSlug };
                });
                setErrors((current) => ({ ...current, name: null }));
              }}
            />
          )}
        </Field>

        <Field
          id="slug"
          label="slug（项目地址标识）"
          hint="小写字母、数字与连字符，首尾须为字母或数字；创建后不可修改。"
          error={errors.slug}
        >
          {(props) => (
            <input
              {...props}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={draft.slug}
              onChange={(event) => {
                slugTouched.current = true;
                const slug = event.target.value;
                setDraft((current) => ({ ...current, slug }));
                setErrors((current) => ({ ...current, slug: null }));
              }}
            />
          )}
        </Field>

        <Field
          id="timeZone"
          label="项目时区"
          hint="排期与日期一律按该时区解释；默认取当前浏览器时区。"
          error={errors.timeZone}
        >
          {(props) => (
            <>
              <input
                {...props}
                type="text"
                autoComplete="off"
                spellCheck={false}
                list="project-create-time-zones"
                value={draft.timeZone}
                onChange={(event) => {
                  const timeZone = event.target.value;
                  setDraft((current) => ({ ...current, timeZone }));
                  setErrors((current) => ({ ...current, timeZone: null }));
                }}
              />
              <datalist id="project-create-time-zones">
                {SUGGESTED_TIME_ZONES.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            </>
          )}
        </Field>

        <div className="project-create-actions">
          <button type="submit" disabled={!canSubmit}>
            {submitting ? "正在创建…" : "创建项目"}
          </button>
          <button type="button" className="project-create-cancel" onClick={() => void navigate("/")}>
            取消
          </button>
        </div>
      </form>
    </section>
  );
}

export function createProjectCreateRoute(
  options: ProjectCreateProps & { path?: string; label?: string; order?: number },
) {
  const { path = "/projects/new", label = "新建项目", order = 1, ...props } = options;
  const route: ShellRoute = {
    path,
    label,
    order,
    element: <ProjectCreateRoute {...props} />,
  };
  return route;
}
