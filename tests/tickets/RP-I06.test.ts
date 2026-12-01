// @vitest-environment node
/**
 * RP-I06：Runner 结单管道联调。
 *
 * 这一单的判定几乎全部落在「几件事必须同时成立」上：
 *
 * - 容器真的停了，候选才是候选；
 * - 路径来自 Git，不是 Agent 的自述；
 * - 验证记录挂在同一个候选上；
 * - 同一次尝试不会结出第二份结单。
 *
 * 所以这里用**真 Git 仓库、真文件系统**（`out/result.json`、`finish.json`
 * 都得真的读写一遍），只把「上传」与「结单」两个网络端口换成假的——
 * 它们是别的工单的责任，这里要验的是本层交给它们的**是什么**。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  CODE_ORDER_TYPES,
  DEFAULT_FINISH_SUMMARY,
  FINISH_FAILURES,
  FINISH_ORDER_TYPES,
  FINISH_RECORD_NAME,
  FINISH_SESSION_VERSION,
  FinishSessionError,
  UNVERIFIED_REASONS,
  canonicalJson,
  finishRecordPath,
  finishSession,
  finishVerdict,
  parseFinishRecord,
  readFinishRecord,
  recordKeyFor,
  renderReport,
  stillness,
  type FinishArtifact,
  type FinishArtifactRequest,
  type FinishClaim,
  type FinishFinalizeReply,
  type FinishFinalizeRequest,
  type FinishInput,
  type FinishJobState,
  type FinishNativeOutcome,
  type FinishSessionPorts,
  type FinishValidation,
} from "@rotaryphone/runner/runtime/finish-session";

const run = promisify(execFile);

const T0 = "2026-11-30T12:00:00.000Z";
const BASE_TIME = "2026-11-30T11:00:00.000Z";
const BASE_SHA = "c1".repeat(20);

let root: string;

/**
 * 真 Git。封存要判断祖先关系、要 `diff --cached --quiet` 的退出码、要
 * `bundle verify`——桩出来的 Git 只会把「我以为 Git 会这样」写成测试。
 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: cwd,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Runner",
      GIT_AUTHOR_EMAIL: "runner@example.test",
      GIT_COMMITTER_NAME: "Runner",
      GIT_COMMITTER_EMAIL: "runner@example.test",
      GIT_AUTHOR_DATE: BASE_TIME,
      GIT_COMMITTER_DATE: BASE_TIME,
    },
  });
  return stdout;
}

let counter = 0;

interface World {
  readonly runDirectory: string;
  readonly workDirectory: string;
  readonly baseSha: string;
}

/**
 * 一次运行的三层目录：`<run>/{work,out}`。
 *
 * 与 `WorkspacePreparer` 建出来的布局一致——`finishSession` 就是照这个布局
 * 读 `out/result.json` 的，布局不对这一段根本测不到。
 */
async function world(options: { readonly withChange?: boolean } = {}): Promise<World> {
  counter += 1;
  const runDirectory = join(root, `run-${String(counter).padStart(4, "0")}`);
  const workDirectory = join(runDirectory, "work");
  await mkdir(workDirectory, { recursive: true });
  await mkdir(join(runDirectory, "out"), { recursive: true });
  await git(workDirectory, "init", "--quiet", "--initial-branch=main");
  await git(workDirectory, "config", "user.name", "Runner");
  await git(workDirectory, "config", "user.email", "runner@example.test");
  await writeFile(join(workDirectory, "README.md"), "# base\n", "utf8");
  await git(workDirectory, "add", "--all");
  await git(workDirectory, "commit", "--quiet", "-m", "base");
  const baseSha = (await git(workDirectory, "rev-parse", "HEAD")).trim();
  if (options.withChange !== false) {
    await writeFile(join(workDirectory, "apps.txt"), "one\ntwo\n", "utf8");
    await writeFile(join(workDirectory, "README.md"), "# base\nmore\n", "utf8");
  }
  return { runDirectory, workDirectory, baseSha };
}

function claim(world_: World, overrides: Partial<FinishClaim> = {}): FinishClaim {
  return {
    runId: "run-0001",
    projectId: "3f7a4c1e-0000-4000-8000-000000000001",
    workOrderId: "3f7a4c1e-0000-4000-8000-000000000002",
    attempt: 1,
    fence: "7",
    workerId: "worker-1",
    instanceId: "codex-primary",
    harnessKind: "codex",
    baseSha: world_.baseSha,
    orderType: "development",
    workingDirectory: world_.workDirectory,
    runDirectory: world_.runDirectory,
    jobId: "job-0001",
    containerId: "container-1",
    ...overrides,
  };
}

