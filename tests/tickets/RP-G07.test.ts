import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  ChangeError,
  collectChanges,
  createChangeCollector,
  normaliseRepoPath,
  parseRawDiff,
  parseStatus,
  pathInScope,
  readArgs,
  splitNullSeparatedPaths,
  statusLetters,
  type ChangeSet,
} from "@rotaryphone/runner/git/changes";

const run = promisify(execFile);

/**
 * A real repository, not a fixture of git output.
 *
 * The interesting cases here are exactly the ones a hand-written fixture gets
 * wrong: a path with a space, a rename across a directory, a CJK filename, and a
 * tree whose status has both staged and unstaged edits at once. Building them
 * in git means the parser is measured against what git actually emits.
 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Runner",
      GIT_AUTHOR_EMAIL: "runner@example.test",
      GIT_COMMITTER_NAME: "Runner",
      GIT_COMMITTER_EMAIL: "runner@example.test",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  return stdout;
}

async function expectChangeError(promise: Promise<unknown>, reason: string): Promise<ChangeError> {
  await expect(promise).rejects.toBeInstanceOf(ChangeError);
  try {
    await promise;
  } catch (error) {
    const failure = error as ChangeError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error("unreachable");
}

describe("RP-G07 NUL parsing", () => {
  it("splits on NUL and drops the trailing empty element", () => {
    expect(splitNullSeparatedPaths("a\0b\0")).toEqual(["a", "b"]);
    expect(splitNullSeparatedPaths("")).toEqual([]);
    // A path may contain anything except NUL, including a newline.
    expect(splitNullSeparatedPaths("with\nnewline.txt\0")).toEqual(["with\nnewline.txt"]);
  });

  it("refuses a stream that does not end on a terminator", () => {
    expect(() => splitNullSeparatedPaths("a\0b")).toThrow(/没有以 NUL 结束/);
    // The relaxed form exists for callers that already hold a complete string.
    expect(splitNullSeparatedPaths("a\0b", false)).toEqual(["a", "b"]);
  });

  it("parses a raw diff with a rename, keeping both sides", () => {
    const output = [
      ":100644 100644 5626abf a93aab0 M",
      "a.txt",
      ":000000 100644 0000000 3e75765 A",
      "added.txt",
      ":100644 100644 f719efd f719efd R100",
      "with space.txt",
      "renamed space.txt",
      ":100644 000000 587be6b 0000000 D",
      "sub/x.txt",
      "",
    ].join("\0");

    const changes = parseRawDiff(output);
    expect(changes.map((change) => change.status)).toEqual(["M", "A", "R", "D"]);
    const rename = changes[2]!;
    expect(rename.from).toBe("with space.txt");
    expect(rename.path).toBe("renamed space.txt");
    expect(rename.similarity).toBe(100);
    expect(changes[3]!.path).toBe("sub/x.txt");
  });

  it("raises truncated when a rename lost its destination", () => {
    // The exact failure the implementation constraint calls out: the half we
    // need for scope checking is the half that is missing.
    const output = [":100644 100644 f719efd f719efd R100", "with space.txt", ""].join("\0");
    expect(() => parseRawDiff(output)).toThrow(ChangeError);
    try {
      parseRawDiff(output);
    } catch (error) {
      expect((error as ChangeError).reason).toBe("truncated");
      expect((error as ChangeError).details["source"]).toBe("with space.txt");
    }
  });

  it("raises truncated when the record header has no path at all", () => {
    expect(() => parseRawDiff(":100644 100644 5626abf a93aab0 M\0")).toThrow(/缺少路径/);
  });

  it("marks symlinks and submodules from the git mode bits", () => {
    const output = [
      ":100644 120000 5626abf a93aab0 T",
      "link",
      ":160000 160000 587be6b 1234567 M",
      "vendor/lib",
      "",
    ].join("\0");
    const changes = parseRawDiff(output);
    expect(changes[0]!.symlink).toBe(true);
    expect(changes[1]!.submodule).toBe(true);
  });

  it("refuses an unknown status letter and a malformed header", () => {
    expect(() => parseRawDiff(":100644 100644 5626abf a93aab0 Q\0x\0")).toThrow(/未知的变更状态/);
    expect(() => parseRawDiff("nonsense\0")).toThrow(/无法识别的 raw diff/);
    expect(() => parseRawDiff(":100644\0x\0")).toThrow(/头部缺少字段/);
    expect(() => parseRawDiff(":100644 100644\0x\0")).toThrow(/头部字段不足/);
  });

  it("parses porcelain status where a rename source follows its destination", () => {
    const output = [" M a.txt", "R  back space.txt", "renamed space.txt", "?? untracked.txt", ""].join("\0");
    const records = parseStatus(output);
    expect(records).toHaveLength(3);
    expect(records[1]!.from).toBe("renamed space.txt");
    expect(records[1]!.path).toBe("back space.txt");
    expect(records[2]!.path).toBe("untracked.txt");
    expect(statusLetters(records[0]!)).toEqual({ status: "M", origin: "worktree" });
    expect(statusLetters(records[1]!)).toEqual({ status: "R", origin: "index" });
    // A record with both halves set reports the staged half: the index moved
    // first, the working tree edit is a second fact about the same path.
    expect(statusLetters({ x: "M", y: "M", path: "f" })).toEqual({ status: "M", origin: "index" });
  });

  it("treats any unmerged combination as a conflict", () => {
    for (const code of ["UU", "AA", "DD", "AU", "UA", "DU", "UD"]) {
      expect(statusLetters({ x: code[0]!, y: code[1]!, path: "f" }).status).toBe("U");
    }
  });
});

describe("RP-G07 path rules", () => {
  it("matches scope prefixes on whole segments only", () => {
    expect(pathInScope("src/app/main.ts", ["src/app"])).toBe(true);
    expect(pathInScope("src/app", ["src/app"])).toBe(true);
    expect(pathInScope("src/apple/main.ts", ["src/app"])).toBe(false);
    expect(pathInScope("anything", [""])).toBe(true);
    expect(pathInScope("anything", [])).toBe(false);
  });

  it("normalises a scope prefix and refuses escapes", () => {
    expect(normaliseRepoPath("src/app/", "p")).toBe("src/app");
    expect(normaliseRepoPath("", "p")).toBe("");
    expect(() => normaliseRepoPath("/etc", "p")).toThrow(/不能以 \/ 开头/);
    expect(() => normaliseRepoPath("C:\\x", "p")).toThrow(/Windows 绝对路径/);
    expect(() => normaliseRepoPath("a\\b", "p")).toThrow(/反斜杠/);
    expect(() => normaliseRepoPath("a/../b", "p")).toThrow(/\.\./);
    expect(() => normaliseRepoPath("a\u0000b", "p")).toThrow(/NUL/);
  });

  it("passes an argv the project cannot hook into", () => {
    const command = readArgs("/work", ["status"]);
    expect(command.cwd).toBe("/work");
    expect(command.args).toContain("core.hooksPath=/dev/null");
    expect(command.args).toContain("core.fsmonitor=false");
    expect(command.args).toContain("--literal-pathspecs");
    expect(command.args).not.toContain("--ext-diff");
  });
});

describe("RP-G07 against a real repository", () => {
  let repo: string;
  let baseSha: string;
  let candidateSha: string;

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "rp-g07-"));
    await git(repo, "init", "--quiet", "--initial-branch=main", ".");
    await mkdir(join(repo, "sub"), { recursive: true });
    await writeFile(join(repo, "a.txt"), "one\n");
    await writeFile(join(repo, "with space.txt"), "two\n");
    await writeFile(join(repo, "sub", "x.txt"), "x\n");
    await writeFile(join(repo, "中文.txt"), "中\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "--quiet", "-m", "base");
    baseSha = (await git(repo, "rev-parse", "HEAD")).trim();

    await writeFile(join(repo, "a.txt"), "one changed\n");
    await git(repo, "mv", "with space.txt", "renamed space.txt");
    await rm(join(repo, "sub", "x.txt"));
    await writeFile(join(repo, "added.txt"), "new\n");
    await writeFile(join(repo, "中文.txt"), "中二\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "--quiet", "-m", "second");
    candidateSha = (await git(repo, "rev-parse", "HEAD")).trim();

    // After the candidate commit: one unstaged edit inside scope, one untracked
    // file outside it, and a staged edit outside it.
    await writeFile(join(repo, "a.txt"), "one changed again\n");
    await writeFile(join(repo, "infra-leak.txt"), "escaped\n");
    await mkdir(join(repo, "infra"), { recursive: true });
    await writeFile(join(repo, "infra", "secret.txt"), "escaped\n");
    await git(repo, "add", "infra/secret.txt");
  });

  afterAll(async () => {
    if (repo !== undefined) await rm(repo, { recursive: true, force: true });
  });

  it("collects A/M/D/R across three commits with CJK and spaced paths", async () => {
    const set = await collectChanges({
      baseSha,
      candidateSha,
      workingDirectory: repo,
      allowedPaths: ["", "infra"],
    });

    const byStatus = new Map(set.changes.map((change) => [change.path, change.status]));
    expect(byStatus.get("a.txt")).toBe("M");
    expect(byStatus.get("added.txt")).toBe("A");
    expect(byStatus.get("sub/x.txt")).toBe("D");
    expect(byStatus.get("中文.txt")).toBe("M");
    const rename = set.changes.find((change) => change.status === "R");
    expect(rename?.from).toBe("with space.txt");
    expect(rename?.path).toBe("renamed space.txt");
    expect(set.baseSha).toBe(baseSha);
    expect(set.candidateSha).toBe(candidateSha);
  });

  it("sees the uncommitted edit and the untracked file, not just the commit", async () => {
    // This is the whole point: checking only the candidate commit would report
    // an in-scope run while `infra/secret.txt` sits staged and unexamined.
    const set = await collectChanges({
      baseSha,
      candidateSha,
      workingDirectory: repo,
      allowedPaths: ["a.txt", "with space.txt", "renamed space.txt", "added.txt", "sub", "中文.txt"],
    });

    expect(set.untracked).toContain("infra-leak.txt");
    expect(set.outOfScope).toContain("infra-leak.txt");
    expect(set.outOfScope).toContain("infra/secret.txt");
    expect(set.verdict).toBe("out-of-scope");
  });

  it("refuses a rename whose destination left the allowed paths", async () => {
    const set = await collectChanges({
      baseSha,
      candidateSha,
      workingDirectory: repo,
      allowedPaths: ["a.txt", "added.txt", "sub", "中文.txt", "with space.txt"],
    });
    // The source was in scope, the destination is not: content moved out.
    expect(set.outOfScope).toContain("renamed space.txt");
  });

  it("reports out-of-scope, and refuses to sign off, when any path escapes", async () => {
    const collector = createChangeCollector();
    const set = await collector.collect({
      baseSha,
      workingDirectory: repo,
      allowedPaths: ["a.txt"],
    });
    expect(set.verdict).toBe("out-of-scope");
    expect(set.allowedPaths).toEqual(["a.txt"]);
    let raised: ChangeError | undefined;
    try {
      collector.assertInScope(set);
    } catch (error) {
      raised = error as ChangeError;
    }
    expect(raised?.reason).toBe("out-of-scope");
    // Only the working directory is inspected here, so the two escapes are the
    // staged file and the untracked one; the committed set is checked separately.
    expect(raised?.details["outOfScope"]).toEqual(["infra-leak.txt", "infra/secret.txt"]);
    expect(raised?.details["allowedPaths"]).toEqual(["a.txt"]);
  });

  it("signs off a change set that stayed inside its allowance", async () => {
    const clean = await mkdtemp(join(tmpdir(), "rp-g07-signoff-"));
    try {
      await run("git", ["clone", "--quiet", "--shared", repo, clean]);
      await run("git", ["checkout", "--quiet", "--detach", baseSha], { cwd: clean });
      await run("git", ["cherry-pick", "--no-commit", candidateSha], { cwd: clean });
      const collector = createChangeCollector();
      const set = await collector.collect({
        baseSha,
        workingDirectory: clean,
        // Every path the candidate touches, listed exactly — no blanket "".
        allowedPaths: ["a.txt", "added.txt", "sub", "中文.txt", "with space.txt", "renamed space.txt"],
      });
      expect(set.changes.length).toBeGreaterThanOrEqual(5);
      expect(set.untracked).toEqual([]);
      expect(set.outOfScope).toEqual([]);
      expect(set.verdict).toBe("in-scope");
      expect(() => collector.assertInScope(set)).not.toThrow();
    } finally {
      await rm(clean, { recursive: true, force: true });
    }
  });

  it("does not accept an abbreviated or symbolic base", async () => {
    await expectChangeError(
      collectChanges({ baseSha: baseSha.slice(0, 12), workingDirectory: repo, allowedPaths: [""] }),
      "invalid-input",
    );
    await expectChangeError(
      collectChanges({ baseSha: "main", workingDirectory: repo, allowedPaths: [""] }),
      "invalid-input",
    );
  });

  it("reports not-a-repository for a directory that is not one", async () => {
    const plain = await mkdtemp(join(tmpdir(), "rp-g07-plain-"));
    try {
      await expectChangeError(
        collectChanges({ baseSha, workingDirectory: plain, allowedPaths: [""] }),
        "not-a-repository",
      );
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("keeps a commit change and a later working-tree change as two records", async () => {
    // `a.txt` is modified in the candidate commit and modified again afterwards.
    // Both facts have to survive: the first says what the run delivered, the
    // second says it left the tree dirty.
    const set = await collectChanges({
      baseSha,
      candidateSha,
      workingDirectory: repo,
      allowedPaths: [""],
    });
    const forPath = set.changes.filter((change) => change.path === "a.txt");
    expect(forPath.map((change) => change.origin).sort()).toEqual(["commit", "worktree"]);
    expect(set.originCounts).toEqual(
      expect.objectContaining({ commit: expect.any(Number), index: expect.any(Number) }),
    );
  });

  it("produces an empty set when nothing changed since the candidate", async () => {
    const clean = await mkdtemp(join(tmpdir(), "rp-g07-clean-"));
    try {
      await run("git", ["clone", "--quiet", "--shared", repo, clean]);
      await run("git", ["checkout", "--quiet", "--detach", candidateSha], { cwd: clean });
      const set: ChangeSet = await collectChanges({
        baseSha: candidateSha,
        candidateSha,
        workingDirectory: clean,
        allowedPaths: [""],
      });
      expect(set.empty).toBe(true);
      expect(set.verdict).toBe("in-scope");
      expect(set.changes).toHaveLength(0);
    } finally {
      await rm(clean, { recursive: true, force: true });
    }
  });
});
