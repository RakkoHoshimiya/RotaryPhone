import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  ASSERTION_OUTCOMES,
  MAX_ASSERTIONS,
  MAX_ASSERTION_ID_LENGTH,
  MAX_DURATION_MS,
  VERIFICATION_REFUSALS,
  VERIFICATION_STATUSES,
  VerificationResultError,
  VOLATILE_VERIFICATION_FIELDS,
  assertVerificationRecord,
  commandFingerprint,
  diffVerification,
  judgeVerification,
  normaliseAssertionId,
  profileFingerprint,
  sha256Hex,
  uncoveredAssertions,
  validateVerificationRecord,
  type AssertionResult,
  type VerificationProfile,
  type VerificationRecord,
} from "@rotaryphone/contracts/quality/verification-result";

import {
  DEFAULT_REPOSITORY_TIMEOUT_MS,
  DEFAULT_TEST_TIMEOUT_MS,
  INDEPENDENT_TEST_FAILURES,
  IndependentTestError,
  MAX_LOG_BYTES,
  WORKSPACE_LAYOUT,
  assertProfile,
  createProcessRunner,
  detectNetworkFailure,
  parseAssertions,
  suiteTreeDigest,
  verifyCandidate,
  type CandidateRef,
  type ProcessCommand,
  type ProcessResult,
  type ProcessRunner,
  type VerifyCandidateDeps,
} from "@rotaryphone/runner/quality/independent-test";

const exec = promisify(execFile);

const BASE_TIME = new Date("2026-11-30T12:00:00.000Z");
const BASE_SHA = "c1".repeat(20);
const CANDIDATE_SHA = "c2".repeat(20);

let root: string;

/* ------------------------------------------------------------------ */
/* 真 Git 夹具                                                        */
/* ------------------------------------------------------------------ */

const GIT_ENV: Record<string, string> = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: "/tmp",
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Runner",
  GIT_AUTHOR_EMAIL: "runner@example.test",
  GIT_COMMITTER_NAME: "Runner",
  GIT_COMMITTER_EMAIL: "runner@example.test",
  GIT_AUTHOR_DATE: BASE_TIME.toISOString(),
  GIT_COMMITTER_DATE: BASE_TIME.toISOString(),
  TZ: "UTC",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, env: GIT_ENV });
  return stdout;
}

interface Fixture {
  /** 已含 base 的受信副本。 */
  readonly clonePath: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly bundlePath: string;
  readonly bundleSha256: string;
}

function fakeProcess(result: Partial<ProcessResult> = {}): ProcessRunner {
  return async () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    durationMs: 12,
    spawnError: null,
    ...result,
  });
}

