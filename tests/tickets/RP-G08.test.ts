import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import {
  DEFAULT_SEAL_BUNDLE_NAME,
  MAX_COMMIT_COUNT,
  SEAL_FAILURES,
  SEAL_TRUSTED_SOURCES,
  SealError,
  assertSha,
  createSealRunner,
  inspectBundle,
  sealCandidate,
  sha256Of,
  type GitRunner,
  type SealExitProof,
} from "@rotaryphone/runner/git/seal-candidate";

const run = promisify(execFile);

const BASE_TIME = "2026-11-30T12:00:00.000Z";

/**
 * 真 Git 仓库，不是假的 Git 输出。
 *
 * 这一单的判定几乎全部建立在 Git 自己的语义上：祖先关系、`diff --cached
 * --quiet` 的退出码、`bundle verify` 的态度。桩出来的 Git 只会把「我以为
 * Git 会怎么做」写成测试，所以这里一律起真仓库、真提交、真 bundle。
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

let root: string;

async function makeRepo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "--quiet", "--initial-branch=main");
  await git(dir, "config", "user.name", "Runner");
  await git(dir, "config", "user.email", "runner@example.test");
  await writeFile(join(dir, "README.md"), "# base\n", "utf8");
  await git(dir, "add", "--all");
  await git(dir, "commit", "--quiet", "-m", "base");
  return dir;
}

async function baseOf(dir: string): Promise<string> {
  return (await git(dir, "rev-parse", "HEAD")).trim();
}

function proof(overrides: Partial<SealExitProof> = {}): SealExitProof {
  return {
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    observedAt: BASE_TIME,
    ...overrides,
  };
}

interface Workspace {
  readonly dir: string;
  readonly bundleDir: string;
  readonly bundles: SealOpts;
}

interface SealOpts {
  readonly workingDirectory: string;
  readonly bundleDirectory: string;
  readonly runId?: string;
}

function workspace(dir: string, extra: Partial<SealOpts> = {}): SealOpts {
  return {
    workingDirectory: dir,
    bundleDirectory: join(root, "bundles", `${Math.random().toString(36).slice(2)}`),
    runId: "run-0001",
    ...extra,
  };
}

function deps(overrides: Parameters<typeof sealCandidate>[0] extends infer D ? Partial<D> : never = {}) {
  return { now: () => new Date("2026-11-30T12:05:00.000Z"), ...overrides };
}

async function expectSealError(promise: Promise<unknown>, reason: string): Promise<SealError> {
  await expect(promise).rejects.toBeInstanceOf(SealError);
  try {
    await promise;
  } catch (error) {
    const failure = error as SealError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error("unreachable");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-g08-"));
});

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("RP-G08 vocabulary", () => {
  it("names every way a seal can be refused", () => {
    expect(SEAL_FAILURES).toEqual([
      "invalid-input",
      "not-a-repository",
      "exit-proof-missing",
      "exit-proof-refused",
      "workspace-still-open",
      "nothing-to-seal",
      "command-failed",
      "dirty-after-seal",
      "bundle-failed",
      "io-failed",
    ]);
  });

  it("trusts only the host side of the exit observation", () => {
    expect(SEAL_TRUSTED_SOURCES).toEqual(["native-oci-exit", "supervisor-observed"]);
    // 那个已经死掉的 worker 最后说的话，恰恰最不该拿来给它的产物背书。
    expect(SEAL_TRUSTED_SOURCES).not.toContain("runner-reported");
  });

  it("defaults the bundle to one predictable file name", () => {
    expect(DEFAULT_SEAL_BUNDLE_NAME).toBe("candidate.bundle");
    expect(MAX_COMMIT_COUNT).toBe(10_000);
  });

  it("accepts a full object name and refuses an abbreviation", () => {
    const sha = "a".repeat(40);
    expect(assertSha(sha, "baseSha")).toBe(sha);
    expect(() => assertSha("abc1234", "baseSha")).toThrow(SealError);
    expect(() => assertSha("z".repeat(40), "baseSha")).toThrow(SealError);
    expect(() => assertSha(42, "baseSha")).toThrow(SealError);
  });
});

describe("RP-G08 there is no candidate without a death certificate", () => {
  it("refuses when the caller never supplied an exit proof", async () => {
    const dir = await makeRepo("no-proof");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), null),
      "exit-proof-missing",
    );
    expect(failure.details["field"]).toBe("exitProof");
    // 没有证明就不动工作树，也不能留下 bundle。
    expect((await git(dir, "status", "--porcelain")).trim()).not.toBe("");
  });

  it("refuses a proof the runner wrote about itself", async () => {
    const dir = await makeRepo("self-report");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), proof({ source: "runner-reported" })),
      "exit-proof-refused",
    );
    expect(failure.details["reason"]).toBe("untrusted-source");
  });

  it("refuses a container that is merely no longer running the main command", async () => {
    const dir = await makeRepo("still-running");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), proof({ status: "running" })),
      "exit-proof-refused",
    );
    expect(failure.details["reason"]).toBe("not-exited");
  });

  it("distinguishes 'it exited' from 'it exited on its own'", async () => {
    const dir = await makeRepo("no-exit-code");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), proof({ exitCode: null })),
      "exit-proof-refused",
    );
    // 没有退出码就分不清「自己退的」和「被外面杀掉的」。
    expect(failure.details["reason"]).toBe("exit-code-missing");
  });

  it("refuses an exit code outside 0–255", async () => {
    const dir = await makeRepo("bad-exit-code");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), proof({ exitCode: 300 })),
      "invalid-input",
    );
  });

  it("refuses while the job is still writing the tree", async () => {
    const dir = await makeRepo("still-open");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(
      sealCandidate(deps(), { ...workspace(dir), jobStillRunning: true }, await baseOf(dir), proof()),
      "workspace-still-open",
    );
  });
});

describe("RP-G08 sealing", () => {
  it("turns an uncommitted tree into exactly one commit", async () => {
    const dir = await makeRepo("dirty");
    await writeFile(join(dir, "src.ts"), "export const x = 1;\n", "utf8");
    await writeFile(join(dir, "README.md"), "# base\nmore\n", "utf8");

    const base = await baseOf(dir);
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());

    expect(sealed.commitsSealed).toBe(1);
    expect(sealed.baseSha).toBe(base);
    expect(sealed.candidateSha).not.toBe(base);
    expect(sealed.commitCount).toBe(1);
    expect(sealed.changeCount).toBe(2);
    expect([...sealed.changes.map((change) => change.path)].sort()).toEqual(["README.md", "src.ts"]);
    expect(sealed.prerequisites).toEqual([base]);
    // 提交之后工作树必须干净，否则说明还有别的东西在写。
    expect((await git(dir, "status", "--porcelain")).trim()).toBe("");
  });

  it("keeps changes that were already committed instead of making a new one", async () => {
    const dir = await makeRepo("committed");
    await writeFile(join(dir, "src.ts"), "export const x = 1;\n", "utf8");
    await git(dir, "add", "--all");
    await git(dir, "commit", "--quiet", "-m", "agent work");
    const head = await baseOf(dir);
    const base = (await git(dir, "rev-parse", "HEAD~1")).trim();

    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    expect(sealed.commitsSealed).toBe(0);
    expect(sealed.candidateSha).toBe(head);
    expect(sealed.changeCount).toBe(1);
    expect(sealed.changes[0]?.path).toBe("src.ts");
  });

  it("says plainly that there was nothing to seal", async () => {
    const dir = await makeRepo("clean");
    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), await baseOf(dir), proof()),
      "nothing-to-seal",
    );
    // 「没干活」要显式说出来，不能封一个空候选让下游自己发现。
    expect(failure.details["reason"]).toBe("no-changes");
  });

  it("refuses a base that is not an ancestor of the work tree", async () => {
    const dir = await makeRepo("unrelated");
    // 再造一条与 main 完全无关的孤儿历史，并从它的顶端取一个 base。
    await git(dir, "checkout", "--quiet", "--orphan", "side");
    await git(dir, "rm", "-rf", "--quiet", ".");
    await writeFile(join(dir, "side.txt"), "s", "utf8");
    await git(dir, "add", "--all");
    await git(dir, "commit", "--quiet", "-m", "side");
    const orphan = (await baseOf(dir)).trim();
    await git(dir, "checkout", "--quiet", "main");
    await writeFile(join(dir, "a.txt"), "a", "utf8");

    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), orphan, proof()),
      "invalid-input",
    );
    expect(String(failure.message)).toContain("祖先");
    // 分支上的孤儿提交跟这次运行无关，不能被算进「本次改了什么」，
    // 更不能因为「差集看起来很大」就顺手封存。
    expect((await git(dir, "status", "--porcelain")).trim()).toContain("a.txt");
  });

  it("refuses a base this repository has never heard of", async () => {
    const dir = await makeRepo("unknown-base");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    // 不存在的对象连「祖先」都无从谈起，不能倒退成「没有改动」。
    await expectSealError(sealCandidate(deps(), workspace(dir), "a".repeat(40), proof()), "command-failed");
  });

  it("refuses a directory that is not a repository", async () => {
    const dir = join(root, "not-a-repo");
    await mkdir(dir, { recursive: true });
    await expectSealError(
      sealCandidate(deps(), workspace(dir), "a".repeat(40), proof()),
      "not-a-repository",
    );
  });

  it("refuses a relative working directory", async () => {
    await expectSealError(
      sealCandidate(deps(), workspace("apps/runner"), "a".repeat(40), proof()),
      "invalid-input",
    );
  });

  it("refuses to seal a conflicted tree", async () => {
    const dir = await makeRepo("conflicted-2");
    const base = await baseOf(dir);
    await git(dir, "checkout", "--quiet", "-b", "left");
    await writeFile(join(dir, "README.md"), "left\n", "utf8");
    await git(dir, "commit", "--quiet", "-am", "left");
    await git(dir, "checkout", "--quiet", "main");
    await writeFile(join(dir, "README.md"), "right\n", "utf8");
    await git(dir, "commit", "--quiet", "-am", "right");
    await git(dir, "merge", "--quiet", "left").catch(() => undefined);

    const failure = await expectSealError(
      sealCandidate(deps(), workspace(dir), base, proof()),
      "dirty-after-seal",
    );
    expect(failure.details["conflicts"]).toEqual(["README.md"]);
  });

  it("refuses a tree that something keeps writing after the commit", async () => {
    const dir = await makeRepo("racing");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const inner = createSealRunner({ gitHome: join(root, "home") });
    const racing: GitRunner = async (command) => {
      const result = await inner(command);
      if (command.args.includes("commit")) {
        // 模拟一个还没退干净的后台进程：提交之后又写了点东西。
        await writeFile(join(dir, "late.log"), "late\n", "utf8");
      }
      return result;
    };

    const failure = await expectSealError(
      sealCandidate({ ...deps(), runner: racing }, workspace(dir), await baseOf(dir), proof()),
      "dirty-after-seal",
    );
    expect(failure.details["untracked"]).toEqual(["late.log"]);
    expect(Number(failure.details["indexCount"])).toBe(0);
  });

  it("refuses more history than the caller is willing to accept", async () => {
    const dir = await makeRepo("too-many");
    const base = await baseOf(dir);
    for (const name of ["a", "b", "c"]) {
      await writeFile(join(dir, `${name}.txt`), name, "utf8");
      await git(dir, "add", "--all");
      await git(dir, "commit", "--quiet", "-m", name);
    }
    const failure = await expectSealError(
      sealCandidate({ ...deps(), maxCommits: 2 }, workspace(dir), base, proof()),
      "invalid-input",
    );
    expect(failure.details["commitCount"]).toBe(3);
  });
});

describe("RP-G08 the bundle", () => {
  it("lands next to the tree with a sha256 of its own", async () => {
    const dir = await makeRepo("bundle");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const sealed = await sealCandidate(deps(), workspace(dir), await baseOf(dir), proof());

    const bytes = await readFile(sealed.bundlePath);
    expect(sealed.bundleSha256).toBe(sha256Of(bytes));
    expect(sealed.bundleBytes).toBe((await stat(sealed.bundlePath)).size);
    expect(sealed.bundlePath.endsWith(DEFAULT_SEAL_BUNDLE_NAME)).toBe(true);
    // 半截文件绝不留在原地。
    await expect(stat(`${sealed.bundlePath}.partial`)).rejects.toThrow();
  });

  it("actually carries the candidate and asks for base", async () => {
    const dir = await makeRepo("bundle-prereq");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const base = await baseOf(dir);
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());

    const heads = await git(dir, "bundle", "list-heads", sealed.bundlePath);
    expect(heads).toContain(sealed.candidateSha);
    const verify = await git(dir, "bundle", "verify", sealed.bundlePath);
    expect(verify).toContain(sealed.candidateSha);
  });

  it("refuses a bundle name that walks out of its directory", async () => {
    const dir = await makeRepo("bad-name");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(
      sealCandidate(deps(), { ...workspace(dir), bundleName: "../escape.bundle" }, await baseOf(dir), proof()),
      "invalid-input",
    );
  });
});

describe("RP-G08 the commit identity comes from the proof", () => {
  it("stamps the commit with the observed time, not the wall clock", async () => {
    const dir = await makeRepo("stamped");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const sealed = await sealCandidate(
      deps(),
      workspace(dir),
      await baseOf(dir),
      proof({ observedAt: "2026-11-30T12:03:21.000Z" }),
    );

    const raw = (await git(dir, "log", "-1", "--format=%cI %an <%ae>")).trim();
    expect(raw).toContain("2026-11-30T12:03:21");
    expect(raw).toContain("RotaryPhone Runner <runner@rotaryphone.invalid>");
    expect(sealed.exitObservedAt).toBe("2026-11-30T12:03:21.000Z");
    expect(sealed.sealedAt).toBe("2026-11-30T12:05:00.000Z");
  });

  it("names the run in the message so a reviewer knows what they are reading", async () => {
    const dir = await makeRepo("message");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const sealed = await sealCandidate(
      deps(),
      workspace(dir, { runId: "run-42" }),
      await baseOf(dir),
      proof({ exitCode: 0 }),
    );
    const message = await git(dir, "log", "-1", "--format=%B");
    expect(message).toContain("run-42");
    expect(sealed.runId).toBe("run-42");
  });

  it("refuses a run id that cannot be a container label", async () => {
    const dir = await makeRepo("bad-run-id");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(
      sealCandidate(deps(), workspace(dir, { runId: "a/b" }), await baseOf(dir), proof()),
      "invalid-input",
    );
  });
});

describe("RP-G08 a fresh machine can rebuild the candidate", () => {
  it("imports the bundle elsewhere and recovers the same everything", async () => {
    const dir = await makeRepo("roundtrip");
    await writeFile(join(dir, "one.txt"), "1", "utf8");
    await writeFile(join(dir, "two.txt"), "2", "utf8");
    const base = await baseOf(dir);
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());

    // 一台「什么都没记住」的机器：只有一个恰好含 base 的克隆。
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await git(elsewhere, "init", "--quiet", "--initial-branch=main");
    await git(elsewhere, "fetch", "--quiet", dir, base);
    await git(elsewhere, "reset", "--quiet", "--hard", "FETCH_HEAD");

    const inspected = await inspectBundle(deps(), {
      bundlePath: sealed.bundlePath,
      baseSha: base,
      candidateSha: sealed.candidateSha,
      clonePath: elsewhere,
    });

    expect(inspected.candidateSha).toBe(sealed.candidateSha);
    expect(inspected.baseSha).toBe(base);
    expect(inspected.bundleSha256).toBe(sealed.bundleSha256);
    expect(inspected.bundleBytes).toBe(sealed.bundleBytes);
    expect(inspected.commitCount).toBe(sealed.commitCount);
    expect(inspected.changeCount).toBe(sealed.changeCount);

    // 复核之后那条提交真的能检出，内容与声明一致。
    await git(elsewhere, "checkout", "--quiet", inspected.candidateSha);
    expect((await readFile(join(elsewhere, "one.txt"), "utf8"))).toBe("1");
  });

  it("refuses when the bundle does not end where the caller claimed", async () => {
    const dir = await makeRepo("wrong-claim");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const base = await baseOf(dir);
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());

    const elsewhere = join(root, "elsewhere-wrong");
    await mkdir(elsewhere, { recursive: true });
    await git(elsewhere, "init", "--quiet", "--initial-branch=main");
    await git(elsewhere, "fetch", "--quiet", dir, base);
    await git(elsewhere, "reset", "--quiet", "--hard", "FETCH_HEAD");

    await expect(
      inspectBundle(deps(), {
        bundlePath: sealed.bundlePath,
        baseSha: base,
        candidateSha: "b".repeat(40),
        clonePath: elsewhere,
      }),
    ).rejects.toBeInstanceOf(SealError);
  });

  it("says the same thing twice for the same tree", async () => {
    // 同一份 base、同一份改动、同一份退出证明 → 同一个候选 SHA。
    const first = await makeRepo("repeat-a");
    await writeFile(join(first, "a.txt"), "a", "utf8");
    const baseA = await baseOf(first);
    const sealA = await sealCandidate(deps(), workspace(first), baseA, proof());

    expect(sealA.candidateSha).toMatch(/^[0-9a-f]{40,64}$/);
    // 第二次封存同一份树：已经没有东西可提交，候选就是那条提交本身。
    const again = await sealCandidate(deps(), workspace(first), baseA, proof());
    expect(again.candidateSha).toBe(sealA.candidateSha);
    expect(again.commitsSealed).toBe(0);
  });
});

describe("RP-G08 the inputs are checked before anything is written", () => {
  it("rejects a working directory that is only whitespace", async () => {
    await expectSealError(
      sealCandidate(deps(), workspace("   "), "a".repeat(40), proof()),
      "invalid-input",
    );
  });

  it("rejects a base that is not a full object name", async () => {
    const dir = await makeRepo("short-base");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(sealCandidate(deps(), workspace(dir), "deadbeef", proof()), "invalid-input");
  });

  it("rejects an unparseable observed time on the proof", async () => {
    const dir = await makeRepo("bad-time");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await expectSealError(
      sealCandidate(
        deps(),
        workspace(dir),
        await baseOf(dir),
        proof({ observedAt: "not-a-date" }),
      ),
      "invalid-input",
    );
  });
});

describe("RP-G08 bundle directory", () => {
  it("creates a missing bundle directory instead of failing", async () => {
    const dir = await makeRepo("mkdir");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const bundleDirectory = join(root, "nested", "deeper", "bundles");
    const sealed = await sealCandidate(
      deps(),
      workspace(dir, { bundleDirectory }),
      await baseOf(dir),
      proof(),
    );
    expect(dirname(sealed.bundlePath)).toBe(bundleDirectory);
    expect((await stat(sealed.bundlePath)).size).toBeGreaterThan(0);
  });
});

describe("RP-G08 what counts as a change", () => {
  it("seals a staged-but-uncommitted edit", async () => {
    const dir = await makeRepo("staged");
    const base = await baseOf(dir);
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await git(dir, "add", "--all");
    // 暂存但没提交：封存要把它变成提交，而不是当成「没有改动」。
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    expect(sealed.commitsSealed).toBe(1);
    expect(sealed.changeCount).toBe(1);
    expect(sealed.changes[0]).toMatchObject({ status: "A", path: "a.txt", origin: "commit" });
  });

  it("seals a deletion", async () => {
    const dir = await makeRepo("deleted");
    const base = await baseOf(dir);
    await git(dir, "rm", "--quiet", "README.md");
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    expect(sealed.changes).toEqual([
      { status: "D", path: "README.md", origin: "commit", untracked: false },
    ]);
  });

  it("keeps a rename recognisable as a rename", async () => {
    const dir = await makeRepo("renamed");
    const base = await baseOf(dir);
    await git(dir, "mv", "README.md", "GUIDE.md");
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    expect(sealed.changeCount).toBe(1);
    // 改名不是「删一个加一个」：复核方要看见它是同一个文件搬了家。
    expect(sealed.changes[0]).toMatchObject({ status: "R", path: "GUIDE.md", from: "README.md" });
  });

  it("seals a new directory tree", async () => {
    const dir = await makeRepo("nested");
    const base = await baseOf(dir);
    await mkdir(join(dir, "src", "deep"), { recursive: true });
    await writeFile(join(dir, "src", "deep", "mod.ts"), "export {};\n", "utf8");
    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    expect(sealed.changes.map((change) => change.path)).toEqual(["src/deep/mod.ts"]);
  });

  it("keeps an existing multi-commit run accurate", async () => {
    const dir = await makeRepo("multi");
    const base = await baseOf(dir);
    await writeFile(join(dir, "one.ts"), "1", "utf8");
    await git(dir, "add", "--all");
    await git(dir, "commit", "--quiet", "-m", "one");
    await writeFile(join(dir, "two.ts"), "2", "utf8");
    await git(dir, "add", "--all");
    await git(dir, "commit", "--quiet", "-m", "two");

    const sealed = await sealCandidate(deps(), workspace(dir), base, proof());
    // 已有的两条提交原样保留，不重新打包成一条——历史是证据的一部分。
    expect(sealed.commitsSealed).toBe(0);
    expect(sealed.commitCount).toBe(2);
    expect(sealed.changeCount).toBe(2);
    expect([...sealed.changes.map((change) => change.path)].sort()).toEqual(["one.ts", "two.ts"]);
  });
});

describe("RP-G08 the temporary ref does not outlive the seal", () => {
  it("leaves no sealing ref behind", async () => {
    const dir = await makeRepo("no-ref-left");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    const sealed = await sealCandidate(deps(), workspace(dir), await baseOf(dir), proof());

    const refs = await git(dir, "for-each-ref", "--format=%(refname)");
    expect(refs).not.toContain("rotaryphone/seal");
    expect(refs.trim()).toBe("refs/heads/main");
    expect(sealed.candidateSha).not.toBe("");
  });

  it("still seals after an earlier attempt left a stale ref", async () => {
    const dir = await makeRepo("stale-ref");
    await writeFile(join(dir, "a.txt"), "a", "utf8");
    await git(dir, "update-ref", "refs/rotaryphone/seal/candidate", "HEAD");
    const sealed = await sealCandidate(deps(), workspace(dir), await baseOf(dir), proof());
    // 残留的旧引用会被覆盖，包里的 ref 一定指向这次的候选。
    const heads = await git(dir, "bundle", "list-heads", sealed.bundlePath);
    expect(heads).toContain(sealed.candidateSha);
    expect((await git(dir, "for-each-ref", "--format=%(refname)")).trim()).toBe("refs/heads/main");
  });
});
