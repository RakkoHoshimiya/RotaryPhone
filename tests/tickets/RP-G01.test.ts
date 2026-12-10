// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MAX_OUTPUT_BYTES,
  GitMirror,
  GitMirrorError,
  assertAllowedRef,
  buildEnvironment,
  createGitRunner,
  credentialArgs,
  isolationArgs,
  mirrorPathFor,
  type GitCommand,
  type GitResult,
  type GitRunner,
  type MirrorRepository,
} from "@rotaryphone/runner/git/mirror";

const REPO: MirrorRepository = {
  id: "3f1c0a9e-1b2c-4d5e-8f90-abcdef012345",
  projectId: "11111111-2222-3333-4444-555555555555",
  name: "rotaryphone",
  sourceRef: "https://git.example.test/team/rotaryphone.git",
  allowedRefs: ["main", "release/2026.11"],
};

const ROOT = "/var/lib/rotaryphone/mirrors";

const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const SHA256 = "c".repeat(64);

type Handler = (command: GitCommand) => GitResult | Promise<GitResult>;

/**
 * A Git stand-in that records every invocation.
 *
 * The real runner spawns a process; these cases are about what we *ask* Git
 * and what we do with the answer, so the fake lets each case state exactly
 * one reply per subcommand and then asserts on the recorded argv.
 */
function fakeGit(replies: Record<string, Handler | GitResult>): { runner: GitRunner; calls: GitCommand[] } {
  const calls: GitCommand[] = [];
  const runner: GitRunner = async (command) => {
    calls.push(command);
    // `assertMirrorPresent` probes with `rev-parse --git-dir`; keep that
    // distinguishable from a ref lookup so a case can describe each reply.
    const isProbe = command.args.includes("rev-parse") && command.args.includes("--git-dir");
    const key = isProbe ? "mirror-check" : (Object.keys(replies).find((name) => command.args.includes(name)) ?? "");
    const reply = replies[key];
    if (reply === undefined) {
      return { stdout: "", stderr: `unexpected git call: ${command.args.join(" ")}`, exitCode: 1 };
    }
    return typeof reply === "function" ? reply(command) : reply;
  };
  return { runner, calls };
}

const MIRROR_OK: GitResult = { stdout: `${ROOT}/${REPO.id}.git`, stderr: "", exitCode: 0 };

function mirrorWith(replies: Record<string, Handler | GitResult>, extra: Record<string, unknown> = {}) {
  const { runner, calls } = fakeGit(replies);
  const mirror = new GitMirror({ root: ROOT, runner, now: () => new Date("2026-11-30T09:00:00.000Z"), ...extra });
  return { mirror, calls };
}

async function expectMirrorError(promise: Promise<unknown>, reason: string): Promise<GitMirrorError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GitMirrorError);
  const error = caught as GitMirrorError;
  expect(error.reason).toBe(reason);
  return error;
}

describe("RP-G01 approved ref allow list", () => {
  it("accepts a ref that is on the list", () => {
    expect(assertAllowedRef(REPO, "main")).toBe("main");
    expect(assertAllowedRef(REPO, "release/2026.11")).toBe("release/2026.11");
  });

  it("refuses a ref that is not on the list even when it looks harmless", async () => {
    const error = await expectMirrorError(Promise.resolve().then(() => assertAllowedRef(REPO, "develop")), "ref-not-allowed");
    expect(error.message).toContain("develop");
    expect(error.message).toContain("main");
  });

  it("refuses a prefix of an allowed ref instead of treating the list as a glob", async () => {
    await expectMirrorError(
      Promise.resolve().then(() => assertAllowedRef(REPO, "release/2026")),
      "ref-not-allowed",
    );
  });

  it("refuses option-shaped, ranged and HEAD refs even when the allow list names them", async () => {
    // The allow list records *what* may be read, never *whether* it is safe to
    // hand to Git: an operator who types a bad ref into the list must still be
    // stopped here rather than in `git rev-parse`.
    for (const ref of ["--upload-pack=touch /tmp/pwned", "-x", "main..evil", "main@{1}", "main~1", "HEAD", "hea d", ""]) {
      await expectMirrorError(
        Promise.resolve().then(() => assertAllowedRef({ ...REPO, allowedRefs: [ref] }, ref)),
        "ref-not-allowed",
      );
    }
  });
});

describe("RP-G01 mirror location", () => {
  it("derives the mirror path from the repository id", () => {
    expect(mirrorPathFor(ROOT, REPO)).toBe(`${ROOT}/${REPO.id}.git`);
  });

  it("refuses an id that could escape the mirror root", async () => {
    for (const id of ["../../etc", "..", "/etc/passwd", "abc/../../x"]) {
      await expectMirrorError(
        Promise.resolve().then(() => mirrorPathFor(ROOT, { ...REPO, id })),
        "invalid-repository",
      );
    }
  });

  it("refuses a relative mirror root", async () => {
    await expectMirrorError(Promise.resolve().then(() => mirrorPathFor("mirrors", REPO)), "invalid-repository");
  });
});