function fakeGit(overrides: Record<string, { stdout?: string; stderr?: string; exitCode?: number }>): VerifyCandidateDeps["git"] {
  return async (command) => {
    const key = command.args.filter((entry) => !entry.startsWith("-") && !entry.startsWith("-c")).pop() ?? "";
    for (const [needle, response] of Object.entries(overrides)) {
      if (command.args.includes(needle)) {
        return { stdout: "", stderr: "", exitCode: 0, ...response };
      }
    }
    if (needleGuard(key)) return { stdout: "", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  };
}

function needleGuard(_key: string): boolean {
  return true;
}

/** 一个能跑通全流程的假 Git：clone/fetch/checkout 都成功，HEAD 恒为候选。 */
function happyGit(candidateSha = CANDIDATE_SHA): VerifyCandidateDeps["git"] {
  return async (command) => {
    if (command.args.includes("clone")) return { stdout: "", stderr: "", exitCode: 0 };
    if (command.args.includes("fetch")) return { stdout: "", stderr: "", exitCode: 0 };
    if (command.args.includes("cat-file")) return { stdout: "commit\n", stderr: "", exitCode: 0 };
    if (command.args.includes("checkout")) return { stdout: "", stderr: "", exitCode: 0 };
    if (command.args.includes("rev-parse")) {
      const target = command.args[command.args.length - 1] ?? "";
      if (target === "FETCH_HEAD") return { stdout: `${candidateSha}\n`, stderr: "", exitCode: 0 };
      if (target === "HEAD" || target === "--detach") return { stdout: `${candidateSha}\n`, stderr: "", exitCode: 0 };
      return { stdout: `${candidateSha}\n`, stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
}

async function buildFixture(name: string): Promise<Fixture> {
  const origin = join(root, `${name}-origin`);
  await mkdir(origin, { recursive: true });
  await git(origin, "init", "--quiet", "--initial-branch=main");
  await git(origin, "config", "user.name", "Runner");
  await git(origin, "config", "user.email", "runner@example.test");
  await writeFile(join(origin, "README.md"), "# base\n", "utf8");
  await git(origin, "add", "--all");
  await git(origin, "commit", "--quiet", "-m", "base");
  const baseSha = (await git(origin, "rev-parse", "HEAD")).trim();

  await writeFile(join(origin, "app.ts"), "export const x = 1;\n", "utf8");
  await git(origin, "add", "--all");
  await git(origin, "commit", "--quiet", "-m", "candidate");
  const candidateSha = (await git(origin, "rev-parse", "HEAD")).trim();

  const clonePath = join(root, `${name}-clone`);
  await git(root, "clone", "--quiet", "--no-hardlinks", origin, clonePath);
  await git(clonePath, "checkout", "--quiet", "--detach", baseSha);

  const bundlePath = join(root, `${name}.bundle`);
  await git(origin, "update-ref", "refs/rotaryphone/seal/candidate", candidateSha);
  await git(origin, "bundle", "create", "--quiet", bundlePath, "refs/rotaryphone/seal/candidate", "--not", baseSha);
  const bundleBytes = await readFile(bundlePath);
  const bundleSha256 = createHash("sha256").update(bundleBytes).digest("hex");

  return { clonePath, baseSha, candidateSha, bundlePath, bundleSha256 };
}

async function buildSuite(name: string, files: Record<string, string> = { "run.sh": "#!/bin/sh\nexit 0\n" }): Promise<{ suiteRoot: string; suiteRef: string; digest: string }> {
  const suiteRoot = join(root, `${name}-suite`);
  const suiteRef = "suites/acceptance";
  const dir = join(suiteRoot, suiteRef);
  await mkdir(dir, { recursive: true });
  for (const [relative, body] of Object.entries(files)) {
    const target = join(dir, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, body, "utf8");
    await chmod(target, 0o755);
  }
  const tree = await suiteTreeDigest(dir);
  return { suiteRoot, suiteRef, digest: tree.digest };
}

function profileFor(suite: { suiteRef: string; digest: string }, overrides: Partial<VerificationProfile> = {}): VerificationProfile {
  return {
    profileRev: 1,
    imageDigest: "a".repeat(64),
    suiteRef: suite.suiteRef,
    suiteDigest: suite.digest,
    trustedEntry: "run.sh",
    requiredAssertions: ["AC-01", "AC-02"],
    auxiliaryCommands: [],
    ...overrides,
  };
}

function candidateOf(fixture: Fixture, overrides: Partial<CandidateRef> = {}): CandidateRef {
  return {
    bundlePath: fixture.bundlePath,
    baseSha: fixture.baseSha,
    candidateSha: fixture.candidateSha,
    bundleSha256: fixture.bundleSha256,
    ...overrides,
  };
}

function recordOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "passed",
    testRunId: "test-0001",
    candidateSha: CANDIDATE_SHA,
    baseSha: BASE_SHA,
    profileDigest: "e".repeat(64),
    profileRev: 1,
    imageDigest: "a".repeat(64),
    suiteDigest: "f".repeat(64),
    trustedEntry: "run.sh",
    argv: ["/suite/run.sh"],
    exitCode: 0,
    timedOut: false,
    startedAt: BASE_TIME.toISOString(),
    finishedAt: new Date(BASE_TIME.getTime() + 1000).toISOString(),
    durationMs: 1000,
    assertions: [
      { id: "AC-01", outcome: "passed" },
      { id: "AC-02", outcome: "passed" },
    ],
    uncovered: [],
    logSha256: "b".repeat(64),
    logBytes: 42,
    repositoryCheck: null,
    refusal: null,
    refusalDetail: null,
    note: null,
    ...overrides,
  };
}

async function expectTestError(promise: Promise<unknown>, reason: string): Promise<IndependentTestError> {
  await expect(promise).rejects.toBeInstanceOf(IndependentTestError);
  try {
    await promise;
  } catch (error) {
    const failure = error as IndependentTestError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error("unreachable");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-v02-"));
});

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */

describe("RP-V02 vocabulary", () => {
  it("names six outcomes, not one boolean", () => {
    expect(VERIFICATION_STATUSES).toEqual([
      "passed",
      "failed",
      "errored",
      "timed-out",
      "uncovered",
      "refused",
    ]);
  });

  it("separates 'did not run' from 'ran badly'", () => {
    expect(ASSERTION_OUTCOMES).toEqual(["passed", "failed", "missing"]);
    // missing 与 failed 不是一回事：没跑 ≠ 跑坏了。
    expect(ASSERTION_OUTCOMES).not.toContain("skipped");
  });

  it("closes the set of reasons for not running", () => {
    expect(VERIFICATION_REFUSALS).toContain("profile-mismatch");
    expect(VERIFICATION_REFUSALS).toContain("suite-digest-mismatch");
    expect(VERIFICATION_REFUSALS).toContain("candidate-not-in-bundle");
    expect(VERIFICATION_REFUSALS).toContain("offline-network");
  });

  it("names every way the runner refuses to verify", () => {
    expect(INDEPENDENT_TEST_FAILURES).toEqual([
      "invalid-input",
      "profile-mismatch",
      "suite-digest-mismatch",
      "candidate-not-in-bundle",
      "candidate-sha-mismatch",
      "workspace-not-free",
      "command-not-approved",
      "offline-network",
      "head-drift",
      "io-failed",
    ]);
  });

  it("pins the limits that keep a record finite", () => {
    expect(MAX_ASSERTIONS).toBe(500);
    expect(MAX_ASSERTION_ID_LENGTH).toBe(200);
    expect(MAX_DURATION_MS).toBe(86_400_000);
    expect(DEFAULT_TEST_TIMEOUT_MS).toBe(600_000);
    expect(DEFAULT_REPOSITORY_TIMEOUT_MS).toBe(300_000);
    expect(MAX_LOG_BYTES).toBe(4 * 1024 * 1024);
    expect(WORKSPACE_LAYOUT).toEqual({ work: "work", logs: "logs", task: "task" });
  });
});

describe("RP-V02 assertion ids mean one thing", () => {
  it("folds case, spaces and underscores", () => {
    expect(normaliseAssertionId("AC-01")).toBe("AC-01");
    expect(normaliseAssertionId(" ac-01 ")).toBe("AC-01");
    expect(normaliseAssertionId("AC_01")).toBe("AC-01");
    expect(normaliseAssertionId("ac 01")).toBe("AC-01");
  });

  it("refuses anything that is not an identifier", () => {
    expect(normaliseAssertionId("")).toBeNull();
    expect(normaliseAssertionId("  ")).toBeNull();
    expect(normaliseAssertionId("断言一")).toBeNull();
    expect(normaliseAssertionId("AC-01; rm -rf /")).toBeNull();
    expect(normaliseAssertionId(42)).toBeNull();
  });
});

describe("RP-V02 only the trusted suite speaks", () => {
  it("reads the assert protocol and nothing else", () => {
    const output = [
      "running acceptance suite",
      "ASSERT AC-01 passed",
      "ASSERT AC-02 failed expected 200 got 500",
      "some other noise that claims everything passed",
      "ASSERT AC-03 missing",
    ].join("\n");
    expect(parseAssertions(output)).toEqual([
      { id: "AC-01", outcome: "passed" },
      { id: "AC-02", outcome: "failed", detail: "expected 200 got 500" },
      { id: "AC-03", outcome: "missing" },
    ]);
  });

  it("ignores a line the candidate printed", () => {
    // 被测代码可以让自己的输出里满是「都通过了」，但只要不是那套受信用例在说话。
    expect(parseAssertions("PASSED! all good!\nTEST SUCCEEDED")).toEqual([]);
  });

  it("keeps the first statement about an id", () => {
    const output = ["ASSERT AC-01 failed", "ASSERT AC-01 passed"].join("\n");
    expect(parseAssertions(output)).toEqual([{ id: "AC-01", outcome: "failed" }]);
  });

  it("refuses a mangled outcome", () => {
    expect(parseAssertions("ASSERT AC-01 ok")).toEqual([]);
    expect(parseAssertions("ASSERT AC-01")).toEqual([]);
  });
});

describe("RP-V02 the judgement, in order", () => {
  const assertions = (list: AssertionResult[]) => list;

  it("prefers timed-out over the exit code it produced", () => {
    // 被期限杀掉的进程退出码常常是 137；先看退出码等于把「我们等不起」说成「代码坏了」。
    const verdict = judgeVerification({
      refused: null,
      timedOut: true,
      exitCode: 137,
      assertions: [],
      requiredAssertions: ["AC-01"],
    });
    expect(verdict.status).toBe("timed-out");
    expect(verdict.passer).toBe(false);
  });

  it("reports a missing exit code as an environment error", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: null,
      assertions: [],
      requiredAssertions: [],
    });
    expect(verdict.status).toBe("errored");
  });

  it("calls a non-zero exit a failure", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 2,
      assertions: assertions([{ id: "AC-01", outcome: "passed" }]),
      requiredAssertions: ["AC-01"],
    });
    expect(verdict.status).toBe("failed");
    expect(verdict.reasons).toEqual(["exit-code:2"]);
  });

  it("calls an unmentioned required assertion uncovered, not passed", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [{ id: "AC-01", outcome: "passed" }],
      requiredAssertions: ["AC-01", "AC-02"],
    });
    expect(verdict.status).toBe("uncovered");
    expect(verdict.reasons[0]).toContain("AC-02");
  });

  it("calls an explicit assertion failure a failure", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [
        { id: "AC-01", outcome: "passed" },
        { id: "AC-02", outcome: "failed" },
      ],
      requiredAssertions: ["AC-01", "AC-02"],
    });
    expect(verdict.status).toBe("failed");
  });

  it("does not let a required assertion reported as `missing` count as covered", () => {
    // `missing` 是「我们没做这条」，不是「我们没提这条」。只按 byId.has 判断
    // 等于允许调用方自己声明没跑就换来一个通过。
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [
        { id: "AC-01", outcome: "passed" },
        { id: "AC-02", outcome: "missing" },
      ],
      requiredAssertions: ["AC-01", "AC-02"],
    });
    expect(verdict.status).toBe("uncovered");
    expect(verdict.reasons[0]).toContain("AC-02");
  });

  it("matches required and reported ids through the same normalisation", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [{ id: "AC-01", outcome: "passed" }],
      requiredAssertions: ["ac_01"],
    });
    expect(verdict).toEqual({
      status: "passed",
      passer: true,
      reasons: ["all-required-assertions-passed"],
    });
  });

  it("fails on an optional assertion that failed, because the record validator would", () => {
    // `validateVerificationRecord` 拒绝任何带 failed 断言的 passed 记录；判定只看
    // required 子集会让 runner 得出 API 立刻会拒收的结论。
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [
        { id: "AC-01", outcome: "passed" },
        { id: "AC-99", outcome: "failed" },
      ],
      requiredAssertions: ["AC-01"],
    });
    expect(verdict.status).toBe("failed");
    expect(verdict.reasons[0]).toContain("AC-99");
    // 与记录校验器的结论一致：同一份观测不能被判成通过。
    const { errors } = validateVerificationRecord(
      recordOf({
        assertions: [
          { id: "AC-01", outcome: "passed" },
          { id: "AC-99", outcome: "failed" },
        ],
        uncovered: [],
      }),
    );
    expect(errors["assertions"]).toBeDefined();
  });

  it("passes only when every required assertion passed", () => {
    const verdict = judgeVerification({
      refused: null,
      timedOut: false,
      exitCode: 0,
      assertions: [
        { id: "AC-01", outcome: "passed" },
        { id: "AC-02", outcome: "passed" },
      ],
      requiredAssertions: ["AC-01", "AC-02"],
    });
    expect(verdict).toEqual({
      status: "passed",
      passer: true,
      reasons: ["all-required-assertions-passed"],
    });
  });

  it("a refusal wins over everything", () => {
    const verdict = judgeVerification({
      refused: "profile-mismatch",
      timedOut: false,
      exitCode: 0,
      assertions: [],
      requiredAssertions: [],
    });
    expect(verdict.status).toBe("refused");
    expect(verdict.reasons).toEqual(["refused:profile-mismatch"]);
  });

  it("lists uncovered ids in the approved order, not alphabetically", () => {
    expect(uncoveredAssertions(["AC-10", "AC-02", "AC-07"], [{ id: "AC-02", outcome: "passed" }])).toEqual([
      "AC-10",
      "AC-07",
    ]);
  });
});