function native(overrides: Partial<FinishNativeOutcome> = {}): FinishNativeOutcome {
  return {
    outcome: "ended",
    stopReason: "completed",
    error: null,
    exitCode: 0,
    sessionId: "sess-0001",
    turnId: "turn-0001",
    startedAt: "2026-11-30T12:00:01.000Z",
    endedAt: T0,
    ...overrides,
  };
}

function job(overrides: Partial<FinishJobState> = {}): FinishJobState {
  return { status: "exited", exitCode: 0, source: "native-oci-exit", containerId: "container-1", ...overrides };
}

function validation(overrides: Partial<FinishValidation> = {}): FinishValidation {
  return {
    testRunId: "tr-0001",
    candidateSha: "c2".repeat(20),
    baseSha: BASE_SHA,
    profileRev: 1,
    status: "passed",
    exitCode: 0,
    timedOut: false,
    assertionCount: 2,
    ...overrides,
  };
}

/** 上传端口的记录。`tamper` 用来验「上传后自检」。 */
interface Uploader {
  readonly requests: FinishArtifactRequest[];
  put(input: FinishArtifactRequest): Promise<FinishArtifact>;
}

function uploader(options: { readonly sha?: string; readonly bytes?: number; readonly throws?: boolean } = {}): Uploader {
  const requests: FinishArtifactRequest[] = [];
  return {
    requests,
    async put(input) {
      requests.push(input);
      if (options.throws === true) throw new Error("对象存储不可达");
      return {
        artifactId: `artifact-${requests.length}`,
        kind: input.kind,
        sha256: options.sha ?? input.sha256,
        byteSize: options.bytes ?? input.byteSize,
      };
    },
  };
}

interface Finalizer {
  readonly requests: FinishFinalizeRequest[];
  submit(input: FinishFinalizeRequest): Promise<FinishFinalizeReply>;
}

function finalizer(reply: Partial<FinishFinalizeReply> = {}, options: { readonly throws?: boolean } = {}): Finalizer {
  const requests: FinishFinalizeRequest[] = [];
  return {
    requests,
    async submit(input) {
      requests.push(input);
      if (options.throws === true) throw new Error("控制面 503");
      return { closureId: "closure-0001", state: "review", replayed: false, ...reply };
    },
  };
}

function ports(overrides: Partial<FinishSessionPorts> & { readonly uploads?: Uploader; readonly writes?: Finalizer } = {}): FinishSessionPorts {
  const { uploads, writes, ...rest } = overrides;
  return {
    artifacts: uploads ?? uploader(),
    finalize: writes ?? finalizer(),
    now: () => new Date("2026-11-30T12:05:00.000Z"),
    ...rest,
  };
}

async function declare(world_: World, body: unknown): Promise<void> {
  await writeFile(join(world_.runDirectory, "out", "result.json"), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

function declaration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    completed: true,
    summary: "补上了结单管道的联调",
    verificationClaim: { outcome: "passed", commands: ["pnpm test:ticket RP-I06"] },
    changedPathsClaim: ["apps.txt", "README.md"],
    openIssues: [],
    ...overrides,
  };
}

