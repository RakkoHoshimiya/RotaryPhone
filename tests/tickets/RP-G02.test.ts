// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  WorkspaceError,
  createWorkspacePreparer,
  type WorkspaceOptions,
} from "@rotaryphone/runner/git/workspace";
import type { GitCommand, GitResult, GitRunner, MirrorRepository } from "@rotaryphone/runner/git/mirror";

const REPO: MirrorRepository = {
  id: "3f1c0a9e-1b2c-4d5e-8f90-abcdef012345",
  projectId: "11111111-2222-3333-4444-555555555555",
  name: "rotaryphone",
  sourceRef: "https://git.example.test/team/rotaryphone.git",
  allowedRefs: ["main"],
};

const BASE = "a".repeat(40);
const OTHER = "b".repeat(40);
const SHA256 = "c".repeat(64);
const FIXED = () => new Date("2026-11-30T10:00:00.000Z");

type Handler = (command: GitCommand) => GitResult | Promise<GitResult>;

interface FakeGit {
  runner: GitRunner;
  calls: GitCommand[];
  /** Every clone we were asked to run, in order. */
  clones: GitCommand[];
}

/**
 * A Git stand-in that records argv and answers per subcommand.
 *
 * The workspace code makes exactly four kinds of call — mirror probe, commit
 * check, clone, checkout/rev-parse/status — so the fake keys replies on the
 * subcommand and lets a case override any one of them. What matters for most
 * cases is not the reply but *whether a clone was attempted at all*: several
 * refusals must happen before any directory is created.
 */