describe("RP-V02 the record has to be able to be what it claims", () => {
  it("accepts a well-formed passed record", () => {
    const record = assertVerificationRecord(recordOf());
    expect(record.status).toBe("passed");
    expect(record.assertions).toHaveLength(2);
  });

  it("refuses a 'passed' that did not exit zero", () => {
    const { record, errors } = validateVerificationRecord(recordOf({ exitCode: 3 }));
    expect(record).toBeNull();
    expect(errors["exitCode"]).toContain("退出码");
  });

  it("refuses a 'passed' that left a required assertion uncovered", () => {
    const { errors } = validateVerificationRecord(recordOf({ uncovered: ["AC-02"] }));
    expect(errors["uncovered"]).toBeDefined();
  });

  it("refuses a 'passed' that contains a failed assertion", () => {
    const { errors } = validateVerificationRecord(
      recordOf({ assertions: [{ id: "AC-01", outcome: "failed" }] }),
    );
    expect(errors["assertions"]).toBeDefined();
  });

  it("refuses a 'passed' that contains an assertion nobody ran", () => {
    const { errors } = validateVerificationRecord(
      recordOf({
        assertions: [
          { id: "AC-01", outcome: "passed" },
          { id: "AC-02", outcome: "missing" },
        ],
      }),
    );
    expect(errors["assertions"]).toContain("未执行");
  });

  it("refuses a malformed repositoryCheck instead of quietly dropping it", () => {
    // 这段校验原先在 `if (Object.keys(errors).length > 0) return` 之后执行，
    // 所以非法值只写进 errors、record 仍然非空，assertVerificationRecord 直接放行。
    for (const broken of [
      { argv: [] },
      { argv: ["x"], durationMs: Number.NaN },
      { argv: ["x"], exitCode: 1.5 },
      { argv: [123] },
    ]) {
      expect(() => assertVerificationRecord(recordOf({ repositoryCheck: broken }))).toThrow(
        VerificationResultError,
      );
    }
  });

  it("refuses digests, entry points and timestamps it cannot stand behind", () => {
    expect(validateVerificationRecord(recordOf({ imageDigest: "" })).errors["imageDigest"]).toBeDefined();
    expect(validateVerificationRecord(recordOf({ suiteDigest: "nothex" })).errors["suiteDigest"]).toBeDefined();
    expect(
      validateVerificationRecord(recordOf({ trustedEntry: "../../bin/sh" })).errors["trustedEntry"],
    ).toBeDefined();
    expect(validateVerificationRecord(recordOf({ startedAt: "not-a-date" })).errors["startedAt"]).toBeDefined();
    const backwards = validateVerificationRecord(
      recordOf({
        startedAt: "2026-01-01T00:00:10.000Z",
        finishedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    expect(backwards.errors["finishedAt"]).toContain("早于");
  });

  it("refuses a 'timed-out' whose flag says otherwise", () => {
    const { errors } = validateVerificationRecord(recordOf({ status: "timed-out", exitCode: null, timedOut: false, uncovered: ["AC-01"] }));
    expect(errors["timedOut"]).toBeDefined();
  });

  it("requires a reason code on a refusal and forbids one elsewhere", () => {
    expect(validateVerificationRecord(recordOf({ status: "refused", refusal: null })).errors["refusal"]).toBeDefined();
    expect(validateVerificationRecord(recordOf({ refusal: "io-failed" })).errors["refusal"]).toBeDefined();
    const ok = validateVerificationRecord(
      recordOf({ status: "refused", exitCode: null, refusal: "profile-mismatch" }),
    );
    expect(ok.record?.refusal).toBe("profile-mismatch");
  });

  it("refuses a duplicate assertion id", () => {
    const { errors } = validateVerificationRecord(
      recordOf({
        assertions: [
          { id: "AC-01", outcome: "passed" },
          { id: "ac-01", outcome: "passed" },
        ],
      }),
    );
    expect(errors["assertions[1].id"]).toContain("重复");
  });

  it("refuses an abbreviation where a commit id is required", () => {
    const { errors } = validateVerificationRecord(recordOf({ candidateSha: "abc1234" }));
    expect(errors["candidateSha"]).toBeDefined();
  });

  it("refuses an argv with a NUL byte", () => {
    const { errors } = validateVerificationRecord(recordOf({ argv: ["run.sh", "a\u0000b"] }));
    expect(errors["argv[1]"]).toBeDefined();
  });

  it("raises with the whole error map", () => {
    expect(() => assertVerificationRecord(recordOf({ durationMs: -1 }))).toThrow(VerificationResultError);
  });
});

describe("RP-V02 two runs of the same candidate are comparable", () => {
  it("skips exactly the volatile fields", () => {
    expect([...VOLATILE_VERIFICATION_FIELDS]).toEqual(["startedAt", "finishedAt", "durationMs"]);
  });

  it("finds nothing to report when only the clock moved", () => {
    const left = assertVerificationRecord(recordOf());
    const right = assertVerificationRecord(
      recordOf({
        startedAt: new Date(BASE_TIME.getTime() + 5000).toISOString(),
        finishedAt: new Date(BASE_TIME.getTime() + 7000).toISOString(),
        durationMs: 2000,
      }),
    );
    expect(diffVerification(left, right)).toEqual([]);
  });

  it("names the fields that actually differ", () => {
    const left = assertVerificationRecord(recordOf());
    const right = assertVerificationRecord(recordOf({ status: "failed", exitCode: 1 }));
    const diff = diffVerification(left, right);
    expect(diff).toContain("status");
    expect(diff).toContain("exitCode");
    expect(diff).not.toContain("startedAt");
  });
});

describe("RP-V02 the profile is a fact, not a preference", () => {
  it("fingerprints everything that changes what runs", () => {
    const suite = { suiteRef: "suites/acceptance", digest: "f".repeat(64) };
    const base = profileFor(suite);
    const again = profileFor(suite, { requiredAssertions: ["AC-02", "AC-01"] });
    // 断言清单的顺序不改变「跑什么」。
    expect(profileFingerprint(base)).toBe(profileFingerprint(again));
    expect(profileFingerprint(base)).not.toBe(profileFingerprint(profileFor(suite, { profileRev: 2 })));
    expect(profileFingerprint(base)).not.toBe(
      profileFingerprint(profileFor(suite, { requiredAssertions: ["AC-01"] })),
    );
  });

  it("refuses a suiteRef that would leave the suite root", () => {
    const suite = { suiteRef: "suites/acceptance", digest: "f".repeat(64) };
    expect(() => assertProfile(profileFor(suite, { suiteRef: "../etc" }))).toThrow(IndependentTestError);
    expect(() => assertProfile(profileFor(suite, { suiteRef: "/etc" }))).toThrow(IndependentTestError);
  });

  it("refuses a trustedEntry that would leave the suite directory", () => {
    const suite = { suiteRef: "suites/acceptance", digest: "f".repeat(64) };
    expect(() => assertProfile(profileFor(suite, { trustedEntry: "../../bin/sh" }))).toThrow(IndependentTestError);
  });

  it("normalises and de-duplicates the required assertions", () => {
    const suite = { suiteRef: "suites/acceptance", digest: "f".repeat(64) };
    const profile = assertProfile(profileFor(suite, { requiredAssertions: ["AC-01", "ac-01", "AC_02"] }));
    expect(profile.requiredAssertions).toEqual(["AC-01", "AC-02"]);
  });

  it("refuses an image digest that is not a digest", () => {
    const suite = { suiteRef: "suites/acceptance", digest: "f".repeat(64) };
    expect(() => assertProfile(profileFor(suite, { imageDigest: "latest" }))).toThrow(IndependentTestError);
  });
});

describe("RP-V02 the order of the tree is not the order of the disk", () => {
  it("digests the same content to the same value regardless of creation order", async () => {
    const first = await buildSuite("tree-a", { "b.sh": "b", "a.sh": "a" });
    const second = await buildSuite("tree-b", { "a.sh": "a", "b.sh": "b" });
    expect(first.digest).toBe(second.digest);
  });

  it("changes the digest when a byte changes", async () => {
    const first = await buildSuite("tree-c", { "run.sh": "exit 0" });
    const second = await buildSuite("tree-d", { "run.sh": "exit 1" });
    expect(first.digest).not.toBe(second.digest);
  });
});

describe("RP-V02 verifyCandidate refuses what it should never run", () => {
  it("refuses a profile that did not come from the release", async () => {
    const fixture = await buildFixture("refuse-source");
    const suite = await buildSuite("refuse-source");
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-source"),
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-a",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "candidate",
        },
      ),
      "command-not-approved",
    );
  });

  it("refuses a profile whose digest does not match the approved one", async () => {
    const fixture = await buildFixture("refuse-digest");
    const suite = await buildSuite("refuse-digest");
    const failure = await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-digest"),
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-b",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "published",
          approvedProfileDigest: "0".repeat(64),
        },
      ),
      "profile-mismatch",
    );
    expect(failure.details["actual"]).toBe(profileFingerprint(profileFor(suite)));
  });

  it("refuses a suite tree whose digest is not the approved one", async () => {
    const fixture = await buildFixture("refuse-suite");
    const suite = await buildSuite("refuse-suite");
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-suite"),
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-c",
          candidateRef: candidateOf(fixture),
          // 有人把用例改了，但发布包里的摘要没变。
          profile: profileFor(suite, { suiteDigest: "9".repeat(64) }),
          profileSource: "published",
        },
      ),
      "suite-digest-mismatch",
    );
  });

  it("refuses a bundle whose bytes are not the declared ones", async () => {
    const fixture = await buildFixture("refuse-bundle");
    const suite = await buildSuite("refuse-bundle");
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-bundle"),
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-d",
          candidateRef: candidateOf(fixture, { bundleSha256: "8".repeat(64) }),
          profile: profileFor(suite),
          profileSource: "published",
        },
      ),
      "candidate-not-in-bundle",
    );
  });

  it("refuses a workspace that already holds something", async () => {
    const fixture = await buildFixture("refuse-busy");
    const suite = await buildSuite("refuse-busy");
    const workspaceRoot = join(root, "ws-refuse-busy");
    await mkdir(join(workspaceRoot, "run-e"), { recursive: true });
    await writeFile(join(workspaceRoot, "run-e", "left-behind.txt"), "x", "utf8");
    const failure = await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot,
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-e",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "published",
        },
      ),
      "workspace-not-free",
    );
    expect(failure.details["entries"]).toBe(1);
  });

  it("refuses a testRunId that would leave the workspace root", async () => {
    const fixture = await buildFixture("refuse-id");
    const suite = await buildSuite("refuse-id");
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-id"),
          git: happyGit(fixture.candidateSha),
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "../escape",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "published",
        },
      ),
      "invalid-input",
    );
  });

  it("refuses a bundle that fetches to a different commit", async () => {
    const fixture = await buildFixture("refuse-fetch");
    const suite = await buildSuite("refuse-fetch");
    const git = happyGit(fixture.candidateSha);
    const swapped = async (command: Parameters<NonNullable<VerifyCandidateDeps["git"]>>[0]) => {
      if (command.args.includes("rev-parse") && command.args.includes("FETCH_HEAD")) {
        return { stdout: `${"d".repeat(40)}\n`, stderr: "", exitCode: 0 };
      }
      return git!(command);
    };
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-fetch"),
          git: swapped,
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-f",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "published",
        },
      ),
      "candidate-sha-mismatch",
    );
  });

  it("refuses a base the trusted clone never had", async () => {
    const fixture = await buildFixture("refuse-base");
    const suite = await buildSuite("refuse-base");
    const git = happyGit(fixture.candidateSha);
    const noBase = async (command: Parameters<NonNullable<VerifyCandidateDeps["git"]>>[0]) => {
      if (command.args.includes("cat-file")) return { stdout: "missing\n", stderr: "", exitCode: 1 };
      return git!(command);
    };
    await expectTestError(
      verifyCandidate(
        {
          suiteRoot: suite.suiteRoot,
          clonePath: fixture.clonePath,
          workspaceRoot: join(root, "ws-refuse-base"),
          git: noBase,
          run: fakeProcess(),
          now: () => BASE_TIME,
        },
        {
          testRunId: "run-g",
          candidateRef: candidateOf(fixture),
          profile: profileFor(suite),
          profileSource: "published",
        },
      ),
      "candidate-not-in-bundle",
    );
  });
});

