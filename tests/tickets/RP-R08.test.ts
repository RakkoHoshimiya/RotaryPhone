import { describe, expect, it } from "vitest";

import {
  RESULT_DECLARATION_KEYS,
  REQUIRED_RESULT_KEYS,
  RESULT_LIMITS,
  STANDARD_LIBRARY_MARKER,
  VERIFICATION_OUTCOMES,
  assertResultDeclaration,
  normaliseClaimedPath,
  reconcileClaimedPaths,
  validateResultDeclaration,
} from "@rotaryphone/contracts/reporting/result";

import {
  AWAITING_PROMPTS,
  MAX_RESULT_BYTES,
  RESULT_READ_FAILURES,
  RESULT_RELATIVE_PATH,
  closingBlocker,
  isInside,
  readResult,
  type ResultFs,
} from "@rotaryphone/runner/reporting/result";

const ROOT = "/runs/run-1";
const FILE = `${ROOT}/out/result.json`;

/**
 * A tiny in-memory file system.
 *
 * The interesting cases here are the ones you cannot easily create on a real
 * disk inside a test — a symlink pointing at a file that is *allowed*, a file
 * whose size changes between `stat` and `read`. Making `realpath` an explicit
 * table lets each of them be written down as data.
 */
interface FakeEntry {
  kind: "file" | "dir" | "symlink";
  body?: string;
  size?: number;
  target?: string;
}

function fakeFs(entries: Record<string, FakeEntry>): ResultFs & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async realpath(path) {
      const entry = entries[path];
      if (entry === undefined) throw new Error(`ENOENT: ${path}`);
      if (entry.kind === "symlink") {
        const target = entry.target ?? "";
        const resolved = entries[target];
        if (resolved === undefined) throw new Error(`ENOENT: ${target}`);
        return target;
      }
      return path;
    },
    async lstat(path) {
      const entry = entries[path];
      if (entry === undefined) throw new Error(`ENOENT: ${path}`);
      const body = entry.body ?? "";
      return {
        isFile: () => entry.kind === "file",
        isSymbolicLink: () => entry.kind === "symlink",
        size: entry.size ?? Buffer.byteLength(body, "utf8"),
      };
    },
    async readFile(path, _encoding) {
      reads.push(path);
      const entry = entries[path];
      if (entry === undefined) throw new Error(`ENOENT: ${path}`);
      return entry.body ?? "";
    },
  };
}

function validResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    completed: true,
    summary: "实现了结果声明的读取与校验",
    verificationClaim: { commands: ["pnpm test:ticket RP-R08"], outcome: "passed" },
    changedPathsClaim: ["apps/runner/src/reporting/result.ts"],
    openIssues: [],
    implementationSummary: {
      libraries: [{ name: "标准库", versionOrRef: "", usage: "读取文件与解析 JSON" }],
      steps: ["定义契约", "实现读取", "补测试"],
      entryPaths: ["apps/runner/src/reporting/result.ts"],
      deviations: [],
    },
    ...overrides,
  };
}

function fsWith(result: unknown, overrides: Record<string, FakeEntry> = {}) {
  return fakeFs({
    [ROOT]: { kind: "dir" },
    [`${ROOT}/out`]: { kind: "dir" },
    [FILE]: { kind: "file", body: JSON.stringify(result) },
    ...overrides,
  });
}

describe("RP-R08 vocabulary", () => {
  it("names the six declaration keys in the prompt's order", () => {
    expect([...RESULT_DECLARATION_KEYS]).toEqual([
      "completed",
      "summary",
      "verificationClaim",
      "changedPathsClaim",
      "openIssues",
      "implementationSummary",
    ]);
  });

  it("does not require the summary block, because older results do not have it", () => {
    expect([...REQUIRED_RESULT_KEYS]).toEqual([
      "completed",
      "summary",
      "verificationClaim",
      "changedPathsClaim",
      "openIssues",
    ]);
    expect(REQUIRED_RESULT_KEYS as readonly string[]).not.toContain("implementationSummary");
  });

  it("treats not-run as a real answer", () => {
    expect([...VERIFICATION_OUTCOMES]).toEqual(["passed", "failed", "not-run"]);
  });

  it("pins the result path inside the output directory", () => {
    expect(RESULT_RELATIVE_PATH).toBe("out/result.json");
  });

  it("names every refusal", () => {
    expect([...RESULT_READ_FAILURES]).toEqual([
      "path-escapes-output",
      "symlink-result",
      "not-a-file",
      "missing-file",
      "too-large",
      "unreadable",
      "bad-json",
    ]);
  });

  it("keeps a prompt for every key an old result may be missing", () => {
    for (const key of RESULT_DECLARATION_KEYS) {
      expect(AWAITING_PROMPTS[key]).toBeTruthy();
    }
  });

  it("states the size ceiling it enforces", () => {
    expect(MAX_RESULT_BYTES).toBe(512 * 1024);
    expect(MAX_RESULT_BYTES).toBeGreaterThan(RESULT_LIMITS.summary);
  });
});