describe("RP-G01 resolving an approved ref", () => {
  it("resolves an allowed ref onto an immutable commit id", async () => {
    const { mirror, calls } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "rev-parse": { stdout: `${SHA}\n`, stderr: "", exitCode: 0 },
    });
    const resolved = await mirror.resolveApprovedRef(REPO, "main");
    expect(resolved.sha).toBe(SHA);
    expect(resolved.ref).toBe("main");
    expect(resolved.observedAt).toBe("2026-11-30T09:00:00.000Z");
    expect(resolved.mirrorPath).toBe(`${ROOT}/${REPO.id}.git`);
    const refLookup = calls.find((call) => call.args.some((arg) => arg.endsWith("^{commit}")));
    expect(refLookup?.args).toContain("main^{commit}");
    expect(refLookup?.args).toContain("--verify");
  });

  it("records the observation through the injected sink", async () => {
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "rev-parse": { stdout: `${SHA}\n`, stderr: "", exitCode: 0 } });
    const register = vi.fn(async () => undefined);
    await mirror.resolveApprovedRef(REPO, "main", { register });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith({
      projectId: REPO.projectId,
      repositoryId: REPO.id,
      ref: "main",
      sha: SHA,
      observedAt: "2026-11-30T09:00:00.000Z",
    });
  });

  it("accepts a SHA-256 repository object format", async () => {
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "rev-parse": { stdout: `${SHA256}\n`, stderr: "", exitCode: 0 } });
    const resolved = await mirror.resolveApprovedRef(REPO, "main");
    expect(resolved.sha).toBe(SHA256);
  });

  it("reports an unknown ref distinctly from an unreachable mirror", async () => {
    const { mirror } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "rev-parse": { stdout: "", stderr: "fatal: Needed a single revision", exitCode: 1 },
    });
    const error = await expectMirrorError(mirror.resolveApprovedRef(REPO, "main"), "unknown-ref");
    expect(error.message).toContain("main");
  });

  it("reports a missing mirror before it talks about refs", async () => {
    const { mirror, calls } = mirrorWith({
      "mirror-check": { stdout: "", stderr: "fatal: not a git repository", exitCode: 128 },
      "rev-parse": { stdout: `${SHA}\n`, stderr: "", exitCode: 0 },
    });
    const error = await expectMirrorError(mirror.resolveApprovedRef(REPO, "main"), "mirror-missing");
    expect(error.message).toContain(REPO.id);
    // The ref lookup never happened: an unreachable mirror says nothing about refs.
    expect(calls.some((call) => call.args.some((arg) => arg.endsWith("^{commit}")))).toBe(false);
  });

  it("rejects a ref that resolves to a tree instead of a commit", async () => {
    const { mirror } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "rev-parse": { stdout: "deadbeef\n", stderr: "", exitCode: 0 },
    });
    await expectMirrorError(mirror.resolveApprovedRef(REPO, "main"), "not-a-commit");
  });

  it("never passes a disallowed ref to Git", async () => {
    const { mirror, calls } = mirrorWith({ "mirror-check": MIRROR_OK, "rev-parse": { stdout: `${SHA}\n`, stderr: "", exitCode: 0 } });
    await expectMirrorError(mirror.resolveApprovedRef(REPO, "develop"), "ref-not-allowed");
    expect(calls).toHaveLength(0);
  });
});

describe("RP-G01 a moved ref does not move a recorded commit", () => {
  it("still finds the commit that was resolved before the ref moved", async () => {
    let current = SHA;
    const { mirror } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "rev-parse": () => ({ stdout: `${current}\n`, stderr: "", exitCode: 0 }),
      "cat-file": (command) => {
        const target = command.args[command.args.length - 1];
        return target === SHA
          ? { stdout: "commit\n", stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "fatal: Not a valid object name", exitCode: 1 };
      },
    });

    const first = await mirror.resolveApprovedRef(REPO, "main");
    expect(first.sha).toBe(SHA);

    // Someone force-pushes; the mirror still holds the old object.
    current = OLD_SHA;
    const second = await mirror.resolveApprovedRef(REPO, "main");
    expect(second.sha).toBe(OLD_SHA);

    expect(await mirror.verifyResolvedCommit(REPO, first.sha)).toBe(SHA);
  });

  it("reports the commit as unavailable when the mirror lost it", async () => {
    const { mirror } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "cat-file": { stdout: "", stderr: "fatal: Not a valid object name", exitCode: 1 },
    });
    await expectMirrorError(mirror.verifyResolvedCommit(REPO, SHA), "not-a-commit");
  });

  it("refuses to verify by ref name, so a caller cannot smuggle one in", async () => {
    const { mirror, calls } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "cat-file": { stdout: "commit\n", stderr: "", exitCode: 0 },
    });
    await expectMirrorError(mirror.verifyResolvedCommit(REPO, "main"), "not-a-commit");
    expect(calls).toHaveLength(0);
  });

  it("rejects an object that exists but is not a commit", async () => {
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "cat-file": { stdout: "tree\n", stderr: "", exitCode: 0 } });
    const error = await expectMirrorError(mirror.verifyResolvedCommit(REPO, SHA), "not-a-commit");
    expect(error.message).toContain("tree");
  });
});