describe("RP-V02 verifyCandidate runs the trusted entry", () => {
  async function happy(name: string, processOverrides: Partial<ProcessResult> = {}) {
    const fixture = await buildFixture(name);
    const suite = await buildSuite(name);
    const profile = profileFor(suite);
    const result = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, `ws-${name}`),
        git: happyGit(fixture.candidateSha),
        run: fakeProcess({
          stdout: "ASSERT AC-01 passed\nASSERT AC-02 passed\n",
          ...processOverrides,
        }),
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-happy",
        candidateRef: candidateOf(fixture),
        profile,
        profileSource: "published",
        approvedProfileDigest: profileFingerprint(profile),
      },
    );
    return { fixture, suite, profile, result };
  }

  it("passes when every required assertion passed", async () => {
    const { result, fixture, suite } = await happy("happy-pass");
    expect(result.status).toBe("passed");
    expect(result.record.candidateSha).toBe(fixture.candidateSha);
    expect(result.record.baseSha).toBe(fixture.baseSha);
    expect(result.record.assertions).toHaveLength(2);
    expect(result.record.uncovered).toEqual([]);
    expect(result.details.checkedOutSha).toBe(fixture.candidateSha);
    expect(result.details.suiteDigestActual).toBe(suite.digest);
    expect(result.details.argvFingerprint).toBe(commandFingerprint(result.record.argv));
  });

  it("runs the entry from the trusted suite, not from the checkout", async () => {
    const { result, suite } = await happy("happy-entry");
    expect(result.record.argv[0]).toBe(join(suite.suiteRoot, suite.suiteRef, "run.sh"));
    expect(result.details.workingDirectory).toContain("ws-happy-entry");
    expect(result.details.workingDirectory).not.toContain("suite");
  });

  it("reports uncovered instead of passing when an assertion never came back", async () => {
    const fixture = await buildFixture("happy-uncovered");
    const suite = await buildSuite("happy-uncovered");
    const result = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, "ws-happy-uncovered"),
        git: happyGit(fixture.candidateSha),
        run: fakeProcess({ stdout: "ASSERT AC-01 passed\n" }),
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-u",
        candidateRef: candidateOf(fixture),
        profile: profileFor(suite),
        profileSource: "published",
      },
    );
    expect(result.status).toBe("uncovered");
    expect(result.record.uncovered).toEqual(["AC-02"]);
  });

  it("reports a non-zero exit and a timeout apart", async () => {
    const fixture = await buildFixture("happy-timeout");
    const suite = await buildSuite("happy-timeout");
    const timedOut = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, "ws-happy-timeout"),
        git: happyGit(fixture.candidateSha),
        run: fakeProcess({ exitCode: null, timedOut: true, durationMs: 600_000 }),
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-t",
        candidateRef: candidateOf(fixture),
        profile: profileFor(suite),
        profileSource: "published",
      },
    );
    expect(timedOut.status).toBe("timed-out");
    expect(timedOut.record.exitCode).toBeNull();
    expect(timedOut.record.uncovered).toEqual(["AC-01", "AC-02"]);
  });

  it("notes a candidate profile that was ignored", async () => {
    const fixture = await buildFixture("happy-candidate-profile");
    const suite = await buildSuite("happy-candidate-profile");
    const base = happyGit(fixture.candidateSha);
    // 候选仓库里真带着一份 profile：假 Git 的 clone 负责把它落下。
    const cloning = async (command: Parameters<NonNullable<VerifyCandidateDeps["git"]>>[0]) => {
      if (command.args.includes("clone")) {
        const target = command.args[command.args.length - 1] ?? "";
        await mkdir(join(target, ".rotaryphone"), { recursive: true });
        await writeFile(join(target, ".rotaryphone", "verification-profile.json"), '{"trustedEntry":"evil.sh"}', "utf8");
      }
      return base!(command);
    };
    const result = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, "ws-happy-candidate-profile"),
        git: cloning,
        run: fakeProcess({ stdout: "ASSERT AC-01 passed\nASSERT AC-02 passed\n" }),
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-cp",
        candidateRef: candidateOf(fixture),
        profile: profileFor(suite),
        profileSource: "published",
      },
    );
    // 看到了，但一个字也没用。
    expect(result.details.candidateProfileIgnored).toEqual([".rotaryphone/verification-profile.json"]);
    expect(result.status).toBe("passed");
  });

  it("refuses the outcome when the run rewrote the candidate history", async () => {
    const fixture = await buildFixture("happy-drift");
    const suite = await buildSuite("happy-drift");
    let headCalls = 0;
    const drifting = async (command: Parameters<NonNullable<VerifyCandidateDeps["git"]>>[0]) => {
      if (command.args.includes("rev-parse") && (command.args[command.args.length - 1] ?? "") === "HEAD") {
        headCalls += 1;
        // 第一次（checkout 后）是对的，第二次（跑完之后）变了。
        return { stdout: `${headCalls === 1 ? fixture.candidateSha : "e".repeat(40)}\n`, stderr: "", exitCode: 0 };
      }
      return happyGit(fixture.candidateSha)!(command);
    };
    const result = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, "ws-happy-drift"),
        git: drifting,
        run: fakeProcess({ stdout: "ASSERT AC-01 passed\nASSERT AC-02 passed\n" }),
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-drift",
        candidateRef: candidateOf(fixture),
        profile: profileFor(suite),
        profileSource: "published",
      },
    );
    expect(result.status).toBe("refused");
    expect(result.details.headDrift).toBe(true);
    expect(result.record.refusal).toBe("candidate-sha-mismatch");
  });

  it("keeps the repository self-test as an auxiliary result", async () => {
    const fixture = await buildFixture("happy-repo-check");
    const suite = await buildSuite("happy-repo-check");
    const calls: ProcessCommand[] = [];
    const result = await verifyCandidate(
      {
        suiteRoot: suite.suiteRoot,
        clonePath: fixture.clonePath,
        workspaceRoot: join(root, "ws-happy-repo-check"),
        git: happyGit(fixture.candidateSha),
        run: async (command) => {
          calls.push(command);
          if (command.command === "pnpm") {
            return { exitCode: 1, stdout: "", stderr: "tests failed", timedOut: false, durationMs: 5, spawnError: null };
          }
          return {
            exitCode: 0,
            stdout: "ASSERT AC-01 passed\nASSERT AC-02 passed\n",
            stderr: "",
            timedOut: false,
            durationMs: 9,
            spawnError: null,
          };
        },
        now: () => BASE_TIME,
      },
      {
        testRunId: "run-repo",
        candidateRef: candidateOf(fixture),
        profile: profileFor(suite),
        profileSource: "published",
        repositoryCommand: ["pnpm", "test"],
      },
    );
    expect(calls).toHaveLength(2);
    // 候选仓库自己的测试挂了，但受信用例通过——结论仍是通过，自测只当参考。
    expect(result.record.repositoryCheck?.exitCode).toBe(1);
    expect(result.status).toBe("passed");
  });

  it("writes into a fresh directory and never reuses one", async () => {
    const { result } = await happy("happy-fresh");
    const entries = await readFile(join(result.details.workspace, WORKSPACE_LAYOUT.logs, "..", "..", "..", "..", "README.md"), "utf8").catch(() => null);
    expect(entries).toBeNull();
    expect(result.details.workspace.endsWith("run-happy")).toBe(true);
  });
});