describe("RP-R08 a good result reads clean", () => {
  it("comes back ready with every field", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(outcome.status).toBe("ready");
    expect(outcome.refusal).toBeNull();
    expect(outcome.awaiting).toEqual([]);
    expect(outcome.errors).toEqual({});
    expect(outcome.awaitingSummary).toBe(false);
    expect(outcome.declaration).toMatchObject({
      completed: true,
      summary: "实现了结果声明的读取与校验",
      verificationClaim: { outcome: "passed", commands: ["pnpm test:ticket RP-R08"] },
      changedPathsClaim: ["apps/runner/src/reporting/result.ts"],
      openIssues: [],
    });
  });

  it("reports the canonical path and the byte count", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(outcome.path).toBe(FILE);
    expect(outcome.bytes).toBeGreaterThan(100);
  });

  it("keeps the summary block as written", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(outcome.declaration?.implementationSummary).toEqual({
      libraries: [{ name: "标准库", versionOrRef: "", usage: "读取文件与解析 JSON" }],
      steps: ["定义契约", "实现读取", "补测试"],
      entryPaths: ["apps/runner/src/reporting/result.ts"],
      deviations: [],
    });
  });

  it("accepts a result with no open issues and no deviations", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(outcome.declaration?.openIssues).toEqual([]);
    expect(outcome.declaration?.implementationSummary?.deviations).toEqual([]);
  });

  it("reports that a run may be closed when everything is answered", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(closingBlocker(outcome)).toBeNull();
  });
});

describe("RP-R08 a missing file is not a crash", () => {
  it("says the file is missing rather than throwing", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [`${ROOT}/out`]: { kind: "dir" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("missing-file");
    expect(outcome.refusal?.detail).toContain("没有读到结果文件");
    expect(outcome.declaration).toBeNull();
  });

  it("says the output directory is missing when even that is gone", async () => {
    const outcome = await readResult({ fs: fakeFs({}) }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("missing-file");
    expect(outcome.refusal?.detail).toContain("输出目录不存在");
  });

  it("tells a human why the run cannot be closed", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(closingBlocker(outcome)).toContain("没有读到结果文件");
  });
});

describe("RP-R08 bad JSON is a defect, not a to-do", () => {
  it("refuses a file that is not JSON at all", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body: "这不是 JSON" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("bad-json");
    expect(outcome.awaiting).toEqual([]);
  });

  it("refuses a truncated object", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body: '{"completed": true,' } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("bad-json");
  });

  it("refuses an array at the top level", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body: "[1,2,3]" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("bad-json");
    expect(outcome.refusal?.detail).toContain("最外层必须是一个 JSON 对象");
  });

  it("distinguishes an unreadable shape from a missing field", async () => {
    const withoutClaim: Record<string, unknown> = validResult();
    delete withoutClaim.verificationClaim;
    const outcome = await readResult({ fs: fsWith(withoutClaim) }, { outputRoot: ROOT });
    // Absent is a to-do, not a defect: `awaiting`, never `rejected`.
    expect(outcome.status).toBe("awaiting");
    expect(outcome.awaiting.join(" ")).toContain("实际运行过的命令");
  });

  it("rejects a file whose fields have the wrong type rather than repairing them", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult({ completed: "true" })) },
      { outputRoot: ROOT },
    );
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("bad-json");
    expect(outcome.errors.completed).toContain("true 或 false");
  });

  it("reports five problems at once instead of one per attempt", async () => {
    const outcome = await readResult(
      {
        fs: fsWith({
          completed: 1,
          summary: 42,
          verificationClaim: { commands: "pnpm test", outcome: "maybe" },
          changedPathsClaim: "src/a.ts",
          openIssues: "none",
        }),
      },
      { outputRoot: ROOT },
    );
    expect(outcome.status).toBe("rejected");
    expect(Object.keys(outcome.errors).length).toBeGreaterThanOrEqual(5);
  });
});