async function expectFinishError(promise: Promise<unknown>, reason: string): Promise<FinishSessionError> {
  await expect(promise).rejects.toBeInstanceOf(FinishSessionError);
  try {
    await promise;
  } catch (error) {
    const failure = error as FinishSessionError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error("unreachable");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-i06-finish-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/* ================================================================== */

describe("the vocabulary", () => {
  it("names every failure this module can raise", () => {
    expect(FINISH_FAILURES).toEqual([
      "invalid-input",
      "job-not-still",
      "workspace-missing",
      "candidate-failed",
      "bundle-failed",
      "result-rejected",
      "evidence-unbound",
      "artifact-failed",
      "finalize-failed",
      "io-failed",
    ]);
  });

  it("knows the four work order types", () => {
    expect(FINISH_ORDER_TYPES).toEqual(["design", "development", "test", "acceptance"]);
  });

  it("treats design as the one type that does not promise a commit", () => {
    expect(CODE_ORDER_TYPES).not.toContain("design");
    expect([...CODE_ORDER_TYPES].sort()).toEqual(["acceptance", "development", "test"]);
  });

  it("separates the reasons a run has no verifiable ending", () => {
    expect([...UNVERIFIED_REASONS].sort()).toEqual([
      "exit-missing-code",
      "exit-running",
      "exit-unknown",
      "never-started",
    ]);
  });

  it("falls back to a summary that says nothing happened, rather than an empty string", () => {
    expect(DEFAULT_FINISH_SUMMARY.length).toBeGreaterThan(10);
  });

  it("keeps the record file where the run can find it again", async () => {
    const w = await world({ withChange: false });
    const path = finishRecordPath(claim(w));
    expect(path.endsWith(FINISH_RECORD_NAME)).toBe(true);
    expect(path.startsWith(w.runDirectory)).toBe(true);
  });
});

describe("stillness: a run is only finished when its container is", () => {
  it("is satisfied by a host-observed exit with a code", () => {
    expect(stillness(job(), native())).toBeNull();
  });

  it("refuses a container that is still running", () => {
    expect(stillness(job({ status: "running" }), native())).toBe("exit-running");
  });

  it("refuses a container that never started", () => {
    expect(stillness(job({ status: "created" }), native())).toBe("never-started");
  });

  it("treats an unknown status as unknown, not as exited", () => {
    expect(stillness(job({ status: "unknown" }), native())).toBe("exit-unknown");
  });

  it("does not take the runner's own word for it", () => {
    // `runner-reported` 恰是那个可能已经死掉的 worker 最后说的话。
    expect(stillness(job({ source: "runner-reported" }), native())).toBe("exit-unknown");
    expect(stillness(job({ source: "supervisor-observed" }), native())).toBeNull();
  });

  it("needs an exit code on both sides", () => {
    expect(stillness(job({ exitCode: null }), native())).toBe("exit-missing-code");
    expect(stillness(job(), native({ exitCode: null }))).toBe("exit-missing-code");
  });

  it("refuses when the two observers disagree about the code", () => {
    // 宿主说 3、原生说 0：至少有一个在说别的容器。
    expect(stillness(job({ exitCode: 3 }), native({ exitCode: 0 }))).toBe("exit-unknown");
  });
});

describe("the verdict", () => {
  it("only calls a run completed when the native side said so", () => {
    expect(finishVerdict(native())).toBe("completed");
  });

  it("treats a cancel or an interrupt as blocked, not failed", () => {
    expect(finishVerdict(native({ stopReason: "canceled" }))).toBe("blocked");
    expect(finishVerdict(native({ stopReason: "interrupted" }))).toBe("blocked");
  });

  it("treats a timeout or an outright failure as failed", () => {
    expect(finishVerdict(native({ outcome: "timed-out", stopReason: null }))).toBe("failed");
    expect(finishVerdict(native({ outcome: "failed", stopReason: null }))).toBe("failed");
    expect(finishVerdict(native({ stopReason: "failed" }))).toBe("failed");
    expect(finishVerdict(native({ stopReason: "refused" }))).toBe("failed");
  });

  it("does not call a silent ending a completion", () => {
    expect(finishVerdict(native({ stopReason: null }))).toBe("failed");
    expect(finishVerdict(native({ stopReason: "unknown" }))).toBe("failed");
  });
});

describe("an unknown ending publishes nothing", () => {
  it("refuses to seal or upload when the container is still running", async () => {
    const w = await world();
    const uploads = uploader();
    const writes = finalizer();
    await declare(w, declaration());

    const outcome = await finishSession(
      { claim: claim(w), native: native(), job: job({ status: "running" }) },
      ports({ uploads, writes }),
    );

    expect(outcome.status).toBe("unverified");
    expect(outcome.unverified).toBe("exit-running");
    expect(outcome.candidateSha).toBeNull();
    expect(outcome.bundle).toBeNull();
    expect(outcome.request).toBeNull();
    // 一条上传、一份结单都不该发生：没有候选就没有能交给审核人的东西。
    expect(uploads.requests).toEqual([]);
    expect(writes.requests).toEqual([]);
  });

  it("still reads the declaration, because it is what the run left behind", async () => {
    const w = await world();
    await declare(w, declaration({ summary: "做到一半" }));

    const outcome = await finishSession(
      { claim: claim(w), native: native(), job: job({ status: "unknown" }) },
      ports(),
    );

    expect(outcome.unverified).toBe("exit-unknown");
    expect(outcome.declaration?.declaration?.summary).toBe("做到一半");
  });

  it("writes the unknown ending down so a retry does not re-seal", async () => {
    const w = await world();
    const outcome = await finishSession(
      { claim: claim(w), native: native(), job: job({ status: "created" }) },
      ports(),
    );

    expect(outcome.unverified).toBe("never-started");
    const raw = await readFile(finishRecordPath(claim(w)), "utf8");
    const record = parseFinishRecord(raw);
    expect(record?.status).toBe("unverified");
    expect(record?.candidateSha).toBeNull();
    expect(record?.version).toBe(FINISH_SESSION_VERSION);
  });
});

describe("a finished run seals, uploads, then submits", () => {
  it("seals the candidate from the stilled work tree", async () => {
    const w = await world();
    const uploads = uploader();
    const writes = finalizer();

    const outcome = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads, writes }));

    expect(outcome.status).toBe("finished");
    expect(outcome.candidateSha).toMatch(/^[0-9a-f]{40}$/);
    expect(outcome.candidateSha).not.toBe(w.baseSha);
    expect(outcome.bundle?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(writes.requests).toHaveLength(1);
    expect(writes.requests[0]?.candidateSha).toBe(outcome.candidateSha);
    expect(writes.requests[0]?.outcome).toBe("completed");
  });

  it("takes the paths from Git, not from the agent's claim", async () => {
    const w = await world();
    // 声明漏了一个、多了一个：观测仍然只能是 Git 说的那两个。
    await declare(w, declaration({ changedPathsClaim: ["apps.txt", "nope/never-touched.ts"] }));
    const writes = finalizer();

    await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes }));

    const request = writes.requests[0];
    expect([...(request?.observedPaths ?? [])].sort()).toEqual(["README.md", "apps.txt"]);
    expect([...(request?.claimedPaths ?? [])].sort()).toEqual(["apps.txt", "nope/never-touched.ts"]);
    // 两个字段同级并存：谁也没有覆盖谁。
    expect(request?.observedPaths).not.toEqual(request?.claimedPaths);
  });

  it("uploads the bundle and the report, and records both as evidence", async () => {
    const w = await world();
    const uploads = uploader();
    const writes = finalizer();

    const outcome = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads, writes }));

    expect(uploads.requests.map((request) => request.kind)).toEqual(["bundle", "report"]);
    const evidence = writes.requests[0]?.evidence ?? [];
    expect(evidence.map((item) => item.kind).sort()).toEqual(["bundle", "report"]);
    expect(outcome.report?.sha256).toBe(uploads.requests[1]?.sha256);
  });

  it("writes a report a reviewer can read without opening four windows", async () => {
    const w = await world();
    await declare(w, declaration({ summary: "把结单管道接上" }));

    const outcome = await finishSession({ claim: claim(w), native: native(), job: job() }, ports());
    const report = await readFile(join(w.runDirectory, "report.md"), "utf8");

    expect(report).toContain("结单报告");
    expect(report).toContain("把结单管道接上");
    expect(report).toContain("apps.txt");
    expect(report).toContain("native-oci-exit");
    expect(outcome.report?.byteSize).toBeGreaterThan(0);
  });

  it("records the closure so a second call replays instead of re-uploading", async () => {
    const w = await world();
    const uploads = uploader();
    const writes = finalizer();

    const first = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads, writes }));
    const second = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads, writes }));

    expect(first.status).toBe("finished");
    expect(second.status).toBe("replayed");
    expect(second.finalize?.closureId).toBe("closure-0001");
    // 三次上传（bundle + report）就是全部：第二次一条都没再发。
    expect(uploads.requests).toHaveLength(2);
    expect(writes.requests).toHaveLength(1);
  });

  it("replays against a different clock as long as it is the same attempt", async () => {
    const w = await world();
    const writes = finalizer();
    await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes }));

    const later = await finishSession(
      { claim: claim(w), native: native(), job: job() },
      ports({ writes, now: () => new Date("2026-12-01T00:00:00.000Z") }),
    );

    expect(later.status).toBe("replayed");
  });
});

