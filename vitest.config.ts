import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  esbuild: {
    // The app compiles JSX with the automatic runtime (tsconfig `jsx: react-jsx`);
    // vitest's esbuild default is the classic runtime and would need a global React.
    jsx: "automatic",
  },
  resolve: {
    alias: [
      {
        find: "@rotaryphone/contracts/documents/implementation-card",
        replacement: r("./packages/contracts/src/documents/implementation-card.ts"),
      },
      {
        find: "@rotaryphone/contracts/reporting/result",
        replacement: r("./packages/contracts/src/reporting/result.ts"),
      },
      {
        find: "@rotaryphone/contracts/quality/verification-result",
        replacement: r("./packages/contracts/src/quality/verification-result.ts"),
      },
      { find: "@rotaryphone/contracts", replacement: r("./packages/contracts/src/index.ts") },
      { find: "@rotaryphone/domain", replacement: r("./packages/domain/src/index.ts") },
      { find: "@rotaryphone/api/http/errors", replacement: r("./apps/api/src/http/errors.ts") },
      { find: "@rotaryphone/api/db/migrate", replacement: r("./apps/api/src/db/migrate.ts") },
      { find: "@rotaryphone/api/db/pool", replacement: r("./apps/api/src/db/pool.ts") },
      {
        find: "@rotaryphone/api/db/command-receipt",
        replacement: r("./apps/api/src/db/command-receipt.ts"),
      },
      { find: "@rotaryphone/api/db/lock-order", replacement: r("./apps/api/src/db/lock-order.ts") },
      { find: "@rotaryphone/api/auth/principal", replacement: r("./apps/api/src/auth/principal.ts") },
      {
        find: "@rotaryphone/api/auth/project-guard",
        replacement: r("./apps/api/src/auth/project-guard.ts"),
      },
      {
        find: "@rotaryphone/api/auth/identity-plugin",
        replacement: r("./apps/api/src/auth/identity-plugin.ts"),
      },
      { find: "@rotaryphone/api/projects/create", replacement: r("./apps/api/src/projects/create.ts") },
      {
        find: "@rotaryphone/api/events/project-log",
        replacement: r("./apps/api/src/events/project-log.ts"),
      },
      { find: "@rotaryphone/api/events/sse", replacement: r("./apps/api/src/events/sse.ts") },
      {
        find: "@rotaryphone/api/projects/membership",
        replacement: r("./apps/api/src/projects/membership.ts"),
      },
      { find: "@rotaryphone/api/projects/query", replacement: r("./apps/api/src/projects/query.ts") },
      { find: "@rotaryphone/api/repos/registry", replacement: r("./apps/api/src/repos/registry.ts") },
      { find: "@rotaryphone/api/repos/baseline", replacement: r("./apps/api/src/repos/baseline.ts") },
      {
        find: "@rotaryphone/api/harness/instances",
        replacement: r("./apps/api/src/harness/instances.ts"),
      },
      {
        find: "@rotaryphone/api/harness/probe-result",
        replacement: r("./apps/api/src/harness/probe-result.ts"),
      },
      {
        find: "@rotaryphone/api/milestones/mutations",
        replacement: r("./apps/api/src/milestones/mutations.ts"),
      },
      {
        find: "@rotaryphone/api/features/mutations",
        replacement: r("./apps/api/src/features/mutations.ts"),
      },
      {
        find: "@rotaryphone/api/features/query",
        replacement: r("./apps/api/src/features/query.ts"),
      },
      {
        find: "@rotaryphone/api/features/implementation-evidence",
        replacement: r("./apps/api/src/features/implementation-evidence.ts"),
      },
      {
        find: "@rotaryphone/api/documents/revision",
        replacement: r("./apps/api/src/documents/revision.ts"),
      },
      { find: "@rotaryphone/api/documents/export", replacement: r("./apps/api/src/documents/export.ts") },
      { find: "@rotaryphone/api/documents/criteria", replacement: r("./apps/api/src/documents/criteria.ts") },
      { find: "@rotaryphone/api/scheduling/inputs", replacement: r("./apps/api/src/scheduling/inputs.ts") },
      {
        find: "@rotaryphone/api/scheduling/recompute",
        replacement: r("./apps/api/src/scheduling/recompute.ts"),
      },
      {
        find: "@rotaryphone/api/scheduling/baseline",
        replacement: r("./apps/api/src/scheduling/baseline.ts"),
      },
      {
        find: "@rotaryphone/api/scheduling/query",
        replacement: r("./apps/api/src/scheduling/query.ts"),
      },
      {
        find: "@rotaryphone/api/documents/implementation-card",
        replacement: r("./apps/api/src/documents/implementation-card.ts"),
      },
      { find: "@rotaryphone/api/work-orders/draft", replacement: r("./apps/api/src/work-orders/draft.ts") },
  {
    find: "@rotaryphone/api/work-orders/replace-dependencies",
    replacement: r("./apps/api/src/work-orders/replace-dependencies.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/replace-failed",
    replacement: r("./apps/api/src/work-orders/replace-failed.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/select-harness",
    replacement: r("./apps/api/src/work-orders/select-harness.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/human-start",
    replacement: r("./apps/api/src/work-orders/human-start.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/human-progress",
    replacement: r("./apps/api/src/work-orders/human-progress.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/human-artifact",
    replacement: r("./apps/api/src/work-orders/human-artifact.ts"),
  },
  {
    find: "@rotaryphone/api/work-orders/human-submit",
    replacement: r("./apps/api/src/work-orders/human-submit.ts"),
  },
  { find: "@rotaryphone/api/work-orders/query", replacement: r("./apps/api/src/work-orders/query.ts") },
  {
    find: "@rotaryphone/api/work-orders/body-query",
    replacement: r("./apps/api/src/work-orders/body-query.ts"),
  },
  {
    find: "@rotaryphone/api/documents/review",
    replacement: r("./apps/api/src/documents/review.ts"),
  },
      { find: "@rotaryphone/api/packages/draft", replacement: r("./apps/api/src/packages/draft.ts") },
      { find: "@rotaryphone/api/packages/publish", replacement: r("./apps/api/src/packages/publish.ts") },
      { find: "@rotaryphone/api/packages/freeze", replacement: r("./apps/api/src/packages/freeze.ts") },
      {
        find: "@rotaryphone/api/packages/dispatch-view",
        replacement: r("./apps/api/src/packages/dispatch-view.ts"),
      },
      { find: "@rotaryphone/api/dispatch/enqueue", replacement: r("./apps/api/src/dispatch/enqueue.ts") },
      { find: "@rotaryphone/api/dispatch/claim", replacement: r("./apps/api/src/dispatch/claim.ts") },
      { find: "@rotaryphone/api/dispatch/lease", replacement: r("./apps/api/src/dispatch/lease.ts") },
      {
        find: "@rotaryphone/api/dispatch/start-confirmation",
        replacement: r("./apps/api/src/dispatch/start-confirmation.ts"),
      },
      { find: "@rotaryphone/api/dispatch/cancel", replacement: r("./apps/api/src/dispatch/cancel.ts") },
      {
        find: "@rotaryphone/api/dispatch/stop-confirmation",
        replacement: r("./apps/api/src/dispatch/stop-confirmation.ts"),
      },
      {
        find: "@rotaryphone/api/dispatch/reconcile",
        replacement: r("./apps/api/src/dispatch/reconcile.ts"),
      },
      {
        find: "@rotaryphone/api/dispatch/register-permission",
        replacement: r("./apps/api/src/dispatch/register-permission.ts"),
      },
      {
        find: "@rotaryphone/api/dispatch/answer-permission",
        replacement: r("./apps/api/src/dispatch/answer-permission.ts"),
      },
      {
        find: "@rotaryphone/api/dispatch/inbox-delivery",
        replacement: r("./apps/api/src/dispatch/inbox-delivery.ts"),
      },
      { find: "@rotaryphone/api/dispatch/retry", replacement: r("./apps/api/src/dispatch/retry.ts") },
      {
        find: "@rotaryphone/api/reporting/finalize",
        replacement: r("./apps/api/src/reporting/finalize.ts"),
      },
      {
        find: "@rotaryphone/api/quality/candidate-evidence",
        replacement: r("./apps/api/src/quality/candidate-evidence.ts"),
      },
      {
        find: "@rotaryphone/api/quality/integration-commands",
        replacement: r("./apps/api/src/quality/integration-commands.ts"),
      },
      {
        find: "@rotaryphone/api/quality/validation-receive",
        replacement: r("./apps/api/src/quality/validation-receive.ts"),
      },
      {
        find: "@rotaryphone/api/quality/acceptance-draft",
        replacement: r("./apps/api/src/quality/acceptance-draft.ts"),
      },
      {
        find: "@rotaryphone/api/quality/acceptance-sign",
        replacement: r("./apps/api/src/quality/acceptance-sign.ts"),
      },
      {
        find: "@rotaryphone/api/quality/review-order",
        replacement: r("./apps/api/src/quality/review-order.ts"),
      },
      {
        find: "@rotaryphone/api/reporting/history",
        replacement: r("./apps/api/src/reporting/history.ts"),
      },
      {
        find: "@rotaryphone/api/reporting/progress-receive",
        replacement: r("./apps/api/src/reporting/progress-receive.ts"),
      },
      {
        find: "@rotaryphone/api/reporting/run-events",
        replacement: r("./apps/api/src/reporting/run-events.ts"),
      },
      { find: "@rotaryphone/api/ops/readiness", replacement: r("./apps/api/src/ops/readiness.ts") },
      { find: "@rotaryphone/api/artifacts/download", replacement: r("./apps/api/src/artifacts/download.ts") },
      { find: "@rotaryphone/api/artifacts/ingest", replacement: r("./apps/api/src/artifacts/ingest.ts") },
      {
        find: "@rotaryphone/api/wiring/project-routes",
        replacement: r("./apps/api/src/wiring/project-routes.ts"),
      },
      {
        find: "@rotaryphone/api/wiring/dispatch-routes",
        replacement: r("./apps/api/src/wiring/dispatch-routes.ts"),
      },
      {
        find: "@rotaryphone/api/wiring/evidence-routes",
        replacement: r("./apps/api/src/wiring/evidence-routes.ts"),
      },
      {
        find: "@rotaryphone/api/wiring/background-jobs",
        replacement: r("./apps/api/src/wiring/background-jobs.ts"),
      },
      {
        find: "@rotaryphone/api/main",
        replacement: r("./apps/api/src/main.ts"),
      },
      {
        find: "@rotaryphone/coordinator/main",
        replacement: r("./apps/coordinator/src/main.ts"),
      },
      {
        find: "@rotaryphone/coordinator",
        replacement: r("./apps/coordinator/src/dispatch-cycle.ts"),
      },
      { find: "@rotaryphone/api", replacement: r("./apps/api/src/app.ts") },
      {
        find: "@rotaryphone/runner/harness/codex/turn",
        replacement: r("./apps/runner/src/harness/codex/turn.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/codex/approval",
        replacement: r("./apps/runner/src/harness/codex/approval.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/codex/thread",
        replacement: r("./apps/runner/src/harness/codex/thread.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/deepseek/prompt",
        replacement: r("./apps/runner/src/harness/deepseek/prompt.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/deepseek/approval",
        replacement: r("./apps/runner/src/harness/deepseek/approval.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/deepseek/session",
        replacement: r("./apps/runner/src/harness/deepseek/session.ts"),
      },
        { find: "@rotaryphone/runner/git/mirror", replacement: r("./apps/runner/src/git/mirror.ts") },
      {
        find: "@rotaryphone/runner/supervisor/oci",
        replacement: r("./apps/runner/src/supervisor/oci.ts"),
      },
      { find: "@rotaryphone/runner/runtime/journal", replacement: r("./apps/runner/src/runtime/journal.ts") },
      {
        find: "@rotaryphone/runner/runtime/execute-session",
        replacement: r("./apps/runner/src/runtime/execute-session.ts"),
      },
      {
        find: "@rotaryphone/runner/runtime/finish-session",
        replacement: r("./apps/runner/src/runtime/finish-session.ts"),
      },
      {
        find: "@rotaryphone/runner/runtime/task-manifest",
        replacement: r("./apps/runner/src/runtime/task-manifest.ts"),
      },
      { find: "@rotaryphone/runner/git/workspace", replacement: r("./apps/runner/src/git/workspace.ts") },
      { find: "@rotaryphone/runner/git/changes", replacement: r("./apps/runner/src/git/changes.ts") },
      {
        find: "@rotaryphone/runner/git/seal-candidate",
        replacement: r("./apps/runner/src/git/seal-candidate.ts"),
      },
      {
        find: "@rotaryphone/runner/quality/independent-test",
        replacement: r("./apps/runner/src/quality/independent-test.ts"),
      },
      {
        find: "@rotaryphone/runner/quality/integrate",
        replacement: r("./apps/runner/src/quality/integrate.ts"),
      },
      { find: "@rotaryphone/runner/harness/jsonl", replacement: r("./apps/runner/src/harness/jsonl.ts") },
      { find: "@rotaryphone/runner/harness/probe", replacement: r("./apps/runner/src/harness/probe.ts") },
      {
        find: "@rotaryphone/runner/reporting/summarize",
        replacement: r("./apps/runner/src/reporting/summarize.ts"),
      },
      {
        find: "@rotaryphone/runner/supervisor/watchdog",
        replacement: r("./apps/runner/src/supervisor/watchdog.ts"),
      },
      {
        find: "@rotaryphone/runner/reporting/report-clock",
        replacement: r("./apps/runner/src/reporting/report-clock.ts"),
      },
      {
        find: "@rotaryphone/runner/reporting/result",
        replacement: r("./apps/runner/src/reporting/result.ts"),
      },
      {
        find: "@rotaryphone/runner/harness/registry",
        replacement: r("./apps/runner/src/harness/registry.ts"),
      },
      {
        find: "@rotaryphone/runner/runtime/run-loop",
        replacement: r("./apps/runner/src/runtime/run-loop.ts"),
      },
      { find: "@rotaryphone/runner/main", replacement: r("./apps/runner/src/main.ts") },
      { find: "@rotaryphone/runner", replacement: r("./apps/runner/src/index.ts") },
      { find: "@rotaryphone/web/documents/document-editor", replacement: r("./apps/web/src/documents/document-editor.tsx") },
      {
        find: "@rotaryphone/web/documents/review-actions",
        replacement: r("./apps/web/src/documents/review-actions.tsx"),
      },
      {
        find: "@rotaryphone/web/documents/document-reader",
        replacement: r("./apps/web/src/documents/document-reader.tsx"),
      },
    { find: "@rotaryphone/web/features/feature-edit", replacement: r("./apps/web/src/features/feature-edit.tsx") },
    {
      find: "@rotaryphone/web/packages/package-editor",
      replacement: r("./apps/web/src/packages/package-editor.tsx"),
    },
    {
      find: "@rotaryphone/web/harness/instances-page",
      replacement: r("./apps/web/src/harness/instances-page.tsx"),
    },
    {
      find: "@rotaryphone/web/scheduling/plan-editor",
      replacement: r("./apps/web/src/scheduling/plan-editor.tsx"),
    },
    {
      find: "@rotaryphone/web/scheduling/schedule-page",
      replacement: r("./apps/web/src/scheduling/schedule-page.tsx"),
    },
    {
      find: "@rotaryphone/web/features/implementation-card",
      replacement: r("./apps/web/src/features/implementation-card.tsx"),
    },
    {
      find: "@rotaryphone/web/features/schedule-card",
      replacement: r("./apps/web/src/features/schedule-card.tsx"),
    },
    {
      find: "@rotaryphone/web/quality/acceptance-page",
      replacement: r("./apps/web/src/quality/acceptance-page.tsx"),
    },
    {
      find: "@rotaryphone/web/quality/sign-acceptance-action",
      replacement: r("./apps/web/src/quality/sign-acceptance-action.tsx"),
    },
    {
      find: "@rotaryphone/web/packages/freeze-action",
      replacement: r("./apps/web/src/packages/freeze-action.tsx"),
    },
    {
      find: "@rotaryphone/web/features/feature-list",
      replacement: r("./apps/web/src/features/feature-list.tsx"),
    },
    {
      find: "@rotaryphone/web/features/feature-detail",
      replacement: r("./apps/web/src/features/feature-detail.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/draft-editor",
      replacement: r("./apps/web/src/work-orders/draft-editor.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/harness-picker",
      replacement: r("./apps/web/src/work-orders/harness-picker.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/human-start-action",
      replacement: r("./apps/web/src/work-orders/human-start-action.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/human-progress-form",
      replacement: r("./apps/web/src/work-orders/human-progress-form.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/human-submit-form",
      replacement: r("./apps/web/src/work-orders/human-submit-form.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/dispatch-action",
      replacement: r("./apps/web/src/work-orders/dispatch-action.tsx"),
    },
    {
      find: "@rotaryphone/web/runs/permission-prompt",
      replacement: r("./apps/web/src/runs/permission-prompt.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/board",
      replacement: r("./apps/web/src/work-orders/board.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/cancel-action",
      replacement: r("./apps/web/src/work-orders/cancel-action.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/retry-action",
      replacement: r("./apps/web/src/work-orders/retry-action.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/detail",
      replacement: r("./apps/web/src/work-orders/detail.tsx"),
    },
    {
      find: "@rotaryphone/web/work-orders/review-actions",
      replacement: r("./apps/web/src/work-orders/review-actions.tsx"),
    },
      { find: "@rotaryphone/web/quality/integrate-action", replacement: r("./apps/web/src/quality/integrate-action.tsx") },
      { find: "@rotaryphone/web/wiring/project-pages", replacement: r("./apps/web/src/wiring/project-pages.tsx") },
      { find: "@rotaryphone/web/wiring/work-order-pages", replacement: r("./apps/web/src/wiring/work-order-pages.tsx") },
      { find: "@rotaryphone/web/wiring/routes", replacement: r("./apps/web/src/wiring/routes.tsx") },
      { find: "@rotaryphone/web/main", replacement: r("./apps/web/src/main.tsx") },
      { find: "@rotaryphone/web/projects/member-admin", replacement: r("./apps/web/src/projects/member-admin.tsx") },
      { find: "@rotaryphone/web/milestones/milestone-edit", replacement: r("./apps/web/src/milestones/milestone-edit.tsx") },
      { find: "@rotaryphone/web/projects/project-create", replacement: r("./apps/web/src/projects/project-create.tsx") },
      { find: "@rotaryphone/web/projects/project-list", replacement: r("./apps/web/src/projects/project-list.tsx") },
      { find: "@rotaryphone/web/projects/project-overview", replacement: r("./apps/web/src/projects/project-overview.tsx") },
      { find: "@rotaryphone/web/use-project-events", replacement: r("./apps/web/src/lib/use-project-events.ts") },
      { find: "@rotaryphone/web/http", replacement: r("./apps/web/src/lib/http.ts") },
      { find: "@rotaryphone/web", replacement: r("./apps/web/src/shell.tsx") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    globals: true,
    // Node by default; screen tests opt into happy-dom with a file docblock so the
    // API and domain suites keep the faster environment.
    environment: "node",
    passWithNoTests: false,
    // 整套跑时 150+ 个文件共用同一个 PostgreSQL，每个文件开头都要 CREATE SCHEMA
    // 再跑一遍迁移，并行时这几步会互相排在 pg_catalog 的锁后面。这是资源争用
    // 不是死循环：单独跑这些文件时全部通过，一起跑时偶尔会超出 20 秒。
    //
    // 从 20 秒提到 45 秒，是让「建 schema + 迁移」在最拥挤的时刻也有余量。
    // 真的卡住的用例仍然会超时失败 —— 这个数字只吸收排队时间，不吸收死锁。
    testTimeout: 45_000,
    hookTimeout: 60_000,
  },
});