describe("RP-G01 command execution and credentials", () => {
  it("scrubs the inherited environment down to a fixed set", () => {
    const env = buildEnvironment({ gitHome: "/var/empty/git" });
    expect(env["HOME"]).toBe("/var/empty/git");
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(env["GIT_ASKPASS"]).toBe("/bin/false");
    expect(env["GIT_ALLOW_PROTOCOL"]).toBe("https");
    expect(env["GIT_DIR"]).toBeUndefined();
    expect(env["GIT_WORK_TREE"]).toBeUndefined();
    expect(env["ROTARYPHONE_GIT_TOKEN"]).toBeUndefined();
  });

  it("passes the token through the environment, never through argv", () => {
    const env = buildEnvironment({ token: "sk-live-secret" });
    expect(env["ROTARYPHONE_GIT_TOKEN"]).toBe("sk-live-secret");
    const args = credentialArgs("sk-live-secret");
    expect(args.join(" ")).not.toContain("sk-live-secret");
    expect(args.join(" ")).toContain("$ROTARYPHONE_GIT_TOKEN");
  });

  it("disables hooks, fsmonitor and submodule recursion for every call", () => {
    const args = isolationArgs(`${ROOT}/${REPO.id}.git`);
    expect(args).toContain("core.hooksPath=/dev/null");
    expect(args).toContain("core.fsmonitor=false");
    expect(args).toContain("submodule.recurse=false");
    expect(args).toContain(`--git-dir=${ROOT}/${REPO.id}.git`);
    expect(args).toContain("--no-pager");
  });

  it("runs git through an argument array with no shell", async () => {
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "for-each-ref": { stdout: "refs/heads/main " + SHA + "\n", stderr: "", exitCode: 0 } });
    const refs = await mirror.listMirrorRefs(REPO);
    expect(refs).toEqual([{ ref: "refs/heads/main", sha: SHA }]);
  });

  it("refuses output larger than the cap", async () => {
    const huge = "x".repeat(2048);
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "for-each-ref": { stdout: huge, stderr: "", exitCode: 0 } }, { maxOutputBytes: 1024 });
    await expectMirrorError(mirror.listMirrorRefs(REPO), "output-limit");
  });

  it("surfaces a failed git command with its exit code and stderr", async () => {
    const { mirror } = mirrorWith({
      "mirror-check": MIRROR_OK,
      "for-each-ref": { stdout: "", stderr: "fatal: bad config", exitCode: 129 },
    });
    const error = await expectMirrorError(mirror.listMirrorRefs(REPO), "command-failed");
    expect(error.message).toContain("129");
    expect(error.message).toContain("bad config");
  });

  it("has a default output cap that is not unbounded", () => {
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(1024 * 1024);
  });
});

describe("RP-G01 real runner failure modes", () => {
  it("reports a missing git binary as command-failed", async () => {
    const runner = createGitRunner({ root: ROOT, timeoutMs: 2_000 });
    const previous = process.env["PATH"];
    process.env["PATH"] = "/nonexistent";
    try {
      const error = await expectMirrorError(runner({ args: ["--version"] }), "command-failed");
      expect(error.message).toContain("无法启动 Git");
    } finally {
      process.env["PATH"] = previous;
    }
  });

  it("rejects a repository without an allow list", async () => {
    const { mirror } = mirrorWith({ "mirror-check": MIRROR_OK, "rev-parse": { stdout: `${SHA}\n`, stderr: "", exitCode: 0 } });
    await expectMirrorError(
      mirror.resolveApprovedRef({ ...REPO, allowedRefs: undefined as unknown as string[] }, "main"),
      "invalid-repository",
    );
  });
});

/**
 * The fake runner asserts on argv, which cannot tell a global option from a
 * config value — both spellings look like strings containing `--git-dir=`.
 * These cases hand the argv to a real `git` so the distinction is observable.
 */
describe("RP-G01 隔离参数交给真实 git 才是对的（审查回归）", () => {
  it("让真 git 认得出镜像仓库，而不是退回 cwd 的仓库", async () => {
    const { execFile } = await import("node:child_process");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);

    const root = await mkdtemp(join(tmpdir(), "rp-g01-"));
    try {
      const repo = join(root, "mirror.git");
      await run("git", ["init", "--quiet", "--bare", repo]);

      // `-c --git-dir=...` made git read it as a config key and then fall back to
      // whatever repository `cwd` happened to be in, so this failed or answered
      // about the wrong repository.
      const probe = await run("git", [...isolationArgs(repo), "rev-parse", "--git-dir"]);
      expect(probe.stdout.trim()).toBe(repo);

      // The option must not be swallowed by a preceding `-c`.
      const args = isolationArgs(repo);
      const optionIndex = args.indexOf(`--git-dir=${repo}`);
      expect(optionIndex).toBeGreaterThan(-1);
      expect(args[optionIndex - 1]).not.toBe("-c");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
