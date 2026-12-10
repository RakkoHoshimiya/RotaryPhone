import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  JOB_ID_PATTERN,
  LABEL_FENCE,
  LABEL_JOB,
  LABEL_RUN_ID,
  OciError,
  assertFence,
  assertJobId,
  assertJobSpec,
  assertMountAllowed,
  assertProfile,
  buildCreateArgs,
  containerName,
  createOciSupervisor,
  loadProfile,
  type CommandResult,
  type CommandSpec,
  type JobProfile,
  type JobSpec,
} from "@rotaryphone/runner/supervisor/oci";

/**
 * The OCI boundary is only worth having if it cannot be widened from outside,
 * so most of these tests are refusals: flags a caller must not be able to set,
 * mounts that must never appear, a second container that must not be created.
 *
 * No test talks to Docker. A fake runtime records the argv it was handed and
 * replays a scripted container table, because the interesting failures (two
 * concurrent dispatches, a stop that leaves the container running, an inspect
 * that disagrees with the ps listing) are impossible to arrange against a real
 * daemon and trivially expressible here.
 */

const DIGEST = `sha256:${"a".repeat(64)}`;

const profile: JobProfile = assertProfile({
  version: 1,
  image: { ref: "rotaryphone/harness-host", digest: DIGEST },
  user: "1001:1001",
  network: "none",
  readOnlyRoot: true,
  init: true,
  noNewPrivileges: true,
  capDrop: ["ALL"],
  stopGraceSeconds: 2,
  labels: { managedBy: "rotaryphone-runner", profile: "harness-job-v1" },
  resources: { memoryMb: 1024, cpus: 1, pidsLimit: 128 },
  tmpfs: [{ path: "/tmp", sizeMb: 64, noexec: true }],
  allowedMountRoots: ["/var/lib/rotaryphone/runs", "/var/lib/rotaryphone/mirrors"],
  forbiddenHostPaths: [
    "/var/run/docker.sock",
    "/home",
    "/var/lib/rotaryphone/credentials",
  ],
});

function spec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    image: `rotaryphone/harness-host@${DIGEST}`,
    argv: ["codex", "app-server"],
    runId: "run-1",
    fence: 1,
    mounts: [],
    env: { CODEX_HOME: "/var/lib/rotaryphone/runs/run-1/codex-home" },
    ...overrides,
  };
}

interface FakeContainer {
  Id: string;
  Name: string;
  Created: string;
  State: { Status: string; Running: boolean; ExitCode: number };
  Config: { Labels: Record<string, string> };
}

/**
 * A scripted Docker. `containers` is keyed by container name and is the single
 * source of truth for `inspect`; `ps` filters it by the labels the supervisor
 * passes. Every argv is recorded so tests can assert on what was *not* passed.
 */
class FakeRuntime {
  readonly calls: string[][] = [];
  readonly containers = new Map<string, FakeContainer>();
  /** Set to make `stop` leave the container running (a real possibility). */
  stopLeavesRunning = false;
  /** Fail `create` with this stderr, to simulate losing a race. */
  createFails: string | null = null;
  #nextId = 1;