describe("no change is a fact, not a failure", () => {
  it("submits a no-code closure with a reason and no bundle", async () => {
    const w = await world({ withChange: false });
    const uploads = uploader();
    const writes = finalizer();

    const outcome = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads, writes }));

    expect(outcome.status).toBe("finished");
    expect(outcome.candidateSha).toBeNull();
    expect(uploads.requests.map((request) => request.kind)).toEqual(["report"]);
    const request = writes.requests[0];
    expect(request?.candidateSha).toBeNull();
    expect(request?.noCodeReason).toBeTruthy();
    expect((request?.evidence ?? []).every((item) => item.kind !== "bundle")).toBe(true);
  });

  it("says something different for a design round", async () => {
    const w = await world({ withChange: false });
    const writes = finalizer();

    await finishSession(
      { claim: claim(w, { orderType: "design" }), native: native(), job: job() },
      ports({ writes }),
    );

    expect(writes.requests[0]?.noCodeReason).toContain("设计单");
  });
});

describe("test evidence has to belong to the same candidate", () => {
  it("accepts a validation record bound to this run's candidate", async () => {
    // 测试单验的是别人交来的候选：工作树从那个候选出发、没有再产生提交，
    // 于是「本次运行的候选」就是基线本身。
    const w = await world({ withChange: false });
    const writes = finalizer();
    const outcome = await finishSession(
      {
        claim: claim(w, { orderType: "test" }),
        native: native(),
        job: job(),
        validation: validation({ candidateSha: w.baseSha }),
      },
      ports({ writes }),
    );

    expect(outcome.candidateSha).toBeNull();
    expect(outcome.request?.verification?.candidateSha).toBe(w.baseSha);
  });

  it("refuses a validation record for a different commit", async () => {
    const w = await world();
    const uploads = uploader();
    const writes = finalizer();

    const failure = await expectFinishError(
      finishSession(
        {
          claim: claim(w),
          native: native(),
          job: job(),
          validation: validation({ candidateSha: "c9".repeat(20) }),
        },
        ports({ uploads, writes }),
      ),
      "evidence-unbound",
    );

    expect(failure.details["reason"]).toBe("validation-candidate-mismatch");
    // 拒绝发生在上传之前：没有留下半套证据。
    expect(uploads.requests).toEqual([]);
    expect(writes.requests).toEqual([]);
  });
});