describe("RP-R08 a symlink is refused even when it points inside", () => {
  it("refuses a link that points at an allowed file", async () => {
    const fs = fakeFs({
      [ROOT]: { kind: "dir" },
      [`${ROOT}/out`]: { kind: "dir" },
      [FILE]: { kind: "symlink", target: `${ROOT}/out/other.json` },
      [`${ROOT}/out/other.json`]: { kind: "file", body: JSON.stringify(validResult()) },
    });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("symlink-result");
    expect(outcome.refusal?.detail).toContain("符号链接");
  });

  it("never reads the bytes of a refused link", async () => {
    const fs = fakeFs({
      [ROOT]: { kind: "dir" },
      [FILE]: { kind: "symlink", target: `${ROOT}/out/other.json` },
      [`${ROOT}/out/other.json`]: { kind: "file", body: JSON.stringify(validResult()) },
    });
    await readResult({ fs }, { outputRoot: ROOT });
    expect(fs.reads).not.toContain(FILE);
  });

  it("refuses a link pointing outside the run entirely", async () => {
    const fs = fakeFs({
      [ROOT]: { kind: "dir" },
      [FILE]: { kind: "symlink", target: "/etc/passwd" },
    });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.status).toBe("rejected");
    expect(["symlink-result", "path-escapes-output"]).toContain(outcome.refusal?.code);
  });

  it("refuses a directory where the result belongs", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "dir" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("not-a-file");
  });
});

describe("RP-R08 a path that escapes is refused by name", () => {
  it("refuses a relative path with .. before touching the disk", async () => {
    const fs = fsWith(validResult());
    const outcome = await readResult({ fs }, { outputRoot: ROOT, relativePath: "../../../etc/passwd" });
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("path-escapes-output");
    expect(fs.reads).toEqual([]);
  });

  it("refuses an absolute result path", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult()) },
      { outputRoot: ROOT, relativePath: "/etc/passwd" },
    );
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("path-escapes-output");
  });

  it("catches a resolved path that lands outside the real root", async () => {
    // The string looks fine; only the resolved path disagrees.
    const fs = fakeFs({
      [ROOT]: { kind: "dir" },
      "/elsewhere/out/result.json": { kind: "file", body: JSON.stringify(validResult()) },
    });
    const outcome = await readResult(
      { fs },
      { outputRoot: ROOT, relativePath: "/elsewhere/out/result.json" },
    );
    expect(outcome.status).toBe("rejected");
    expect(outcome.refusal?.code).toBe("path-escapes-output");
  });

  it("compares whole segments, so a sibling prefix is not inside", () => {
    expect(isInside("/runs/run-1", "/runs/run-1/out/result.json")).toBe(true);
    expect(isInside("/runs/run-1", "/runs/run-1")).toBe(true);
    expect(isInside("/runs/run-1", "/runs/run-10/out/result.json")).toBe(false);
    expect(isInside("/runs/run-1", "/runs/run-1.bak/x")).toBe(false);
  });
});

describe("RP-R08 an oversized file is refused before it is read", () => {
  it("refuses by size without reading the body", async () => {
    const fs = fakeFs({
      [ROOT]: { kind: "dir" },
      [FILE]: { kind: "file", body: "x", size: MAX_RESULT_BYTES + 1 },
    });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("too-large");
    expect(fs.reads).toEqual([]);
  });

  it("accepts a file exactly at the ceiling", async () => {
    const body = JSON.stringify(validResult());
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body, size: MAX_RESULT_BYTES } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.status).toBe("ready");
  });

  it("honours a smaller ceiling when one is given", async () => {
    const body = JSON.stringify(validResult());
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body } });
    const outcome = await readResult({ fs, maxBytes: 10 }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("too-large");
    expect(outcome.refusal?.detail).toContain("10 字节上限");
  });

  it("refuses an empty file instead of reading it as an empty declaration", async () => {
    const fs = fakeFs({ [ROOT]: { kind: "dir" }, [FILE]: { kind: "file", body: "" } });
    const outcome = await readResult({ fs }, { outputRoot: ROOT });
    expect(outcome.refusal?.code).toBe("unreadable");
    expect(outcome.declaration).toBeNull();
  });
});