  runner = async (command: CommandSpec): Promise<CommandResult> => {
    this.calls.push([...command.args]);
    const [verb, ...rest] = command.args;

    if (verb === "ps") {
      const labels = new Map<string, string>();
      for (let index = 0; index < rest.length; index += 1) {
        const arg = rest[index];
        if (arg === "--filter" && rest[index + 1]?.startsWith("label=")) {
          const [key, value] = rest[index + 1]!.slice("label=".length).split("=");
          labels.set(key!, value!);
          index += 1;
        }
      }
      const ids: string[] = [];
      for (const container of this.containers.values()) {
        let matched = true;
        for (const [key, value] of labels) {
          if (container.Config.Labels[key] !== value) matched = false;
        }
        if (matched) ids.push(container.Id);
      }
      return { stdout: ids.map((id) => `${id}\n`).join(""), stderr: "", exitCode: 0 };
    }

    if (verb === "inspect") {
      const target = rest[0] ?? "";
      const byName = this.containers.get(target);
      if (byName !== undefined) {
        return { stdout: JSON.stringify([byName]), stderr: "", exitCode: 0 };
      }
      for (const container of this.containers.values()) {
        if (container.Id === target) {
          return { stdout: JSON.stringify([container]), stderr: "", exitCode: 0 };
        }
      }
      return {
        stdout: "",
        stderr: `Error: No such object: ${target}`,
        exitCode: 1,
      };
    }

    if (verb === "create") {
      if (this.createFails !== null) {
        return { stdout: "", stderr: this.createFails, exitCode: 125 };
      }
      const nameIndex = rest.indexOf("--name");
      const name = rest[nameIndex + 1]!;
      const labels: Record<string, string> = {};
      for (let index = 0; index < rest.length; index += 1) {
        if (rest[index] === "--label") {
          const [key, ...value] = rest[index + 1]!.split("=");
          labels[key!] = value.join("=");
          index += 1;
        }
      }
      const id = `cid-${this.#nextId++}`;
      this.containers.set(name, {
        Id: id,
        Name: name,
        Created: "2026-11-30T09:00:00.000Z",
        State: { Status: "created", Running: false, ExitCode: 0 },
        Config: { Labels: labels },
      });
      return { stdout: `${id}\n`, stderr: "", exitCode: 0 };
    }

    if (verb === "start") {
      const name = rest[0]!;
      const container = this.containers.get(name);
      if (container === undefined) return { stdout: "", stderr: "No such container", exitCode: 1 };
      container.State = { Status: "running", Running: true, ExitCode: 0 };
      return { stdout: `${name}\n`, stderr: "", exitCode: 0 };
    }

    if (verb === "stop") {
      const name = rest[rest.length - 1]!;
      const container = this.containers.get(name);
      if (container === undefined) return { stdout: "", stderr: "No such container", exitCode: 1 };
      if (!this.stopLeavesRunning) {
        container.State = { Status: "exited", Running: false, ExitCode: 137 };
      }
      return { stdout: `${name}\n`, stderr: "", exitCode: 0 };
    }

    return { stdout: "", stderr: `unknown verb ${verb}`, exitCode: 1 };
  };

  supervisor(): ReturnType<typeof createOciSupervisor> {
    return createOciSupervisor({ profile, runner: this.runner, dockerBinary: "docker" });
  }

  /** Every argv that mentions the given flag, for negative assertions. */
  withFlag(flag: string): string[][] {
    return this.calls.filter((call) => call.includes(flag));
  }

  allText(): string {
    return this.calls.map((call) => call.join(" ")).join("\n");
  }
}

async function expectOciError(promise: Promise<unknown>, reason: string): Promise<OciError> {
  await expect(promise).rejects.toBeInstanceOf(OciError);
  try {
    await promise;
  } catch (error) {
    const failure = error as OciError;
    expect(failure.reason).toBe(reason);
    return failure;
  }
  throw new Error("unreachable");
}