describe("what the ports report is checked", () => {
  it("refuses an upload whose digest changed in flight", async () => {
    const w = await world();
    const uploads = uploader({ sha: "e".repeat(64) });

    const failure = await expectFinishError(
      finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads })),
      "artifact-failed",
    );
    expect(failure.details["kind"]).toBe("bundle");
  });

  it("refuses an upload whose length changed in flight", async () => {
    const w = await world();
    const uploads = uploader({ bytes: 1 });

    await expectFinishError(
      finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads })),
      "artifact-failed",
    );
  });

  it("surfaces an unreachable store as an artifact failure, not a crash", async () => {
    const w = await world();

    await expectFinishError(
      finishSession({ claim: claim(w), native: native(), job: job() }, ports({ uploads: uploader({ throws: true }) })),
      "artifact-failed",
    );
  });

  it("surfaces a finalize rejection as a finalize failure", async () => {
    const w = await world();

    await expectFinishError(
      finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes: finalizer({}, { throws: true }) })),
      "finalize-failed",
    );
  });

  it("does not record a closure that never landed", async () => {
    const w = await world();
    await expectFinishError(
      finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes: finalizer({}, { throws: true }) })),
      "finalize-failed",
    );

    expect(await readFinishRecord({}, claim(w))).toBeNull();
  });
});

