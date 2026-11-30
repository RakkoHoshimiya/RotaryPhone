import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import type { MirrorRepository } from "@rotaryphone/runner/git/mirror";
import {
  DEFAULT_INTENT_TTL_MS,
  INTEGRATE_FAILURES,
  INTEGRATE_OUTCOMES,
  INTEGRATE_VERSION,
  INTEGRATE_VERSION as VERSION,
  INTEGRATE_OUTCOMES as OUTCOMES,
  INTENT_STATES,
  IntegrateError,
  RECONCILE_DECISIONS,
  checkApproval,
  decideReconciliation,
  integrate,
  intentFingerprint,
  reconcileIntent,
  type Approval,
  type ApprovedCandidate,
  type IntegrateGit,
  type IntegrationIntent,
  type IntentStore,
  type NewIntent,
  type ReconcileDecision,
  type SettlePatch,
  type UpdateReceipt,
  type ValidationRecord,
} from "@rotaryphone/runner/quality/integrate";

/* ------------------------------------------------------------------ */
/* 数据库                                                             */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({ id: name.replace(/\.sql$/, ""), sql: await readFile(join(MIGRATIONS_DIR, name), "utf8") });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-V05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

let schemaCounter = 0;
const cleanup: Pool[] = [];

async function freshSchema(max = 4): Promise<Pool> {
  const schema = `rp_v05_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  cleanup.push(pool);
  return pool;
}

afterAll(async () => {
  for (const pool of cleanup) await pool.end();
  await admin.end();
});

/* ------------------------------------------------------------------ */
/* 词汇                                                               */
/* ------------------------------------------------------------------ */

const H0 = "a".repeat(40);
const H1 = "b".repeat(40);
const H2 = "c".repeat(40);
const H3 = "d".repeat(40);
const H6 = "e".repeat(64);
const PROJECT = "11111111-1111-4111-8111-111111111111";
const REPO_ID = "22222222-2222-4222-8222-222222222222";

function repository(overrides: Partial<MirrorRepository> = {}): MirrorRepository {
  return {
    id: REPO_ID,
    projectId: PROJECT,
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main", "release/*"],
    ...overrides,
  };
}

function approval(overrides: Partial<Approval> = {}): Approval {
  return {
    approvalId: "33333333-3333-4333-8333-333333333333",
    version: 4,
    decision: "pass",
    candidateSha: H1,
    decidedAt: "2026-11-30T11:00:00.000Z",
    revoked: false,
    ...overrides,
  };
}

function validation(overrides: Partial<ValidationRecord> = {}): ValidationRecord {
  return {
    validationId: "44444444-4444-4444-8444-444444444444",
    candidateSha: H1,
    status: "passed",
    ...overrides,
  };
}

function candidate(overrides: Partial<ApprovedCandidate> = {}): ApprovedCandidate {
  return {
    projectId: PROJECT,
    repositoryId: REPO_ID,
    workOrderId: null,
    ref: "main",
    candidateSha: H1,
    approval: approval(),
    validation: validation(),
    evidence: [{ kind: "review", id: "review-1", sha256: H6 }],
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 端口                                                               */
/* ------------------------------------------------------------------ */

interface Recorded {
  intentId: string;
  ref: string;
  expectedOld: string;
  newSha: string;
}

function memoryStore(): IntentStore & { rows: Map<string, IntegrationIntent>; seeds: NewIntent[] } {
  const rows = new Map<string, IntegrationIntent>();
  const seeds: NewIntent[] = [];

  const openStates = new Set(["pending", "unknown", "conflict"]);

  return {
    rows,
    seeds,
    async create(input: NewIntent) {
      seeds.push(input);
      for (const row of rows.values()) {
        if (row.repositoryId === input.repositoryId && row.ref === input.ref && openStates.has(row.state)) {
          throw new IntegrateError("ref-slot-taken", "这个 ref 上已经有未决意图", { held: row.intentId });
        }
      }
      const row: IntegrationIntent = {
        intentId: input.intentId,
        projectId: input.projectId,
        repositoryId: input.repositoryId,
        ref: input.ref,
        oldSha: input.oldSha,
        newSha: input.newSha,
        approvalId: input.approvalId,
        approvalVersion: input.approvalVersion,
        workOrderId: input.workOrderId,
        evidence: input.evidence,
        owner: input.owner,
        fence: input.fence,
        deadline: input.deadline,
        state: "pending",
        attempt: 0,
        observedSha: null,
        detail: null,
        requestedAt: input.now,
        settledAt: null,
      };
      rows.set(row.intentId, row);
      return row;
    },
    async settle(intentId: string, patch: SettlePatch) {
      const row = rows.get(intentId);
      if (row === undefined) throw new Error(`no intent ${intentId}`);
      const next: IntegrationIntent = {
        ...row,
        state: patch.state,
        observedSha: patch.observedSha,
        detail: patch.detail,
        settledAt: patch.state === "pending" ? null : patch.settledAt,
        attempt: patch.attempt ?? row.attempt,
      };
      rows.set(intentId, next);
      return next;
    },
    async find(intentId: string) {
      return rows.get(intentId) ?? null;
    },
    async findOpen(repositoryId: string, ref: string) {
      for (const row of rows.values()) {
        if (row.repositoryId === repositoryId && row.ref === ref && openStates.has(row.state)) return row;
      }
      return null;
    },
  };
}

interface GitScript {
  refs: Map<string, string | null>;
  ancestor: boolean;
  receipt: UpdateReceipt;
  throwsOnUpdate?: Error;
  writesBeforeReturning?: string | null;
  refAfterUpdate?: string | null;
  recorded: Recorded[];
  reads: number;
  updateCalls: number;
  readThrows?: Error;
}

function fakeGit(overrides: Partial<GitScript> = {}): IntegrateGit & { script: GitScript } {
  const script: GitScript = {
    refs: new Map([["main", H0]]),
    ancestor: true,
    receipt: { completed: true, status: "ok", detail: null, exitCode: 0 },
    recorded: [],
    reads: 0,
    updateCalls: 0,
    ...overrides,
  };

  return {
    script,
    async readRef(ref: string) {
      script.reads += 1;
      if (script.readThrows !== undefined) throw script.readThrows;
      return script.refs.get(ref) ?? null;
    },
    async conditionalUpdate(input) {
      script.updateCalls += 1;
      script.recorded.push({
        intentId: input.intentId,
        ref: input.ref,
        expectedOld: input.expectedOld,
        newSha: input.newSha,
      });
      if (script.throwsOnUpdate !== undefined) throw script.throwsOnUpdate;
      if (script.refs.get(input.ref) !== input.expectedOld) {
        return { completed: true, status: "rejected", detail: "非快进或旧值不匹配", exitCode: 1 };
      }
      const after = script.refAfterUpdate === undefined ? input.newSha : script.refAfterUpdate;
      script.refs.set(input.ref, after);
      return script.receipt;
    },
    async isAncestor() {
      return script.ancestor;
    },
  };
}

function deps(
  store: IntentStore,
  git: IntegrateGit,
  overrides: { now?: () => Date; repository?: Partial<MirrorRepository>; ttl?: number } = {},
) {
  let counter = 0;
  return {
    intents: store,
    git,
    repository: repository(overrides.repository),
    owner: "verifier-1",
    fence: "7",
    now: overrides.now ?? (() => new Date("2026-11-30T12:00:00.000Z")),
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    },
    ...(overrides.ttl === undefined ? {} : { intentTtlMs: overrides.ttl }),
  };
}

async function expectFailure(promise: Promise<unknown>, reason: string): Promise<IntegrateError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(IntegrateError);
    const failure = error as IntegrateError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error(`expected IntegrateError(${reason}), got a resolved value`);
}

describe("the vocabulary", () => {
  it("pins the version", () => {
    expect(INTEGRATE_VERSION).toBe(1);
    expect(VERSION).toBe(1);
  });

  it("keeps the failure list stable", () => {
    expect([...INTEGRATE_FAILURES]).toEqual([
      "invalid-input",
      "ref-not-allowed",
      "approval-missing",
      "approval-not-approved",
      "approval-for-another-sha",
      "validation-missing",
      "validation-not-for-candidate",
      "validation-not-passing",
      "not-fast-forward",
      "target-moved",
      "ref-slot-taken",
      "intent-expired",
      "store-failed",
      "git-failed",
    ]);
  });

  it("names four outcomes and five states", () => {
    expect([...INTEGRATE_OUTCOMES]).toEqual(["applied", "already-applied", "retest-required", "blocked"]);
    expect(OUTCOMES).toEqual(INTEGRATE_OUTCOMES);
    expect([...INTENT_STATES]).toEqual(["pending", "applied", "unknown", "conflict", "aborted"]);
    expect([...RECONCILE_DECISIONS]).toEqual(["applied", "retry", "conflict", "still-unknown"]);
  });

  it("gives the error a name and its details", () => {
    const error = new IntegrateError("target-moved", "推过了", { ref: "main" });
    expect(error.name).toBe("IntegrateError");
    expect(error.message).toBe("推过了");
    expect(error.details).toEqual({ ref: "main" });
  });
});

describe("the approval has to be about this candidate", () => {
  it("refuses a candidate nobody approved", () => {
    expect(() => checkApproval(candidate({ approval: null }))).toThrowError(/没有批准记录/);
  });

  it("refuses a returned approval", () => {
    try {
      checkApproval(candidate({ approval: approval({ decision: "return" }) }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("approval-not-approved");
      expect((error as IntegrateError).details).toEqual({ approvalId: approval().approvalId, decision: "return" });
    }
  });

  it("refuses a revoked approval", () => {
    try {
      checkApproval(candidate({ approval: approval({ revoked: true }) }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("approval-not-approved");
      expect((error as IntegrateError).message).toContain("撤销");
    }
  });

  it("refuses an approval that covers another sha", () => {
    try {
      checkApproval(candidate({ approval: approval({ candidateSha: H2 }) }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("approval-for-another-sha");
      expect((error as IntegrateError).details).toEqual({
        approvalId: approval().approvalId,
        approvedSha: H2,
        candidateSha: H1,
      });
    }
  });

  it("refuses a candidate with no validation at all", () => {
    try {
      checkApproval(candidate({ validation: null }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("validation-missing");
    }
  });

  it("refuses a validation that measured another sha", () => {
    try {
      checkApproval(candidate({ validation: validation({ candidateSha: H2 }) }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("validation-not-for-candidate");
      expect((error as IntegrateError).message).toContain("不随 SHA 迁移");
    }
  });

  it("refuses a validation that did not pass", () => {
    try {
      checkApproval(candidate({ validation: validation({ status: "failed" }) }));
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as IntegrateError).reason).toBe("validation-not-passing");
      expect((error as IntegrateError).details).toEqual({
        validationId: validation().validationId,
        status: "failed",
      });
    }
  });

  it("says nothing when everything lines up", () => {
    expect(() => checkApproval(candidate())).not.toThrow();
  });
});

describe("the fingerprint names the move, not the moment", () => {
  const base = {
    projectId: PROJECT,
    repositoryId: REPO_ID,
    ref: "main",
    oldSha: H0,
    newSha: H1,
    approvalId: "33333333-3333-4333-8333-333333333333",
    approvalVersion: 4,
  };

  it("is stable across calls", () => {
    expect(intentFingerprint(base)).toBe(intentFingerprint({ ...base }));
  });

  it("is 64 hex characters", () => {
    expect(intentFingerprint(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the target changes", () => {
    expect(intentFingerprint(base)).not.toBe(intentFingerprint({ ...base, newSha: H2 }));
  });

  it("changes when the old value changes", () => {
    expect(intentFingerprint(base)).not.toBe(intentFingerprint({ ...base, oldSha: H1 }));
  });

  it("changes when the approval version changes", () => {
    expect(intentFingerprint(base)).not.toBe(intentFingerprint({ ...base, approvalVersion: 5 }));
  });
});

describe("reconciling a lost receipt", () => {
  const intent = { oldSha: H0, newSha: H1, state: "unknown" as const };

  it("reads the ref and calls it applied when it equals the candidate", () => {
    const verdict = decideReconciliation({ intent, observedSha: H1, executorExited: false });
    expect(verdict.decision).toBe("applied");
    expect(verdict.detail).toContain("回执丢失");
  });

  it("allows a retry only once the executor has exited", () => {
    const verdict = decideReconciliation({ intent, observedSha: H0, executorExited: true });
    expect(verdict.decision).toBe("retry");
  });

  it("stays unknown while the executor may still be running", () => {
    const verdict = decideReconciliation({ intent, observedSha: H0, executorExited: false });
    expect(verdict.decision).toBe("still-unknown");
  });

  it("calls a third sha a conflict", () => {
    const verdict = decideReconciliation({ intent, observedSha: H2, executorExited: true });
    expect(verdict.decision).toBe("conflict");
    expect(verdict.detail).toContain("需要人裁决");
  });

  it("cannot judge without an old value", () => {
    const verdict = decideReconciliation({ intent: { oldSha: null, newSha: H1, state: "aborted" }, observedSha: H1, executorExited: true });
    expect(verdict.decision).toBe("still-unknown");
  });

  it("cannot judge when the ref cannot be read", () => {
    const verdict = decideReconciliation({ intent, observedSha: null, executorExited: true });
    expect(verdict.decision).toBe("still-unknown");
  });
});

describe("integrating a candidate that holds up", () => {
  it("writes the intent before it touches the ref", async () => {
    const store = memoryStore();
    const git = fakeGit();
    const result = await integrate(deps(store, git), candidate(), H0);

    expect(result.outcome).toBe("applied");
    expect(store.seeds).toHaveLength(1);
    expect(git.script.recorded).toHaveLength(1);
    expect(git.script.recorded[0]!.expectedOld).toBe(H0);
    expect(git.script.recorded[0]!.newSha).toBe(H1);
    // the recorded intent id is the one that was persisted
    expect(git.script.recorded[0]!.intentId).toBe(store.seeds[0]!.intentId);
  });

  it("records the approval, the fence and the deadline", async () => {
    const store = memoryStore();
    const result = await integrate(deps(store, fakeGit()), candidate(), H0);
    const seed = store.seeds[0]!;
    expect(seed.approvalId).toBe(approval().approvalId);
    expect(seed.approvalVersion).toBe(4);
    expect(seed.owner).toBe("verifier-1");
    expect(seed.fence).toBe("7");
    expect(Date.parse(seed.deadline)).toBe(
      Date.parse("2026-11-30T12:00:00.000Z") + DEFAULT_INTENT_TTL_MS,
    );
    expect(result.intent.state).toBe("applied");
    expect(result.intent.observedSha).toBe(H1);
  });

  it("reports the observed ref value, not the receipt", async () => {
    // the receipt claims success but the ref never moved
    const git = fakeGit({ refAfterUpdate: H0 });
    const result = await integrate(deps(memoryStore(), git), candidate(), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.intent.state).toBe("unknown");
    expect(result.observedSha).toBe(H0);
    expect(result.detail).toContain("读回 ref 仍是旧值");
  });

  it("believes the ref even when the receipt was lost", async () => {
    const git = fakeGit({ receipt: { completed: false, status: "timeout", detail: "远端没有回应", exitCode: null } });
    const result = await integrate(deps(memoryStore(), git), candidate(), H0);
    expect(result.outcome).toBe("applied");
    expect(result.intent.state).toBe("applied");
    // 回执说的是什么，会原样留在意图上；给人看的那句话只讲结果。
    expect(result.intent.detail).toContain("timeout");
  });

  it("treats a thrown update as unknown, not as failure", async () => {
    const git = fakeGit({ throwsOnUpdate: new Error("连接断了") });
    const result = await integrate(deps(memoryStore(), git), candidate(), H0);
    // the ref is still H0, so the honest answer is unknown
    expect(result.outcome).toBe("blocked");
    expect(result.intent.state).toBe("unknown");
    expect(result.detail).toContain("连接断了");
  });

  it("stops when the ref cannot be read back", async () => {
    const store = memoryStore();
    const git = fakeGit();
    const realRead = git.readRef;
    let calls = 0;
    const flaky: IntegrateGit = {
      readRef: async (ref) => {
        calls += 1;
        if (calls > 1) throw new Error("读不到了");
        return realRead(ref);
      },
      conditionalUpdate: git.conditionalUpdate,
      isAncestor: git.isAncestor,
    };
    const result = await integrate(deps(store, flaky), candidate(), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.failure).toBe("git-failed");
    expect(result.intent.state).toBe("unknown");
    expect(result.nextStep).toContain("对账");
  });
});

describe("integrating a candidate that does not", () => {
  it("refuses when the target has moved", async () => {
    const git = fakeGit({ refs: new Map([["main", H2]]) });
    const store = memoryStore();
    const result = await integrate(deps(store, git), candidate(), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.failure).toBe("target-moved");
    expect(result.observedSha).toBe(H2);
    expect(result.nextStep).toContain("新基线");
    // it never touched the ref
    expect(git.script.updateCalls).toBe(0);
    // but it did leave a record
    expect(result.intent.state).toBe("aborted");
  });

  it("refuses a non fast-forward", async () => {
    const git = fakeGit({ ancestor: false });
    const result = await integrate(deps(memoryStore(), git), candidate(), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.failure).toBe("not-fast-forward");
    expect(result.detail).toContain("没有验证过的组合");
    expect(git.script.updateCalls).toBe(0);
  });

  it("refuses a ref outside the allow list", async () => {
    const git = fakeGit();
    const error = await (async () => {
      try {
        await integrate(deps(memoryStore(), git), candidate({ ref: "main; rm -rf /" }), H0);
        return null;
      } catch (e) {
        return e as IntegrateError;
      }
    })();
    expect(error?.reason).toBe("ref-not-allowed");
    expect(git.script.reads).toBe(0);
  });

  it("refuses a repository that is not the one held", async () => {
    const error = await (async () => {
      try {
        await integrate(deps(memoryStore(), fakeGit()), candidate({ repositoryId: "55555555-5555-4555-8555-555555555555" }), H0);
        return null;
      } catch (e) {
        return e as IntegrateError;
      }
    })();
    expect(error?.reason).toBe("invalid-input");
  });

  it("refuses a malformed target sha", async () => {
    const error = await (async () => {
      try {
        await integrate(deps(memoryStore(), fakeGit()), candidate(), "not-a-sha");
        return null;
      } catch (e) {
        return e as IntegrateError;
      }
    })();
    expect(error?.reason).toBe("invalid-input");
  });

  it("records why it refused, so the refusal is auditable", async () => {
    const store = memoryStore();
    const result = await integrate(deps(store, fakeGit()), candidate({ validation: validation({ candidateSha: H2 }) }), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.failure).toBe("validation-not-for-candidate");
    expect(store.seeds).toHaveLength(1);
    expect(result.intent.state).toBe("aborted");
    expect(result.intent.detail).toContain("不随 SHA 迁移");
    expect(result.nextStep).toContain("独立测试");
  });
});

describe("offering a candidate that is already there", () => {
  it("says it is already applied and does not push again", async () => {
    const git = fakeGit({ refs: new Map([["main", H1]]) });
    const result = await integrate(deps(memoryStore(), git), candidate(), H1);
    expect(result.outcome).toBe("already-applied");
    expect(result.replayed).toBe(true);
    expect(git.script.updateCalls).toBe(0);
    expect(result.intent.state).toBe("applied");
  });
});

describe("one open intent per ref", () => {
  it("refuses while another intent is still open", async () => {
    const store = memoryStore();
    await store.create({
      intentId: "00000000-0000-4000-8000-999999999999",
      projectId: PROJECT,
      repositoryId: REPO_ID,
      ref: "main",
      oldSha: H0,
      newSha: H2,
      approvalId: "66666666-6666-4666-8666-666666666666",
      approvalVersion: 1,
      workOrderId: null,
      evidence: [],
      owner: "someone-else",
      fence: "3",
      deadline: "2026-11-30T13:00:00.000Z",
      now: "2026-11-30T11:30:00.000Z",
    });
    const git = fakeGit();
    const result = await integrate(deps(store, git), candidate(), H0);
    expect(result.outcome).toBe("blocked");
    expect(result.failure).toBe("ref-slot-taken");
    expect(result.intent.intentId).toBe("00000000-0000-4000-8000-999999999999");
    expect(git.script.updateCalls).toBe(0);
  });

  it("calls an expired open intent what it is", async () => {
    const store = memoryStore();
    await store.create({
      intentId: "00000000-0000-4000-8000-888888888888",
      projectId: PROJECT,
      repositoryId: REPO_ID,
      ref: "main",
      oldSha: H0,
      newSha: H2,
      approvalId: "66666666-6666-4666-8666-666666666666",
      approvalVersion: 1,
      workOrderId: null,
      evidence: [],
      owner: "someone-else",
      fence: "3",
      deadline: "2026-11-30T11:30:00.000Z",
      now: "2026-11-30T11:00:00.000Z",
    });
    const result = await integrate(deps(store, fakeGit()), candidate(), H0);
    expect(result.failure).toBe("intent-expired");
    expect(result.nextStep).toContain("对账");
  });
});

describe("reconciling", () => {
  async function settleScenario(observed: string | null, executorExited: boolean) {
    const store = memoryStore();
    const git = fakeGit();
    await integrate(deps(store, git), candidate(), H0);
    const intentId = store.seeds[0]!.intentId;
    await store.settle(intentId, { state: "unknown", observedSha: H0, detail: "丢了回执", settledAt: "2026-11-30T12:00:10.000Z" });
    if (observed === null) {
      git.script.readThrows = new Error("读不到");
    } else {
      git.script.refs.set("main", observed);
    }
    return { store, git, intentId };
  }

  it("calls it applied when the ref is the candidate", async () => {
    const { store, git, intentId } = await settleScenario(H1, true);
    const result = await reconcileIntent(deps(store, git), { intentId, executorExited: true });
    expect(result.outcome).toBe("applied");
    expect(result.intent.state).toBe("applied");
  });

  it("allows a retry when the ref is untouched and the executor exited", async () => {
    const { store, git, intentId } = await settleScenario(H0, true);
    const result = await reconcileIntent(deps(store, git), { intentId, executorExited: true });
    expect(result.outcome).toBe("retry-allowed");
    expect(result.intent.state).toBe("pending");
    expect(result.intent.attempt).toBe(2);
  });

  it("will not retry once the approval was withdrawn", async () => {
    const { store, git, intentId } = await settleScenario(H0, true);
    const result = await reconcileIntent(deps(store, git), { intentId, executorExited: true, approvalStillValid: false });
    expect(result.outcome).toBe("conflict");
    expect(result.intent.state).toBe("aborted");
    expect(result.detail).toContain("批准已被撤销");
  });

  it("flags a third sha as a conflict", async () => {
    const { store, git, intentId } = await settleScenario(H2, true);
    const result = await reconcileIntent(deps(store, git), { intentId, executorExited: true });
    expect(result.outcome).toBe("conflict");
    expect(result.intent.state).toBe("conflict");
  });

  it("stays unknown when the ref cannot be read", async () => {
    const { store, git, intentId } = await settleScenario(null, true);
    const result = await reconcileIntent(deps(store, git), { intentId, executorExited: true });
    expect(result.outcome).toBe("still-unknown");
    expect(result.detail).toContain("仍然未知");
  });

  it("does not reconcile an intent that already has a verdict", async () => {
    const store = memoryStore();
    const result = await integrate(deps(store, fakeGit()), candidate(), H0);
    const again = await reconcileIntent(deps(store, fakeGit()), {
      intentId: result.intent.intentId,
      executorExited: true,
    });
    expect(again.outcome).toBe("applied");
    expect(again.detail).toContain("已经有结论");
  });

  it("refuses an unknown intent id", async () => {
    const store = memoryStore();
    const error = await (async () => {
      try {
        await reconcileIntent(deps(store, fakeGit()), { intentId: "does-not-exist", executorExited: true });
        return null;
      } catch (e) {
        return e as IntegrateError;
      }
    })();
    expect(error?.reason).toBe("invalid-input");
  });
});

/* ------------------------------------------------------------------ */
/* 数据库层                                                           */
/* ------------------------------------------------------------------ */

/**
 * 076 的 `project_id` 与 `repository_id` 都是真外键。库层用例要测的是**这张表
 * 自己的规则**，所以只造它指向的两行最小记录：一个项目和一条仓库。
 */
async function seedAnchors(pool: Pool): Promise<void> {
  await pool.query(
    "INSERT INTO projects (id, slug, name, time_zone, created_by) VALUES ($1,$2,$3,$4,$5)",
    [PROJECT, "alpha", "Alpha", "Asia/Shanghai", "alice@example.test"],
  );
  await pool.query(
    "INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by) VALUES ($1,$2,$3,$4,$5,$6)",
    [REPO_ID, PROJECT, "rotaryphone", "https://git.example.test/team/rotaryphone.git", ["main"], "alice@example.test"],
  );
}

async function insertIntent(pool: Pool, overrides: Record<string, unknown> = {}): Promise<string> {
  const row = {
    id: "77777777-7777-4777-8777-777777777777",
    project_id: PROJECT,
    repository_id: REPO_ID,
    ref: "main",
    old_sha: H0,
    new_sha: H1,
    approval_id: "33333333-3333-4333-8333-333333333333",
    approval_version: 4,
    work_order_id: null,
    evidence: JSON.stringify([{ kind: "review", id: "review-1", sha256: H6 }]),
    owner: "verifier-1",
    fence: "7",
    deadline: "2026-11-30T12:15:00.000Z",
    state: "pending",
    attempt: 0,
    observed_sha: null,
    detail: null,
    confirmation: "{}",
    reconciled_at: null,
    reconciled_by: null,
    requested_at: "2026-11-30T12:00:00.000Z",
    settled_at: null,
    ...overrides,
  };
  const keys = Object.keys(row);
  const values = keys.map((key) => row[key as keyof typeof row]);
  await pool.query(
    `INSERT INTO integration_intents (${keys.join(", ")}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(", ")})`,
    values,
  );
  return String(row.id);
}

describe("the database holds the same rules", () => {
  it("accepts a well-formed intent", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await insertIntent(pool);
    const rows = await pool.query("SELECT state FROM integration_intents");
    expect(rows.rowCount).toBe(1);
  });

  it("refuses two open intents on one ref", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await insertIntent(pool);
    await expect(
      insertIntent(pool, { id: "88888888-8888-4888-8888-888888888888", new_sha: H2 }),
    ).rejects.toThrowError(/integration_intents_one_open/);
  });

  it("allows a settled intent beside an open one", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await insertIntent(pool, { state: "applied", observed_sha: H1, settled_at: "2026-11-30T12:00:05.000Z" });
    await insertIntent(pool, { id: "88888888-8888-4888-8888-888888888888", new_sha: H2 });
    const rows = await pool.query("SELECT count(*)::int AS n FROM integration_intents");
    expect(rows.rows[0].n).toBe(2);
  });

  it("does not let an applied intent forget what it observed", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(
      insertIntent(pool, { state: "applied", settled_at: "2026-11-30T12:00:05.000Z" }),
    ).rejects.toThrowError(/integration_intents_applied_has_observation/);
  });

  it("does not let a pending intent claim to be settled", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(
      insertIntent(pool, { state: "pending", settled_at: "2026-11-30T12:00:05.000Z" }),
    ).rejects.toThrowError(/integration_intents_settled_paired/);
  });

  it("does not let an intent move a ref to itself", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(insertIntent(pool, { new_sha: H0 })).rejects.toThrowError(
      /integration_intents_moves_something/,
    );
  });

  it("lets an aborted intent have no old value", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await insertIntent(pool, {
      state: "aborted",
      old_sha: null,
      settled_at: "2026-11-30T12:00:05.000Z",
      detail: "批准不覆盖这个候选",
    });
    const rows = await pool.query("SELECT old_sha FROM integration_intents");
    expect(rows.rows[0].old_sha).toBeNull();
  });

  it("refuses an unknown state", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(
      insertIntent(pool, { state: "rolling", settled_at: "2026-11-30T12:00:05.000Z" }),
    ).rejects.toThrowError(/integration_intents_state_known/);
  });

  it("refuses a ref that looks like an option", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(insertIntent(pool, { ref: "--upload-pack=evil" })).rejects.toThrowError(
      /integration_intents_ref_shape/,
    );
  });

  it("refuses a short sha", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(insertIntent(pool, { new_sha: "abc" })).rejects.toThrowError(
      /integration_intents_new_sha_shape/,
    );
  });

  it("refuses a negative attempt count", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(insertIntent(pool, { attempt: -1 })).rejects.toThrowError(
      /integration_intents_attempt_not_negative/,
    );
  });

  it("refuses evidence that is not an array", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await expect(insertIntent(pool, { evidence: JSON.stringify({ kind: "review" }) })).rejects.toThrowError(
      /integration_intents_evidence_is_array/,
    );
  });

  it("requires a settled instant when an intent stops being pending", async () => {
    const pool = await freshSchema();
    await seedAnchors(pool);
    await insertIntent(pool);
    // 只说「它不再是 pending 了」而不说「什么时候」的记录，事后没法对账：
    // 对账要看的是「那一刻 ref 在哪」，不是「大概某天」。
    await expect(
      pool.query("UPDATE integration_intents SET state = 'unknown', detail = 'lost' WHERE ref = 'main'"),
    ).rejects.toThrowError(/integration_intents_settled_paired/);
    await pool.query(
      "UPDATE integration_intents SET state = 'unknown', detail = 'lost', settled_at = $1 WHERE ref = 'main'",
      ["2026-11-30T12:00:05.000Z"],
    );
    const rows = await pool.query("SELECT state, detail FROM integration_intents");
    expect(rows.rows[0]).toEqual({ state: "unknown", detail: "lost" });
  });
});