describe("RP-G03 profile rules", () => {
  it("accepts the shipped job profile and keeps its digest pinned", async () => {
    const path = fileURLToPath(new URL("../../infra/runner/job-profile.json", import.meta.url));
    const loaded = await loadProfile(path);
    expect(loaded.network).toBe("none");
    expect(loaded.readOnlyRoot).toBe(true);
    expect(loaded.noNewPrivileges).toBe(true);
    expect(loaded.user).toBe("1001:1001");
    expect(loaded.capDrop).toContain("ALL");
    expect(loaded.stopGraceSeconds).toBeLessThanOrEqual(5);
    expect(loaded.image.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(Object.keys(raw).length).toBeGreaterThan(8);
  });

  it("refuses a profile that would quietly reopen the boundary", () => {
    const base = {
      image: { ref: "x", digest: DIGEST },
      user: "1001:1001",
      network: "none",
      readOnlyRoot: true,
      noNewPrivileges: true,
      capDrop: ["ALL"],
      stopGraceSeconds: 2,
      labels: { managedBy: "runner" },
      resources: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
      tmpfs: [{ path: "/tmp", sizeMb: 32, noexec: true }],
      allowedMountRoots: ["/var/lib/rotaryphone/runs"],
      forbiddenHostPaths: ["/var/run/docker.sock"],
    };
    expect(() => assertProfile(base)).not.toThrow();
    expect(() => assertProfile({ ...base, network: "bridge" })).toThrow(/network must be/);
    expect(() => assertProfile({ ...base, network: "host" })).toThrow(/network must be/);
    expect(() => assertProfile({ ...base, readOnlyRoot: false })).toThrow(/readOnlyRoot/);
    expect(() => assertProfile({ ...base, noNewPrivileges: false })).toThrow(/noNewPrivileges/);
    expect(() => assertProfile({ ...base, user: "root" })).toThrow(/user must be/);
    expect(() => assertProfile({ ...base, capDrop: [] })).toThrow(/capDrop/);
    expect(() => assertProfile({ ...base, allowedMountRoots: ["/"] })).toThrow(/allows everything/);
    expect(() => assertProfile({ ...base, stopGraceSeconds: 10 })).toThrow(/too long|keeps the job writing/);
    expect(() =>
      assertProfile({ ...base, image: { ref: "x", digest: "latest" } }),
    ).toThrow(/sha256:<64 hex>/);
    expect(() =>
      assertProfile({ ...base, labels: { ...base.labels, "rotaryphone.run": "spoof" } }),
    ).toThrow(/must not redefine/);
  });

  it("validates job identity and the fence that separates attempts", () => {
    expect(assertJobId("run-1.alpha_2")).toBe("run-1.alpha_2");
    expect(() => assertJobId("..")).toThrow(/jobId must be/);
    expect(() => assertJobId("a/b")).toThrow(/jobId must be/);
    expect(() => assertJobId("")).toThrow(/jobId must be/);
    expect(JOB_ID_PATTERN.test("x".repeat(65))).toBe(false);
    expect(assertFence(3)).toBe(3);
    expect(() => assertFence(0)).toThrow(/fence must be/);
    expect(() => assertFence(1.5)).toThrow(/fence must be/);
    expect(containerName("run-1")).toBe("rotaryphone-job-run-1");
  });
});

describe("RP-G03 mount boundary", () => {
  it("allows a mount inside the run root and refuses one outside every root", () => {
    const ok = assertMountAllowed(profile, {
      source: "/var/lib/rotaryphone/runs/run-1/work",
      target: "/work",
    });
    expect(ok.source).toBe("/var/lib/rotaryphone/runs/run-1/work");

    const error = (() => {
      try {
        assertMountAllowed(profile, { source: "/etc/passwd", target: "/work" });
      } catch (caught) {
        return caught as OciError;
      }
      throw new Error("expected a refusal");
    })();
    // /etc is not in this profile's deny-list, so it is caught by the allow-list
    // instead. Either reason is a refusal; which one depends on which list the
    // operator wrote the path into, and both lists must be able to refuse.
    expect(["mount-forbidden", "mount-outside-roots"]).toContain(error.reason);
  });

  it("refuses the Docker socket even though it is not under an allowed root", () => {
    const error = (() => {
      try {
        assertMountAllowed(profile, { source: "/var/run/docker.sock", target: "/s.sock" });
      } catch (caught) {
        return caught as OciError;
      }
      throw new Error("expected a refusal");
    })();
    expect(error.reason).toBe("mount-forbidden");
    expect(error.message).toMatch(/Docker socket/);
  });

  it("refuses a sibling job directory, host credentials and traversal out of the root", () => {
    for (const source of [
      "/var/lib/rotaryphone/credentials/git",
      "/var/lib/rotaryphone/runs/../credentials/git",
      "/home/operator/.ssh",
      "/var/lib/rotaryphone/runs",
    ]) {
      expect(() => assertMountAllowed(profile, { source, target: "/work" })).toThrow(OciError);
    }
  });

  it("scopes the run root to the job's own directory when the run is known", () => {
    const own = { source: "/var/lib/rotaryphone/runs/run-1/work", target: "/work" };
    expect(() => assertMountAllowed(profile, own, "run-1")).not.toThrow();
    // The same path is a sibling for a different run.
    expect(() => assertMountAllowed(profile, own, "run-2")).toThrow(/outside the allowed roots/);
    // The shared parent itself is never mountable, with or without a run id.
    expect(() =>
      assertMountAllowed(profile, { source: "/var/lib/rotaryphone/runs", target: "/all" }, "run-1"),
    ).toThrow(OciError);
  });

  it("refuses a container target that climbs out with ..", () => {
    expect(() =>
      assertMountAllowed(profile, {
        source: "/var/lib/rotaryphone/runs/run-1/work",
        target: "/work/../../host",
      }),
    ).toThrow(/must not contain \.\./);
  });

  it("builds only bind mounts, and marks them read-only unless asked otherwise", () => {
    const args = buildCreateArgs(
      profile,
      spec({
        mounts: [
          { source: "/var/lib/rotaryphone/runs/run-1/work", target: "/work" },
          { source: "/var/lib/rotaryphone/runs/run-1/out", target: "/out", mode: "rw" },
        ],
      }),
      "run-1",
    );
    const mounts = args.filter((arg, index) => args[index - 1] === "--mount");
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).toContain("readonly=true");
    expect(mounts[1]).toContain("readonly=false");
    expect(args.join(" ")).not.toMatch(/docker\.sock/);
  });
});