describe("RP-R08 an old result stays readable", () => {
  const old = {
    completed: true,
    summary: "旧格式的结单",
    verificationClaim: { commands: ["pnpm test"], outcome: "passed" },
    changedPathsClaim: ["apps/runner/src/reporting/summarize.ts"],
    openIssues: ["还有一个 TODO"],
  };

  it("reads the five fields it does have", async () => {
    const outcome = await readResult({ fs: fsWith(old) }, { outputRoot: ROOT });
    expect(outcome.declaration?.summary).toBe("旧格式的结单");
    expect(outcome.declaration?.openIssues).toEqual(["还有一个 TODO"]);
  });

  it("says the summary block is awaiting rather than inventing one", async () => {
    const outcome = await readResult({ fs: fsWith(old) }, { outputRoot: ROOT });
    expect(outcome.status).toBe("awaiting");
    expect(outcome.awaitingSummary).toBe(true);
    expect(outcome.declaration?.implementationSummary).toBeUndefined();
    expect(outcome.awaiting.join(" ")).toContain("implementationSummary");
  });

  it("keeps the old record readable instead of dropping it", async () => {
    const outcome = await readResult({ fs: fsWith(old) }, { outputRoot: ROOT });
    // The point of `awaiting`: history survives, the gap is named.
    expect(outcome.declaration).not.toBeNull();
    expect(closingBlocker(outcome)).toContain("implementationSummary");
  });

  it("rejects a summary block with no libraries, because the gap is not 'none'", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult({ implementationSummary: { libraries: [], steps: [] } })) },
      { outputRoot: ROOT },
    );
    expect(outcome.status).toBe("rejected");
    expect(outcome.errors["implementationSummary.libraries"]).toContain(STANDARD_LIBRARY_MARKER);
  });

  it("accepts an explicit 标准库 entry as a statement", async () => {
    const outcome = await readResult(
      {
        fs: fsWith(
          validResult({
            implementationSummary: {
              libraries: [{ name: "标准库", versionOrRef: "", usage: "只用了 node:fs 与 JSON" }],
              steps: [],
              entryPaths: [],
              deviations: [],
            },
          }),
        ),
      },
      { outputRoot: ROOT },
    );
    expect(outcome.status).toBe("ready");
    expect(outcome.declaration?.implementationSummary?.libraries[0]?.name).toBe(STANDARD_LIBRARY_MARKER);
  });

  it("reads a deviation with a library that was swapped at implementation time", async () => {
    const outcome = await readResult(
      {
        fs: fsWith(
          validResult({
            implementationSummary: {
              libraries: [{ name: "ajv", versionOrRef: "8.17.1", usage: "替代手写 schema 校验" }],
              steps: ["改用 ajv"],
              entryPaths: ["apps/runner/src/reporting/result.ts"],
              deviations: ["方案里写的是手写校验；实现改为 ajv，因为 schema 有 6 个分支"],
            },
          }),
        ),
      },
      { outputRoot: ROOT },
    );
    expect(outcome.status).toBe("ready");
    expect(outcome.declaration?.implementationSummary?.deviations[0]).toContain("ajv");
  });
});