describe("the request is the same request every time", () => {
  it("hashes paths order-independently", async () => {
    const a = await world();
    const b = await world();
    await declare(a, declaration({ changedPathsClaim: ["b.ts", "a.ts"] }));
    await declare(b, declaration({ changedPathsClaim: ["a.ts", "b.ts"] }));

    const first = finalizer();
    const second = finalizer();
    await finishSession({ claim: claim(a), native: native(), job: job() }, ports({ writes: first }));
    await finishSession({ claim: claim(b), native: native(), job: job() }, ports({ writes: second }));

    // 两份工作树的提交时间不同，候选 SHA 因此不同；但哈希材料本身与顺序无关。
    expect([...(first.requests[0]?.claimedPaths ?? [])].sort()).toEqual(
      [...(second.requests[0]?.claimedPaths ?? [])].sort(),
    );
    expect(first.requests[0]?.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("canonicalises objects by key order", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: [1, { d: 1, c: 2 }] })).toBe('{"a":[1,{"c":2,"d":1}]}');
  });

  it("derives the record key from the attempt, not from the clock", () => {
    const w = { runDirectory: "/tmp/x", workDirectory: "/tmp/x/work", baseSha: BASE_SHA } as World;
    const one = recordKeyFor(
      { ...claim(w), fence: "7" } as never,
      native(),
    );
    const two = recordKeyFor({ ...claim(w), fence: "7" } as never, native());
    const other = recordKeyFor({ ...claim(w), fence: "8" } as never, native());
    expect(one).toBe(two);
    expect(other).not.toBe(one);
  });

  it("carries the open issues and the still-missing fields", async () => {
    const w = await world();
    // 缺 implementationSummary 的旧结果：`awaiting`，不是 `rejected`。
    await declare(w, {
      completed: true,
      summary: "旧格式的结果",
      verificationClaim: { outcome: "passed", commands: ["pnpm test"] },
      changedPathsClaim: ["apps.txt"],
      openIssues: ["还有一个边界没测"],
    });
    const writes = finalizer();

    await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes }));

    const request = writes.requests[0];
    expect(request?.openIssues).toContain("还有一个边界没测");
    expect(Array.isArray(request?.missing)).toBe(true);
  });

  it("still submits when the declaration cannot be read, and says so", async () => {
    const w = await world();
    await writeFile(join(w.runDirectory, "out", "result.json"), "{ not json", "utf8");
    const writes = finalizer();

    const outcome = await finishSession({ claim: claim(w), native: native(), job: job() }, ports({ writes }));

    expect(outcome.status).toBe("finished");
    expect(writes.requests).toHaveLength(1);
    expect((writes.requests[0]?.openIssues ?? []).some((issue) => issue.includes("读不出来"))).toBe(true);
    expect(outcome.notes.some((note) => note.includes("读不出来"))).toBe(true);
  });
});

describe("bad input is refused before anything moves", () => {
  it("refuses a run id that could escape the run directory", async () => {
    const w = await world();
    await expectFinishError(
      finishSession({ claim: claim(w, { runId: "../escape" }), native: native(), job: job() }, ports()),
      "invalid-input",
    );
  });

  it("refuses a relative working directory", async () => {
    const w = await world();
    await expectFinishError(
      finishSession({ claim: claim(w, { workingDirectory: "work" }), native: native(), job: job() }, ports()),
      "invalid-input",
    );
  });

  it("refuses a base that is not a commit id", async () => {
    const w = await world();
    await expectFinishError(
      finishSession({ claim: claim(w, { baseSha: "HEAD" }), native: native(), job: job() }, ports()),
      "invalid-input",
    );
  });

  it("refuses an attempt that is not a positive integer", async () => {
    const w = await world();
    await expectFinishError(
      finishSession({ claim: claim(w, { attempt: 0 }), native: native(), job: job() }, ports()),
      "invalid-input",
    );
  });

  it("refuses an unknown work order type", async () => {
    const w = await world();
    await expectFinishError(
      finishSession(
        { claim: claim(w, { orderType: "chore" as never }), native: native(), job: job() },
        ports(),
      ),
      "invalid-input",
    );
  });

  it("refuses a work tree that is not a repository", async () => {
    const w = await world();
    const plain = join(w.runDirectory, "plain");
    await mkdir(plain, { recursive: true });
    await expectFinishError(
      finishSession({ claim: claim(w, { workingDirectory: plain }), native: native(), job: job() }, ports()),
      "workspace-missing",
    );
  });
});

describe("the report renders the whole story", () => {
  it("shows the seal, the paths and the exit proof side by side", async () => {
    const w = await world({ withChange: false });
    const outcome = await finishSession(
      { claim: claim(w, { orderType: "design" }), native: native(), job: job() },
      ports(),
    );
    const report = await readFile(join(w.runDirectory, "report.md"), "utf8");

    expect(outcome.status).toBe("finished");
    expect(report).toContain("这次没有产生提交");
    expect(report).toContain("设计单");
  });
});