describe("RP-G03 container flags are the runner's, not the caller's", () => {
  it("pins network, user, capabilities, root filesystem and stop grace", () => {
    const args = buildCreateArgs(profile, spec(), "run-1");
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args[args.indexOf("--user") + 1]).toBe("1001:1001");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("--read-only");
    expect(args).toContain("--init");
    expect(args[args.indexOf("--stop-timeout") + 1]).toBe("2");
    // Swap is pinned to the memory limit: leaving it open turns an OOM kill
    // into a slow thrash.
    expect(args[args.indexOf("--memory-swap") + 1]).toBe(args[args.indexOf("--memory") + 1]);
    expect(args).toContain("--security-opt");
    expect(args).toContain("no-new-privileges");
  });

  it("stamps runId and fence as labels so a container can be identified later", () => {
    const args = buildCreateArgs(profile, spec({ runId: "run-7", fence: 4 }), "job-a");
    const labels = args
      .filter((arg, index) => args[index - 1] === "--label")
      .map((entry) => entry.split("=")[0]);
    expect(labels).toContain(LABEL_RUN_ID);
    expect(labels).toContain(LABEL_FENCE);
    expect(labels).toContain(LABEL_JOB);
    expect(args).toContain(`${LABEL_RUN_ID}=run-7`);
    expect(args).toContain(`${LABEL_FENCE}=4`);
  });

  it("refuses an image whose digest is not the profile's", () => {
    expect(() =>
      assertJobSpec(profile, spec({ image: `rotaryphone/harness-host@sha256:${"b".repeat(64)}` })),
    ).toThrow(/digest does not match/);
    expect(() => assertJobSpec(profile, spec({ image: "rotaryphone/harness-host:latest" }))).toThrow(
      /digest-pinned/,
    );
  });

  it("refuses a shell string, a secret in the environment, and absurd argv", () => {
    expect(() => assertJobSpec(profile, spec({ argv: [] }))).toThrow(/non-empty array/);
    expect(() =>
      assertJobSpec(profile, spec({ env: { GIT_TOKEN: "ghp_abcdefghijklmnop" } })),
    ).toThrow(/looks like a secret/);
    expect(() => assertJobSpec(profile, spec({ env: { "not a name": "x" } }))).toThrow(
      /plain variable name/,
    );
    expect(() =>
      assertJobSpec(profile, spec({ argv: Array.from({ length: 200 }, () => "x") })),
    ).toThrow(/at most 128/);
  });
});