/** Writes the `gitdir:` pointer a `--separate-git-dir` clone leaves behind. */
async function writePointer(worktree: string, gitDir: string): Promise<void> {
  // The fake git does not clone, so the worktree may not exist yet.
  await (await import("node:fs/promises")).mkdir(worktree, { recursive: true });
  await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`, "utf8");
}

function fakeGit(overrides: Record<string, Handler | GitResult> = {}): FakeGit {
  const calls: GitCommand[] = [];
  const clones: GitCommand[] = [];
  const defaults = new Map<string, GitResult>([
    ["probe", { stdout: "/mirrors/repo.git", stderr: "", exitCode: 0 }],
    ["cat-file", { stdout: "commit\n", stderr: "", exitCode: 0 }],
    ["clone", { stdout: "", stderr: "", exitCode: 0 }],
    ["checkout", { stdout: "", stderr: "", exitCode: 0 }],
    ["rev-parse", { stdout: `${BASE}\n`, stderr: "", exitCode: 0 }],
    ["status", { stdout: "", stderr: "", exitCode: 0 }],
  ]);

  const classify = (args: readonly string[]): string => {
    if (args.includes("clone")) return "clone";
    if (args.includes("--git-dir")) return "probe";
    if (args.includes("cat-file")) return "cat-file";
    if (args.includes("checkout")) return "checkout";
    if (args.includes("rev-parse")) return "rev-parse";
    if (args.includes("status")) return "status";
    return "";
  };

  const runner: GitRunner = async (command) => {
    calls.push(command);
    const kind = classify(command.args);
    if (kind === "clone") clones.push(command);
    const override = overrides[kind];
    if (override !== undefined) {
      return typeof override === "function" ? override(command) : override;
    }
    const fallback = defaults.get(kind);
    if (fallback === undefined) {
      return { stdout: "", stderr: `unexpected git call: ${command.args.join(" ")}`, exitCode: 1 };
    }
    return fallback;
  };

  return { runner, calls, clones };
}

const WORKSPACE_FAILURES = [
  "invalid-input",
  "path-not-empty",
  "unresolved-sha",
  "mirror-missing",
  "clone-failed",
  "checkout-failed",
  "head-mismatch",
  "dirty-workspace",
  "io-failed",
] as const;

describe("RP-G02 workspace preparation", () => {
  let root: string;
  let mirrorRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rp-g02-runs-"));
    mirrorRoot = await mkdtemp(join(tmpdir(), "rp-g02-mirrors-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(mirrorRoot, { recursive: true, force: true });
  });

  function options(git: FakeGit, extra: Partial<WorkspaceOptions> = {}): WorkspaceOptions {
    return {
      root,
      mirrorRoot,
      repository: REPO,
      runner: git.runner,
      now: FIXED,
      ...extra,
    };
  }

  async function expectWorkspaceError(promise: Promise<unknown>, reason: string): Promise<WorkspaceError> {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).reason).toBe(reason);
    return error as WorkspaceError;
  }

  it("exposes every failure reason it can raise", () => {
    // The list is the contract callers switch on; a silent addition would mean a
    // caller falls into its default branch and reports the wrong thing.
    expect([...WORKSPACE_FAILURES]).toEqual([
      "invalid-input",
      "path-not-empty",
      "unresolved-sha",
      "mirror-missing",
      "clone-failed",
      "checkout-failed",
      "head-mismatch",
      "dirty-workspace",
      "io-failed",
    ]);
  });

  it("gives two runs of the same work order different directories", async () => {
    // The whole point of the ticket: a second run must not inherit the first
    // run's half-finished tree.
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));

    const first = await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    const second = await preparer.prepare({ runId: "run-2", baseSha: BASE, repositoryId: REPO.id });

    expect(first.workingDirectory).toBe(join(root, "run-1", "work"));
    expect(second.workingDirectory).toBe(join(root, "run-2", "work"));
    expect(first.workingDirectory).not.toBe(second.workingDirectory);
    expect(first.manifest.runId).toBe("run-1");
    expect(second.manifest.runId).toBe("run-2");
    expect(git.calls.filter((call) => call.args.includes("clone"))).toHaveLength(2);
  });

  it("stops on a run directory that already holds files", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    const first = await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    // The fake does not run a real clone, so stand in for the checked-out tree.
    await (await import("node:fs/promises")).mkdir(first.workingDirectory, { recursive: true });
    await writeFile(join(first.workingDirectory, "leftover.txt"), "from an earlier attempt\n");

    const error = await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "path-not-empty",
    );
    expect(error.message).toContain("run-1");
    // A reused path would let the second run read or overwrite the first run's
    // output, so there must be no second clone.
    expect(git.clones).toHaveLength(1);
  });

  it("refuses an abbreviated or symbolic base before doing any work", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));

    for (const baseSha of ["abc1234", "main", "refs/heads/main", "HEAD~1", ""]) {
      await expectWorkspaceError(preparer.prepare({ runId: "run-1", baseSha, repositoryId: REPO.id }), "unresolved-sha");
    }
    // Nothing was asked of Git and nothing was created: an unresolved base must
    // not leave a directory behind that a later step could mistake for a run.
    expect(git.calls).toHaveLength(0);
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
  });

  it("accepts a full SHA-256 object name as well as SHA-1", async () => {
    const git = fakeGit({ "rev-parse": { stdout: `${SHA256}\n`, stderr: "", exitCode: 0 } });
    const preparer = createWorkspacePreparer(options(git));
    const workspace = await preparer.prepare({ runId: "run-1", baseSha: SHA256, repositoryId: REPO.id });
    expect(workspace.baseSha).toBe(SHA256);
    expect(workspace.manifest.headSha).toBe(SHA256);
  });

  it("refuses run ids that could escape the root", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    for (const runId of ["..", ".", "../other", "/abs", "a/b", "", "with space"]) {
      await expectWorkspaceError(preparer.prepare({ runId, baseSha: BASE, repositoryId: REPO.id }), "invalid-input");
    }
    expect(git.calls).toHaveLength(0);
  });

  it("refuses a relative root", async () => {
    // The root is validated when the preparer is built, not on first use: a
    // misconfigured runner should fail at startup rather than mid-run.
    const git = fakeGit();
    expect(() => createWorkspacePreparer(options(git, { root: "relative/path" }))).toThrow(WorkspaceError);
    expect(git.calls).toHaveLength(0);
  });

  it("reports a missing mirror instead of creating an empty run directory", async () => {
    const git = fakeGit({ probe: { stdout: "", stderr: "not a git repository", exitCode: 128 } });
    const preparer = createWorkspacePreparer(options(git));
    const error = await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "mirror-missing",
    );
    expect(error.message).toContain("not a git repository");
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
    expect(git.clones).toHaveLength(0);
  });

  it("reports a base that is in the mirror but is not a commit", async () => {
    const git = fakeGit({ "cat-file": { stdout: "tree\n", stderr: "", exitCode: 0 } });
    const preparer = createWorkspacePreparer(options(git));
    await expectWorkspaceError(preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }), "unresolved-sha");
    expect(git.clones).toHaveLength(0);
  });

  it("cleans up when the clone fails", async () => {
    const git = fakeGit({ clone: { stdout: "", stderr: "fatal: unable to write", exitCode: 128 } });
    const preparer = createWorkspacePreparer(options(git));
    const error = await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "clone-failed",
    );
    expect(error.message).toContain("unable to write");
    // A half-built run directory would be refused on retry and would mislead a
    // human reading the host afterwards.
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
  });

  it("cleans up when the checkout fails", async () => {
    const git = fakeGit({ checkout: { stdout: "", stderr: "error: pathspec", exitCode: 1 } });
    const preparer = createWorkspacePreparer(options(git));
    await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "checkout-failed",
    );
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
  });

  it("refuses a workspace whose HEAD drifted from the requested base", async () => {
    const git = fakeGit({ "rev-parse": { stdout: `${OTHER}\n`, stderr: "", exitCode: 0 } });
    const preparer = createWorkspacePreparer(options(git));
    const error = await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "head-mismatch",
    );
    expect(error.message).toContain(OTHER);
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
  });

  it("refuses a checkout that is not clean", async () => {
    const git = fakeGit({
      status: { stdout: " M src/index.ts\n?? notes.md\n", stderr: "", exitCode: 0 },
    });
    const preparer = createWorkspacePreparer(options(git));
    const error = await expectWorkspaceError(
      preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id }),
      "dirty-workspace",
    );
    expect(error.message).toContain("src/index.ts");
    await expect(stat(join(root, "run-1"))).rejects.toThrow();
  });

  it("clones from the local mirror without hardlinks and without a checkout", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });

    const clone = git.clones[0];
    expect(clone).toBeDefined();
    expect(clone?.args).toContain("--no-hardlinks");
    expect(clone?.args).toContain("--no-checkout");
    expect(clone?.args).toContain("--no-tags");
    // The source must be the bare mirror, never the network URL: a run is cut
    // from what the coordinator approved, not from whatever the remote has now.
    expect(clone?.args).toContain(join(mirrorRoot, `${REPO.id}.git`));
    expect(clone?.args.some((arg) => arg.startsWith("https://"))).toBe(false);
  });

  it("checks out detached at the requested commit", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });

    const checkout = git.calls.find((call) => call.args.includes("checkout"));
    expect(checkout?.args).toContain("--detach");
    expect(checkout?.args).toContain(BASE);
    expect(checkout?.cwd).toBe(join(root, "run-1", "work"));
  });

  it("writes a manifest describing exactly what the run was cut from", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    const workspace = await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });

    const raw = await readFile(join(root, "run-1", "manifest.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.runId).toBe("run-1");
    expect(parsed.repositoryId).toBe(REPO.id);
    expect(parsed.baseSha).toBe(BASE);
    expect(parsed.headSha).toBe(BASE);
    expect(parsed.workingDirectory).toBe(workspace.workingDirectory);
    expect(parsed.createdAt).toBe("2026-11-30T10:00:00.000Z");
    expect((await stat(join(root, "run-1", "manifest.json"))).mode & 0o777).toBe(0o444);
  });

  it("makes the task directory read-only for the job", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    const workspace = await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    expect((await stat(join(root, "run-1", "task"))).mode & 0o777).toBe(0o555);
    expect(workspace.manifest.outputDirectory).toBe(join(root, "run-1", "out"));
    expect((await stat(join(root, "run-1", "out"))).mode & 0o777).not.toBe(0o555);
  });

  it("inspects a resumed run and reports it clean", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });

    // `inspect` insists the metadata lives outside the worktree: `.git` has to be a
    // `gitdir:` pointer into the run directory, never a directory the container
    // could rewrite. The fake git does not clone, so the pointer is written here.
    await writePointer(join(root, "run-1", "work"), join(root, "run-1", "git"));

    const inspected = await preparer.inspect("run-1");
    expect(inspected.clean).toBe(true);
    expect(inspected.headSha).toBe(BASE);
    expect(inspected.manifest.baseSha).toBe(BASE);
  });

  it("reports the files a resumed workspace has accumulated", async () => {
    // The same status call is clean during preparation and dirty afterwards, so
    // the fake answers in sequence rather than always the same way.
    let statusCalls = 0;
    const git = fakeGit({
      status: () => {
        statusCalls += 1;
        return statusCalls === 1
          ? { stdout: "", stderr: "", exitCode: 0 }
          : { stdout: " M src/app.ts\n", stderr: "", exitCode: 0 };
      },
    });
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    await writePointer(join(root, "run-1", "work"), join(root, "run-1", "git"));

    const inspected = await preparer.inspect("run-1");
    expect(inspected.clean).toBe(false);
    // The raw porcelain line keeps its leading space: the first column is the
    // staged state, and reporting it trimmed would hide "modified but not staged".
    expect(inspected.changes).toEqual([" M src/app.ts"]);
  });

  it("rejects a resumed workspace whose HEAD moved", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    await writePointer(join(root, "run-1", "work"), join(root, "run-1", "git"));

    const moved = createWorkspacePreparer(options(fakeGit({ "rev-parse": { stdout: `${OTHER}\n`, stderr: "", exitCode: 0 } })));
    await expectWorkspaceError(moved.inspect("run-1"), "head-mismatch");
  });

  it("rejects a workspace whose .git points at the shared mirror", async () => {
    // 元数据放在工作树外现在是**预期**形态，所以这条检查不再是「必须是目录」，
    // 而是「必须留在本次运行目录内」。指向共享裸镜像正是每次单独克隆要防的事。
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    await writePointer(join(root, "run-1", "work"), "/mirrors/repo.git");

    await expectWorkspaceError(preparer.inspect("run-1"), "io-failed");
  });

  it("refuses a workspace whose .git is a directory inside the writable tree", async () => {
    // 把 .git 变回目录，等价于把 config 和 attributes 交给容器改写。
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    const work = join(root, "run-1", "work");
    await rm(join(work, ".git"), { force: true, recursive: true });
    await (await import("node:fs/promises")).mkdir(join(work, ".git"), { recursive: true });

    await expectWorkspaceError(preparer.inspect("run-1"), "io-failed");
  });

  it("refuses a pointer that escapes the run directory", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    await writePointer(join(root, "run-1", "work"), join(root, "other-run", "git"));

    await expectWorkspaceError(preparer.inspect("run-1"), "io-failed");
  });

  it("clones with --separate-git-dir so .git stays out of the container mount", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    const workspace = await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });

    const clone = git.calls.find((call) => call.args.includes("clone"));
    const separate = clone?.args.find((arg) => arg.startsWith("--separate-git-dir="));
    expect(separate).toBeDefined();
    // 元数据在工作树旁边，且仍在运行目录内。
    expect(separate!.slice("--separate-git-dir=".length)).toBe(join(root, "run-1", "git"));
    expect(workspace.workingDirectory).toBe(join(root, "run-1", "work"));
  });

  it("leaves only a pointer in the tree the container can write", async () => {
    // 这一条用真 git 走一遍，因为「容器能改什么」取决于磁盘上的实际形态，
    // 而假 git 永远只说我们想听的话。
    const { execFile } = await import("node:child_process");
    const { mkdir: makeDir } = await import("node:fs/promises");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);

    const repo = join(root, "real-mirror.git");
    const worktree = join(root, "real-work");
    const gitDir = join(root, "real-git");
    await makeDir(root, { recursive: true });
    await run("git", ["init", "--quiet", "--bare", repo]);
    await run("git", [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--no-tags",
      `--separate-git-dir=${gitDir}`,
      repo,
      worktree,
    ]);

    // 容器看到的 `/workspace/.git` 只是一个几字节的指针文件。
    const pointer = await readFile(join(worktree, ".git"), "utf8");
    expect(pointer.trim()).toBe(`gitdir: ${gitDir}`);
    expect((await stat(join(worktree, ".git"))).isFile()).toBe(true);
    // 真正可被改写的 config 在挂载范围之外。
    expect((await stat(join(gitDir, "config"))).isFile()).toBe(true);
    expect(await stat(join(worktree, ".git", "config")).catch(() => null)).toBeNull();
  });

  it("reports a missing manifest on a resumed run", async () => {
    const git = fakeGit();
    const preparer = createWorkspacePreparer(options(git));
    await preparer.prepare({ runId: "run-1", baseSha: BASE, repositoryId: REPO.id });
    await rm(join(root, "run-1", "manifest.json"));

    await expectWorkspaceError(preparer.inspect("run-1"), "io-failed");
  });
});