describe("RP-R08 a claim never overwrites Git", () => {
  it("returns three separate buckets", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult()) },
      {
        outputRoot: ROOT,
        observedPaths: [
          "apps/runner/src/reporting/result.ts",
          "apps/runner/src/reporting/extra.ts",
        ],
      },
    );
    expect(outcome.reconciliation).toEqual({
      confirmed: ["apps/runner/src/reporting/result.ts"],
      claimedOnly: [],
      observedOnly: ["apps/runner/src/reporting/extra.ts"],
    });
  });

  it("keeps a claimed path Git never saw visible as claimedOnly", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult()) },
      { outputRoot: ROOT, observedPaths: [] },
    );
    expect(outcome.reconciliation?.claimedOnly).toEqual(["apps/runner/src/reporting/result.ts"]);
    expect(outcome.reconciliation?.confirmed).toEqual([]);
  });

  it("does not fold observed paths into the declaration's claim", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult()) },
      { outputRoot: ROOT, observedPaths: ["apps/runner/src/ghost.ts"] },
    );
    expect(outcome.declaration?.changedPathsClaim).toEqual(["apps/runner/src/reporting/result.ts"]);
    expect(outcome.reconciliation?.observedOnly).toEqual(["apps/runner/src/ghost.ts"]);
  });

  it("still reconciles when the declaration is only partly readable", async () => {
    const partial = {
      ...validResult(),
      completed: "yes",
    };
    const outcome = await readResult(
      { fs: fsWith(partial) },
      { outputRoot: ROOT, observedPaths: ["apps/runner/src/reporting/result.ts"] },
    );
    expect(outcome.status).toBe("rejected");
    expect(outcome.reconciliation?.confirmed).toEqual(["apps/runner/src/reporting/result.ts"]);
  });

  it("has no reconciliation when no observation was supplied", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(outcome.reconciliation).toBeNull();
  });
});

describe("RP-R08 path claims are normalised, not trusted", () => {
  it("accepts a plain repository path", () => {
    expect(normaliseClaimedPath("apps/api/src/x.ts")).toBe("apps/api/src/x.ts");
  });

  it("collapses ./ and a trailing slash to the same promise", () => {
    expect(normaliseClaimedPath("./apps/api/src/x.ts")).toBe("apps/api/src/x.ts");
    expect(normaliseClaimedPath("apps/api/src/")).toBe("apps/api/src");
  });

  it("refuses a doubled slash, because Git never writes one", () => {
    // Git paths have one separator between segments. Accepting `apps//x` here
    // would create a second spelling of a path that reconciliation then has to
    // decide is "the same file" — so it is refused instead.
    expect(normaliseClaimedPath("apps//api/src/x.ts")).toBeNull();
  });

  it("refuses an absolute path", () => {
    expect(normaliseClaimedPath("/etc/passwd")).toBeNull();
    expect(normaliseClaimedPath("~/x")).toBeNull();
    expect(normaliseClaimedPath("C:\\Windows\\x")).toBeNull();
  });

  it("refuses a traversal segment", () => {
    expect(normaliseClaimedPath("../x")).toBeNull();
    expect(normaliseClaimedPath("apps/../x")).toBeNull();
  });

  it("refuses a shell fragment pretending to be a path", () => {
    expect(normaliseClaimedPath("apps/$(rm -rf /)")).toBeNull();
    expect(normaliseClaimedPath("apps/*.ts")).toBeNull();
    expect(normaliseClaimedPath("apps/`id`")).toBeNull();
  });

  it("rejects the whole claim rather than quietly dropping a bad path", () => {
    // Dropping it would leave a report that looks complete while one file the
    // agent touched is missing from it — and reconciliation would then call
    // that file "observed but unclaimed", blaming Git for our silent repair.
    const { result, errors } = validateResultDeclaration(
      validResult({ changedPathsClaim: ["src/a.ts", "/etc/passwd", "src/b.ts"] }),
    );
    expect(result).toBeNull();
    expect(errors["changedPathsClaim[1]"]).toContain("仓库内");
  });

  it("reports a duplicate claim once", () => {
    const { result } = validateResultDeclaration(validResult({ changedPathsClaim: ["src/a.ts", "src/a.ts"] }));
    expect(result?.changedPathsClaim).toEqual(["src/a.ts"]);
  });
});

describe("RP-R08 reconciliation", () => {
  it("sorts every bucket so two runs print the same report", () => {
    const out = reconcileClaimedPaths(["b.ts", "a.ts"], ["c.ts", "a.ts"]);
    expect(out).toEqual({ confirmed: ["a.ts"], claimedOnly: ["b.ts"], observedOnly: ["c.ts"] });
  });

  it("de-duplicates inputs", () => {
    const out = reconcileClaimedPaths(["a.ts", "a.ts"], ["a.ts", "a.ts"]);
    expect(out.confirmed).toEqual(["a.ts"]);
  });

  it("says nothing was claimed and nothing changed when both are empty", () => {
    expect(reconcileClaimedPaths([], [])).toEqual({ confirmed: [], claimedOnly: [], observedOnly: [] });
  });
});