describe("RP-G03 one job per identity", () => {
  const runtime = new FakeRuntime();

  afterEach(() => {
    runtime.calls.length = 0;
    runtime.containers.clear();
    runtime.stopLeavesRunning = false;
    runtime.createFails = null;
  });

  it("creates and starts exactly one container for a repeated dispatch", async () => {
    const supervisor = runtime.supervisor();
    const first = await supervisor.createOrInspect(spec(), "job-a");
    const second = await supervisor.createOrInspect(spec(), "job-a");

    expect(first.adopted).toBe(false);
    expect(second.adopted).toBe(true);
    expect(second.containerId).toBe(first.containerId);
    expect(second.identity).toEqual({ jobId: "job-a", runId: "run-1", fence: 1 });
    expect(runtime.withFlag("create")).toHaveLength(1);
    expect(runtime.withFlag("start")).toHaveLength(1);
    expect(second.status).toBe("running");
  });

  it("converges when two calls race for the same identity", async () => {
    const supervisor = runtime.supervisor();
    const [left, right] = await Promise.all([
      supervisor.createOrInspect(spec(), "job-race"),
      supervisor.createOrInspect(spec(), "job-race"),
    ]);
    expect(left.containerId).toBe(right.containerId);
    expect(runtime.withFlag("create")).toHaveLength(1);
  });

  it("refuses to reuse a job id for a different fence", async () => {
    const supervisor = runtime.supervisor();
    await supervisor.createOrInspect(spec(), "job-f");
    const error = await expectOciError(
      supervisor.createOrInspect(spec({ fence: 2 }), "job-f"),
      "duplicate-identity",
    );
    expect((error.details as { existingFence: number }).existingFence).toBe(1);
    expect(runtime.withFlag("create")).toHaveLength(1);
  });

  it("adopts the container when create lost a race in another process", async () => {
    const supervisor = runtime.supervisor();
    await supervisor.createOrInspect(spec(), "job-lost");
    runtime.calls.length = 0;

    // A second supervisor has no in-process lock; it must find the existing
    // container by identity rather than create a duplicate.
    const other = runtime.supervisor();
    const adopted = await other.createOrInspect(spec(), "job-lost");
    expect(adopted.adopted).toBe(true);
    expect(runtime.withFlag("create")).toHaveLength(0);
  });
});

describe("RP-G03 inspect and stop", () => {
  const runtime = new FakeRuntime();

  afterEach(() => {
    runtime.calls.length = 0;
    runtime.containers.clear();
    runtime.stopLeavesRunning = false;
    runtime.createFails = null;
  });

  it("reports nothing for a job that was never started", async () => {
    const supervisor = runtime.supervisor();
    expect(await supervisor.inspect("job-none")).toBeNull();
  });

  it("stops with the short grace period and reports the exit code", async () => {
    const supervisor = runtime.supervisor();
    await supervisor.createOrInspect(spec(), "job-stop");
    const stopped = await supervisor.stop("job-stop");

    expect(stopped.status).toBe("exited");
    expect(stopped.exitCode).toBe(137);
    const stopCall = runtime.withFlag("stop")[0]!;
    expect(stopCall[stopCall.indexOf("--time") + 1]).toBe("2");
  });

  it("refuses to claim success when the container is still running", async () => {
    const supervisor = runtime.supervisor();
    const created = await supervisor.createOrInspect(spec(), "job-stuck");
    runtime.stopLeavesRunning = true;

    const error = await expectOciError(supervisor.stop("job-stuck"), "still-running");
    expect((error.details as { containerId: string }).containerId).toBe(created.containerId);
  });

  it("does not run stop for a container that already exited", async () => {
    const supervisor = runtime.supervisor();
    await supervisor.createOrInspect(spec(), "job-done");
    const name = containerName("job-done");
    const container = runtime.containers.get(name)!;
    container.State = { Status: "exited", Running: false, ExitCode: 0 };
    runtime.calls.length = 0;

    const stopped = await supervisor.stop("job-done");
    expect(stopped.status).toBe("exited");
    expect(runtime.withFlag("stop")).toHaveLength(0);
  });

  it("refuses to stop a job that has no container", async () => {
    const supervisor = runtime.supervisor();
    await expectOciError(supervisor.stop("job-ghost"), "command-failed");
  });
});