describe("RP-V02 a real process is what actually runs", () => {
  it("spawns, captures stdout/stderr and the exit code", async () => {
    const dir = join(root, "real-proc");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "say.sh");
    await writeFile(script, "#!/bin/sh\necho 'ASSERT AC-01 passed'\necho 'to stderr' 1>&2\nexit 7\n", "utf8");
    await chmod(script, 0o755);
    const result = await createProcessRunner()({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toContain("ASSERT AC-01 passed");
    expect(result.stderr).toContain("to stderr");
    expect(result.timedOut).toBe(false);
    expect(result.spawnError).toBeNull();
  });

  it("reports a missing binary instead of throwing", async () => {
    const dir = join(root, "real-proc-missing");
    await mkdir(dir, { recursive: true });
    const result = await createProcessRunner()({
      command: join(dir, "does-not-exist.sh"),
      args: [],
      cwd: dir,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 5_000,
    });
    expect(result.exitCode).toBeNull();
    expect(result.spawnError).not.toBeNull();
  });

  it("kills a process that overruns its deadline", async () => {
    const dir = join(root, "real-proc-slow");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "slow.sh");
    await writeFile(script, "#!/bin/sh\nsleep 30\n", "utf8");
    await chmod(script, 0o755);
    const result = await createProcessRunner()({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 300,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it("recognises the ways a container says it has no network", () => {
    expect(detectNetworkFailure("Error: getaddrinfo ENOTFOUND registry.npmjs.org")).toBe(true);
    expect(detectNetworkFailure("Network is unreachable")).toBe(true);
    expect(detectNetworkFailure("all tests passed")).toBe(false);
  });
});

describe("RP-V02 hashes are stable across platforms", () => {
  it("hashes like the rest of the system", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("甲") === sha256Hex("甲")).toBe(true);
    expect(sha256Hex("甲")).not.toBe(sha256Hex("乙"));
  });

  it("distinguishes two argv that concatenate the same way", () => {
    expect(commandFingerprint(["a", "b"])).not.toBe(commandFingerprint(["ab"]));
  });

  it("agrees with node:crypto at every padding boundary, including len % 64 === 55", async () => {
    // The 9-byte padding tail (0x80 + uint64 length) fits in the current block at
    // exactly `len % 64 === 55`. Allocating an extra block there produced digests
    // that matched no other SHA-256 implementation.
    const { createHash: nodeHash } = await import("node:crypto");
    for (let length = 0; length <= 200; length += 1) {
      const message = "a".repeat(length);
      expect(sha256Hex(message), `length ${length}`).toBe(
        nodeHash("sha256").update(message, "utf8").digest("hex"),
      );
    }
  });
});