describe("RP-R08 the closing decision", () => {
  it("refuses to close when the agent says it did not finish", async () => {
    const outcome = await readResult(
      { fs: fsWith(validResult({ completed: false })) },
      { outputRoot: ROOT },
    );
    expect(closingBlocker(outcome)).toContain("没有完成");
  });

  it("refuses to close on a failed verification", async () => {
    const outcome = await readResult(
      {
        fs: fsWith(
          validResult({ verificationClaim: { commands: ["pnpm test"], outcome: "failed" } }),
        ),
      },
      { outputRoot: ROOT },
    );
    expect(closingBlocker(outcome)).toContain("验证失败");
  });

  it("refuses to close when verification was not run", async () => {
    const outcome = await readResult(
      {
        fs: fsWith(
          validResult({ verificationClaim: { commands: [], outcome: "not-run" } }),
        ),
      },
      { outputRoot: ROOT },
    );
    expect(closingBlocker(outcome)).toContain("没有运行验证命令");
  });

  it("accepts a run that verified with a command and passed", async () => {
    const outcome = await readResult({ fs: fsWith(validResult()) }, { outputRoot: ROOT });
    expect(closingBlocker(outcome)).toBeNull();
  });
});

describe("RP-R08 the contract itself", () => {
  it("throws from the asserting form and names the fields", () => {
    expect(() => assertResultDeclaration({ completed: true })).toThrow(/结果声明不合法/);
  });

  it("returns the declaration from the asserting form", () => {
    const declaration = assertResultDeclaration(validResult());
    expect(declaration.completed).toBe(true);
    expect(declaration.verificationClaim.outcome).toBe("passed");
  });

  it("never accepts a result with credentials-shaped keys as a path claim", () => {
    const { result, errors } = validateResultDeclaration(
      validResult({ changedPathsClaim: ["token=abc"] }),
    );
    expect(result).toBeNull();
    expect(errors["changedPathsClaim[0]"]).toContain("仓库内");
  });

  it("rejects an oversized list rather than silently clipping it", () => {
    const many = Array.from({ length: RESULT_LIMITS.changedPaths + 1 }, (_, index) => `src/${index}.ts`);
    const { errors } = validateResultDeclaration(validResult({ changedPathsClaim: many }));
    expect(errors.changedPathsClaim).toContain("最多");
  });

  it("rejects a summary that is only whitespace", () => {
    const { errors } = validateResultDeclaration(validResult({ summary: "   " }));
    expect(errors.summary).toContain("不能为空");
  });

  it("rejects a bare string in the libraries list", () => {
    const { errors } = validateResultDeclaration(
      validResult({ implementationSummary: { libraries: ["zod"], steps: [], entryPaths: [], deviations: [] } }),
    );
    expect(errors["implementationSummary.libraries[0]"]).toContain("usage");
  });
});

describe("RP-R08 regressions found in review", () => {
  it("explains a non-string summary instead of failing with an empty reason", () => {
    // 过去这类输入既不进 `errors` 也不进 `missing`，调用方拿到的是
    // `{ result: null, errors: {}, missing: [] }`：一次不知道为什么的失败。
    const { result, errors, missing } = validateResultDeclaration(validResult({ summary: 123 }));
    expect(result).toBeNull();
    expect(errors["summary"]).toContain("字符串");
    expect(missing).not.toContain("summary");
    expect(Object.keys(errors).length).toBeGreaterThan(0);
  });

  it("refuses an assertion whose required arrays are simply absent", () => {
    // 缺 `changedPathsClaim` / `openIssues` 时 result 会被自动填上 `[]`，
    // 严格断言过去只看 `result === null`，于是一份不完整的声明照样通过。
    for (const key of ["changedPathsClaim", "openIssues", "verificationClaim"] as const) {
      const without = validResult();
      delete without[key];
      expect(() => assertResultDeclaration(without), key).toThrow(/缺少必填字段|结果声明不合法/);
    }
  });
});