describe("RP-G03 挂载边界的真实文件系统回归", () => {
  // 这些用例必须在真实目录上跑：符号链接与逗号注入是磁盘/命令行层面的事实，
  // 常量路径推演不出来。
  const withTemp = async (fn: (root: string) => Promise<void>): Promise<void> => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "rp-g03-"));
    try {
      await fn(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it("refuses a symlink inside an allowed root that points at /etc", async () => {
    const { mkdir, symlink } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await withTemp(async (root) => {
      const runs = join(root, "runs");
      await mkdir(join(runs, "run-1"), { recursive: true });
      // 容器内代码可以往自己的工作区里放这个链接。
      await symlink("/etc", join(runs, "run-1", "evil"));

      const scoped = { ...profile, allowedMountRoots: [runs], forbiddenHostPaths: [] };
      expect(() =>
        assertMountAllowed(scoped, { source: join(runs, "run-1", "evil"), target: "/work" }, "run-1"),
      ).toThrow(/outside the allowed roots/);
    });
  });

  it("refuses a symlink that reaches the Docker socket", async () => {
    const { mkdir, symlink, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await withTemp(async (root) => {
      const runs = join(root, "runs");
      await mkdir(join(runs, "run-1"), { recursive: true });
      const sock = join(root, "docker.sock");
      await writeFile(sock, "", "utf8");
      await symlink(sock, join(runs, "run-1", "sock"));

      const scoped = {
        ...profile,
        allowedMountRoots: [runs],
        forbiddenHostPaths: [sock],
      };
      expect(() =>
        assertMountAllowed(scoped, { source: join(runs, "run-1", "sock"), target: "/sock" }, "run-1"),
      ).toThrow(/Docker socket|mount-forbidden/);
    });
  });

  it("still allows a real path whose last components do not exist yet", async () => {
    const { mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await withTemp(async (root) => {
      const runs = join(root, "runs");
      // 运行目录已建，但 work/ 还没建——这是 prepare 与 buildCreateArgs 之间的真实时序。
      await mkdir(join(runs, "run-1"), { recursive: true });
      const scoped = { ...profile, allowedMountRoots: [runs], forbiddenHostPaths: [] };
      expect(() =>
        assertMountAllowed(scoped, { source: join(runs, "run-1", "work"), target: "/work" }, "run-1"),
      ).not.toThrow();
    });
  });

  it("refuses a mount target that would inject another --mount option", () => {
    for (const target of ["/task,readonly=false", "/task,bind-propagation=rshared", "/task\n--privileged"]) {
      expect(() =>
        assertMountAllowed(profile, { source: "/var/lib/rotaryphone/runs/run-1/work", target }),
      ).toThrow(/commas or control characters/);
    }
  });

  it("refuses a source with an injected separator", () => {
    expect(() =>
      assertMountAllowed(profile, {
        source: "/var/lib/rotaryphone/runs/run-1/work,target=/etc",
        target: "/work",
      }),
    ).toThrow(/commas or control characters/);
  });
});
