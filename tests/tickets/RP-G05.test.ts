import { describe, expect, it } from "vitest";

import {
  DEFAULT_GRACE_MS,
  DEFAULT_POLL_MS,
  DEFAULT_SWEEP_MS,
  EXIT_REFUSALS,
  HEARTBEAT_TTL_MS,
  JOB_ID_PATTERN,
  MAX_DEADLINE_AHEAD_MS,
  MAX_STOP_MS,
  WATCH_STATES,
  WATCHDOG_FAILURES,
  WATCHDOG_VERSION,
  WatchdogError,
  forget,
  heartbeatPath,
  listWatches,
  parseWatchRecord,
  readHeartbeat,
  readWatch,
  register,
  renew,
  startWatchdog,
  stopAndVerify,
  sweep,
  watchPath,
  watchdogAlive,
  writeHeartbeat,
  type ContainerFacts,
  type PidOwner,
  type SpawnSpec,
  type WatchDeps,
  type WatchFs,
  type WatchHost,
  type WatchRecord,
} from "@rotaryphone/runner/supervisor/watchdog";

/* ------------------------------------------------------------------ */
/* an in-memory watch directory                                        */
/* ------------------------------------------------------------------ */

interface FileState {
  body: string;
}

function memoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, FileState>();
  for (const [path, body] of Object.entries(initial)) files.set(path, { body });
  const writes: string[] = [];
  const fs: WatchFs & { files: Map<string, FileState>; writes: string[] } = {
    files,
    writes,
    async readFile(path) {
      const found = files.get(path);
      if (found === undefined) throw new Error(`ENOENT ${path}`);
      return found.body;
    },
    async writeFileAtomic(path, body) {
      writes.push(path);
      files.set(path, { body });
    },
    async rename(from, to) {
      const found = files.get(from);
      if (found === undefined) throw new Error(`ENOENT ${from}`);
      files.delete(from);
      files.set(to, found);
    },
    async remove(path) {
      files.delete(path);
    },
    async list(dir) {
      const prefix = `${dir}/`;
      return [...files.keys()]
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length));
    },
    async mkdir() {
      /* nothing to do in memory */
    },
    async mtimeMs(path) {
      return files.has(path) ? 0 : null;
    },
  };
  return fs;
}

const DIR = "/watch";
const NOW = new Date("2026-11-30T12:00:00.000Z");
const LATER = new Date("2026-11-30T12:05:00.000Z");

function at(seconds: number): Date {
  return new Date(NOW.getTime() + seconds * 1000);
}

interface HostState {
  facts: ContainerFacts | null;
  stopped: number;
  killed: number;
  signalled: number;
  /** What inspect returns after a stop request, per call count. */
  afterStop?: ContainerFacts | null;
  afterKill?: ContainerFacts | null;
  pid?: PidOwner | null;
}

function memoryHost(state: Partial<HostState> = {}) {
  const host: HostState & { calls: string[] } = {
    facts: {
      containerId: "container-1",
      status: "running",
      exitCode: null,
      hostPid: 4242,
    },
    stopped: 0,
    killed: 0,
    signalled: 0,
    pid: { pid: 4242, startedAt: NOW },
    calls: [],
    ...state,
  };
  const port: WatchHost & {
    state: typeof host;
    readonly stopped: number;
    readonly killed: number;
    readonly signalled: number;
  } = {
    state: host,
    get stopped() {
      return host.stopped;
    },
    get killed() {
      return host.killed;
    },
    get signalled() {
      return host.signalled;
    },
    async inspect() {
      host.calls.push("inspect");
      return host.facts;
    },
    async requestStop() {
      host.calls.push("requestStop");
      host.stopped += 1;
      if (host.afterStop !== undefined) host.facts = host.afterStop;
    },
    async kill() {
      host.calls.push("kill");
      host.killed += 1;
      if (host.afterKill !== undefined) host.facts = host.afterKill;
    },
    async pidOwner() {
      host.calls.push("pidOwner");
      return host.pid ?? null;
    },
    async signalPid() {
      host.calls.push("signalPid");
      host.signalled += 1;
    },
  };
  return port;
}

function deps(overrides: Partial<WatchDeps> = {}): WatchDeps {
  return {
    fs: memoryFs(),
    host: memoryHost(),
    dir: DIR,
    now: () => NOW,
    sleep: async () => undefined,
    graceMs: 1_000,
    pollMs: 100,
    maxStopMs: 5_000,
    ...overrides,
  };
}

async function armed(overrides: Partial<Parameters<typeof register>[1]> = {}, base: WatchDeps = deps()) {
  const record = await register(base, {
    jobId: "job-0001",
    runId: "run-0001",
    fence: 7,
    deadline: at(60),
    containerId: "container-1",
    hostPid: 4242,
    ...overrides,
  });
  return { deps: base, record };
}

/* ------------------------------------------------------------------ */

describe("RP-G05 vocabulary", () => {
  it("carries a version so an old record is refused rather than misread", () => {
    expect(WATCHDOG_VERSION).toBe(1);
  });

  it("names every way registration can fail", () => {
    expect([...WATCHDOG_FAILURES]).toEqual([
      "invalid-input",
      "not-registered",
      "stale-fence",
      "io-failed",
      "not-watching",
      "spawn-failed",
    ]);
  });

  it("names the four watch states", () => {
    expect([...WATCH_STATES]).toEqual(["armed", "expiring", "stopped", "unverified"]);
  });

  it("names every reason an exit proof can be refused", () => {
    expect([...EXIT_REFUSALS]).toEqual([
      "no-container",
      "never-started",
      "state-unknown",
      "still-running",
      "pid-reuse-suspected",
    ]);
  });

  it("uses the same job id shape as the OCI supervisor", () => {
    expect(JOB_ID_PATTERN.test("job-0001")).toBe(true);
    expect(JOB_ID_PATTERN.test("a")).toBe(true);
    expect(JOB_ID_PATTERN.test("-leading")).toBe(false);
    expect(JOB_ID_PATTERN.test("has space")).toBe(false);
    expect(JOB_ID_PATTERN.test("x".repeat(65))).toBe(false);
  });

  it("has fixed timing constants", () => {
    expect(DEFAULT_GRACE_MS).toBe(10_000);
    expect(DEFAULT_POLL_MS).toBe(250);
    expect(MAX_STOP_MS).toBe(120_000);
    expect(HEARTBEAT_TTL_MS).toBe(30_000);
    expect(DEFAULT_SWEEP_MS).toBe(1_000);
    expect(MAX_DEADLINE_AHEAD_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("paths a record by job id, not by pid", () => {
    expect(watchPath(DIR, "job-0001")).toBe(`${DIR}/job-0001.json`);
    expect(heartbeatPath(DIR)).toBe(`${DIR}/watchdog.heartbeat`);
  });
});

describe("RP-G05 registration lands before the container does", () => {
  it("writes a record for an armed watch", async () => {
    const { deps: base } = await armed();
    const record = await readWatch(base, "job-0001");
    expect(record).not.toBeNull();
    expect(record?.state).toBe("armed");
    expect(record?.fence).toBe(7);
    expect(record?.runId).toBe("run-0001");
    expect(record?.deadline).toBe(at(60).toISOString());
    expect(record?.hostPid).toBe(4242);
  });

  it("fsyncs through a temp file so a crash cannot leave half a record", async () => {
    const fs = memoryFs();
    const base = deps({ fs });
    await register(base, { jobId: "job-0001", runId: "run-0001", fence: 1, deadline: at(60) });
    expect(fs.writes).toEqual([`${DIR}/job-0001.json.tmp`]);
    expect(fs.files.has(`${DIR}/job-0001.json`)).toBe(true);
    expect(fs.files.has(`${DIR}/job-0001.json.tmp`)).toBe(false);
  });

  it("refuses the same fence twice — that is a caller that lost track", async () => {
    const { deps: base } = await armed();
    await expect(
      register(base, { jobId: "job-0001", runId: "run-0001", fence: 7, deadline: at(120) }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });

  it("accepts a newer fence as a re-dispatch", async () => {
    const { deps: base } = await armed();
    const again = await register(base, {
      jobId: "job-0001",
      runId: "run-0001",
      fence: 8,
      deadline: at(120),
    });
    expect(again.fence).toBe(8);
  });

  it("refuses an older fence as stale", async () => {
    const { deps: base } = await armed({ fence: 9 });
    await expect(
      register(base, { jobId: "job-0001", runId: "run-0001", fence: 8, deadline: at(120) }),
    ).rejects.toMatchObject({ reason: "stale-fence" });
  });

  it("rejects a malformed job id", async () => {
    const base = deps();
    await expect(
      register(base, { jobId: "../escape", runId: "run-0001", fence: 1, deadline: at(60) }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });

  it("rejects an unparseable deadline", async () => {
    const base = deps();
    await expect(
      register(base, { jobId: "job-0001", runId: "run-0001", fence: 1, deadline: "soon" }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });

  it("rejects a fence that is not a positive integer", async () => {
    const base = deps();
    for (const fence of [0, -1, 1.5]) {
      await expect(
        register(base, { jobId: "job-0001", runId: "run-0001", fence, deadline: at(60) }),
      ).rejects.toMatchObject({ reason: "invalid-input" });
    }
  });
});

describe("RP-G05 renewal only moves forward", () => {
  it("pushes the deadline out and revives an expiring watch", async () => {
    const { deps: base } = await armed();
    const renewed = await renew(base, { jobId: "job-0001", fence: 7, deadline: at(300) });
    expect(renewed.deadline).toBe(at(300).toISOString());
    expect(renewed.state).toBe("armed");
  });

  it("refuses to shorten a deadline and points at stop instead", async () => {
    const { deps: base } = await armed();
    await expect(
      renew(base, { jobId: "job-0001", fence: 7, deadline: at(10) }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });

  it("refuses a renewal from an older attempt", async () => {
    const { deps: base } = await armed({ fence: 8 });
    await expect(
      renew(base, { jobId: "job-0001", fence: 7, deadline: at(300) }),
    ).rejects.toMatchObject({ reason: "stale-fence" });
  });

  it("refuses a renewal for a job nobody registered", async () => {
    const base = deps();
    await expect(
      renew(base, { jobId: "job-0009", fence: 1, deadline: at(300) }),
    ).rejects.toMatchObject({ reason: "not-registered" });
  });

  it("refuses a renewal that reaches a day out", async () => {
    const { deps: base } = await armed();
    await expect(
      renew(base, { jobId: "job-0001", fence: 7, deadline: at(90_000) }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });

  it("refuses a renewal for a job that already stopped", async () => {
    const { deps: base, record } = await armed();
    await base.fs.writeFileAtomic(watchPath(DIR, "job-0001"), JSON.stringify({ ...record, state: "stopped" }));
    await expect(
      renew(base, { jobId: "job-0001", fence: 7, deadline: at(300) }),
    ).rejects.toMatchObject({ reason: "invalid-input" });
  });
});

describe("RP-G05 an exit proof comes from a source", () => {
  it("proves an exit it watched happen", async () => {
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 0, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001", reason: "deadline" });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.proof.exitCode).toBe(0);
    expect(verdict.proof.status).toBe("exited");
    expect(verdict.proof.source).toBe("supervisor-observed");
    expect(verdict.proof.forced).toBe(false);
  });

  it("marks the record stopped after a proof", async () => {
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 1, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    await stopAndVerify(base, { jobId: "job-0001" });
    const record = await readWatch(base, "job-0001");
    expect(record?.state).toBe("stopped");
    expect(record?.unverifiedReason).toBeNull();
  });

  it("does not manufacture a proof for a container that never ran", async () => {
    const host = memoryHost({ facts: { containerId: "container-1", status: "created", exitCode: null, hostPid: null } });
    const { deps: base } = await armed({}, deps({ host }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.reason).toBe("never-started");
    expect(host.killed).toBe(1);
  });

  it("refuses when the runtime cannot say what the container is doing", async () => {
    const host = memoryHost({ facts: { containerId: "container-1", status: "unknown", exitCode: null, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.reason).toBe("state-unknown");
  });

  it("refuses when there is no container at all", async () => {
    const host = memoryHost({ facts: null });
    const { deps: base } = await armed({}, deps({ host }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.reason).toBe("no-container");
    expect(host.stopped).toBe(0);
  });

  it("refuses to stop a job nobody registered, rather than guessing", async () => {
    const base = deps();
    await expect(stopAndVerify(base, { jobId: "job-0099" })).rejects.toMatchObject({
      reason: "not-registered",
    });
  });

  it("refuses when an exited container has no readable exit code", async () => {
    const host = memoryHost({ facts: { containerId: "container-1", status: "exited", exitCode: null, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.reason).toBe("state-unknown");
  });

  it("records a refusal so the next sweep can retry it", async () => {
    const host = memoryHost({ facts: { containerId: "container-1", status: "unknown", exitCode: null, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    await stopAndVerify(base, { jobId: "job-0001" });
    const record = await readWatch(base, "job-0001");
    expect(record?.state).toBe("unverified");
    expect(record?.unverifiedReason).toBe("state-unknown");
  });
});

describe("RP-G05 grace then force", () => {
  it("asks nicely first", async () => {
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 0, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    await stopAndVerify(base, { jobId: "job-0001" });
    expect(host.stopped).toBe(1);
    expect(host.killed).toBe(0);
  });

  it("forces when grace runs out, and says it was forced", async () => {
    const host = memoryHost({
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.proof.forced).toBe(true);
    expect(verdict.proof.exitCode).toBe(137);
    expect(host.killed).toBe(1);
  });

  it("reports still-running when even the force does not land", async () => {
    const host = memoryHost();
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.reason).toBe("still-running");
  });

  it("bounds the wait instead of blocking the sweep forever", async () => {
    let slept = 0;
    const host = memoryHost();
    const { deps: base } = await armed(
      {},
      deps({
        host,
        graceMs: 5_000,
        pollMs: 100,
        maxStopMs: 400,
        sleep: async () => {
          slept += 100;
        },
      }),
    );
    await stopAndVerify(base, { jobId: "job-0001" });
    expect(slept).toBeLessThanOrEqual(400);
  });

  it("does not invent a second exit for an already stopped job", async () => {
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 0, hostPid: 4242 } });
    const { deps: base } = await armed({}, deps({ host }));
    const first = await stopAndVerify(base, { jobId: "job-0001" });
    expect(first.ok).toBe(true);
    const second = await stopAndVerify(base, { jobId: "job-0001" });
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;
    expect(second.proof.exitCode).toBe(first.proof.exitCode);
    expect(host.stopped).toBe(1);
  });
});

describe("RP-G05 pid reuse is never a kill", () => {
  it("signals the pid when it is still the process we recorded", async () => {
    const host = memoryHost({
      pid: { pid: 4242, startedAt: NOW },
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(host.signalled).toBe(1);
    if (!verdict.ok) return;
    expect(verdict.proof.pidSuspected).toBe(false);
  });

  it("declines to signal a pid that now belongs to a later process", async () => {
    const host = memoryHost({
      // Started well after we registered: this is somebody else's process.
      pid: { pid: 4242, startedAt: new Date(NOW.getTime() + 60_000) },
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(host.signalled).toBe(0);
    if (!verdict.ok) return;
    expect(verdict.proof.pidSuspected).toBe(true);
  });

  it("still kills the container when the pid was reused — identity is the label", async () => {
    const host = memoryHost({
      pid: { pid: 4242, startedAt: new Date(NOW.getTime() + 60_000) },
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    await stopAndVerify(base, { jobId: "job-0001" });
    expect(host.killed).toBe(1);
  });

  it("treats a vanished pid as gone rather than reused", async () => {
    const host = memoryHost({
      pid: null,
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    if (!verdict.ok) return;
    expect(verdict.proof.pidSuspected).toBe(false);
  });

  it("excuses the pid for clock granularity around registration", async () => {
    const host = memoryHost({
      pid: { pid: 4242, startedAt: new Date(NOW.getTime() + 1_000) },
      afterKill: { containerId: "container-1", status: "exited", exitCode: 137, hostPid: 4242 },
    });
    const { deps: base } = await armed({}, deps({ host, graceMs: 300, pollMs: 100 }));
    const verdict = await stopAndVerify(base, { jobId: "job-0001" });
    expect(host.signalled).toBe(1);
    if (!verdict.ok) return;
    expect(verdict.proof.pidSuspected).toBe(false);
  });
});

describe("RP-G05 the runner dying does not leave the job running", () => {
  it("sweeps a job whose deadline passed while nobody was watching", async () => {
    const fs = memoryFs();
    const record: WatchRecord = {
      version: WATCHDOG_VERSION,
      jobId: "job-0001",
      runId: "run-0001",
      fence: 7,
      deadline: at(-30).toISOString(),
      registeredAt: at(-600).toISOString(),
      renewedAt: at(-600).toISOString(),
      containerId: "container-1",
      hostPid: 4242,
      stopRequestedAt: null,
      state: "armed",
      unverifiedReason: null,
    };
    fs.files.set(watchPath(DIR, "job-0001"), { body: JSON.stringify(record) });
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 0, hostPid: 4242 } });
    const base = deps({ fs, host, now: () => at(0) });

    const outcome = await sweep(base);
    expect(outcome.due).toEqual(["job-0001"]);
    expect(outcome.proofs).toHaveLength(1);
    expect(outcome.proofs[0]?.exitCode).toBe(0);
  });

  it("leaves a job whose deadline has not passed alone", async () => {
    const host = memoryHost();
    const { deps: base } = await armed({}, deps({ host, now: () => at(0) }));
    const outcome = await sweep(base);
    expect(outcome.due).toEqual([]);
    expect(host.stopped).toBe(0);
  });

  it("re-tries an expiring record rather than assuming somebody else finished it", async () => {
    const fs = memoryFs();
    const record: WatchRecord = {
      version: WATCHDOG_VERSION,
      jobId: "job-0001",
      runId: "run-0001",
      fence: 7,
      deadline: at(-30).toISOString(),
      registeredAt: at(-600).toISOString(),
      renewedAt: at(-600).toISOString(),
      containerId: "container-1",
      hostPid: 4242,
      stopRequestedAt: at(-20).toISOString(),
      state: "expiring",
      unverifiedReason: null,
    };
    fs.files.set(watchPath(DIR, "job-0001"), { body: JSON.stringify(record) });
    const host = memoryHost({ afterStop: { containerId: "container-1", status: "exited", exitCode: 3, hostPid: 4242 } });
    const outcome = await sweep(deps({ fs, host, now: () => at(0) }));
    expect(outcome.due).toEqual(["job-0001"]);
    expect(outcome.proofs[0]?.exitCode).toBe(3);
  });

  it("never sweeps a job that is already stopped", async () => {
    const { deps: base, record } = await armed();
    await base.fs.writeFileAtomic(watchPath(DIR, "job-0001"), JSON.stringify({ ...record, state: "stopped" }));
    const outcome = await sweep(base);
    expect(outcome.due).toEqual([]);
  });

  it("collects per-job failures instead of aborting the whole sweep", async () => {
    const fs = memoryFs();
    fs.files.set(watchPath(DIR, "job-0001"), { body: "{ not json" });
    const record: WatchRecord = {
      version: WATCHDOG_VERSION,
      jobId: "job-0002",
      runId: "run-0002",
      fence: 1,
      deadline: at(-30).toISOString(),
      registeredAt: at(-600).toISOString(),
      renewedAt: at(-600).toISOString(),
      containerId: "container-2",
      hostPid: null,
      stopRequestedAt: null,
      state: "armed",
      unverifiedReason: null,
    };
    fs.files.set(watchPath(DIR, "job-0002"), { body: JSON.stringify(record) });
    const host = memoryHost({ afterStop: { containerId: "container-2", status: "exited", exitCode: 0, hostPid: null } });
    const outcome = await sweep(deps({ fs, host, now: () => at(0) }));
    // The corrupt record is skipped by listWatches; the good one still lands.
    expect(outcome.proofs).toHaveLength(1);
    expect(outcome.proofs[0]?.jobId).toBe("job-0002");
  });

  it("ignores files that are not watch records", async () => {
    const fs = memoryFs({ [`${DIR}/notes.txt`]: "hello" });
    const outcome = await sweep(deps({ fs }));
    expect(outcome.due).toEqual([]);
  });

  it("returns an empty sweep when the directory does not exist", async () => {
    const outcome = await sweep(deps({ fs: memoryFs() }));
    expect(outcome.due).toEqual([]);
    expect(outcome.failures).toEqual([]);
  });
});

describe("RP-G05 a dead watchdog is not a healthy job", () => {
  it("reports not alive when no heartbeat was ever written", async () => {
    const verdict = await watchdogAlive(deps());
    expect(verdict.alive).toBe(false);
    expect(verdict.heartbeat).toBeNull();
  });

  it("reports alive for a fresh heartbeat", async () => {
    const base = deps();
    await writeHeartbeat(base, { pid: 99, sweeps: 4 });
    const verdict = await watchdogAlive(base);
    expect(verdict.alive).toBe(true);
    expect(verdict.heartbeat?.pid).toBe(99);
    expect(verdict.heartbeat?.sweeps).toBe(4);
  });

  it("reports not alive for a stale heartbeat — what a crashed watchdog leaves", async () => {
    const fs = memoryFs({
      [heartbeatPath(DIR)]: JSON.stringify({
        version: WATCHDOG_VERSION,
        pid: 99,
        at: at(-3600).toISOString(),
        sweeps: 12,
      }),
    });
    const verdict = await watchdogAlive(deps({ fs }));
    expect(verdict.alive).toBe(false);
    expect(verdict.heartbeat?.sweeps).toBe(12);
  });

  it("lets the caller tighten the ttl", async () => {
    const fs = memoryFs({
      [heartbeatPath(DIR)]: JSON.stringify({
        version: WATCHDOG_VERSION,
        pid: 99,
        at: at(-5).toISOString(),
        sweeps: 1,
      }),
    });
    const base = deps({ fs });
    expect((await watchdogAlive(base)).alive).toBe(true);
    expect((await watchdogAlive(base, { ttlMs: 1_000 })).alive).toBe(false);
  });

  it("ignores a heartbeat with an unparseable body", async () => {
    const fs = memoryFs({ [heartbeatPath(DIR)]: "not json" });
    expect(await readHeartbeat(deps({ fs }))).toBeNull();
  });
});

describe("RP-G05 the detached process", () => {
  it("spawns detached with ignored stdio so it outlives the runner", async () => {
    const seen: SpawnSpec[] = [];
    const base = deps();
    const result = await startWatchdog(base, {
      spawner: (spec) => {
        seen.push(spec);
        return { pid: 1234 };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pid).toBe(1234);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.detached).toBe(true);
    expect(seen[0]?.stdio).toBe("ignore");
    expect(seen[0]?.env["ROTARYPHONE_WATCH_DIR"]).toBe(DIR);
  });

  it("reports a spawn failure instead of pretending somebody is watching", async () => {
    const result = await startWatchdog(deps(), {
      spawner: () => {
        throw new Error("EAGAIN");
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("spawn-failed");
    expect(result.detail).toContain("EAGAIN");
  });

  it("creates the watch directory before spawning", async () => {
    const created: string[] = [];
    const fs = memoryFs();
    const base = deps({
      fs: {
        ...fs,
        async mkdir(dir) {
          created.push(dir);
        },
      },
    });
    await startWatchdog(base, { spawner: () => ({ pid: 7 }) });
    expect(created).toEqual([DIR]);
  });
});

describe("RP-G05 records are untrusted input", () => {
  it("refuses a record with an unknown version", async () => {
    const fs = memoryFs({
      [watchPath(DIR, "job-0001")]: JSON.stringify({ version: 99, jobId: "job-0001", state: "armed" }),
    });
    await expect(readWatch(deps({ fs }), "job-0001")).rejects.toMatchObject({ reason: "io-failed" });
  });

  it("refuses a record with an unknown state", async () => {
    const fs = memoryFs({
      [watchPath(DIR, "job-0001")]: JSON.stringify({
        version: WATCHDOG_VERSION,
        jobId: "job-0001",
        state: "melting",
        deadline: at(60).toISOString(),
        registeredAt: NOW.toISOString(),
        renewedAt: NOW.toISOString(),
      }),
    });
    await expect(readWatch(deps({ fs }), "job-0001")).rejects.toMatchObject({ reason: "io-failed" });
  });

  it("returns null for a missing record rather than throwing", async () => {
    expect(await readWatch(deps(), "job-0042")).toBeNull();
  });

  it("parses a hand-written record", () => {
    const parsed = parseWatchRecord(
      JSON.stringify({
        version: WATCHDOG_VERSION,
        jobId: "job-0001",
        runId: "run-0001",
        fence: 3,
        deadline: at(60).toISOString(),
        registeredAt: NOW.toISOString(),
        renewedAt: NOW.toISOString(),
        containerId: null,
        hostPid: null,
        stopRequestedAt: null,
        state: "armed",
        unverifiedReason: null,
      }),
      "/watch/job-0001.json",
    );
    expect(parsed.fence).toBe(3);
    expect(parsed.hostPid).toBeNull();
  });

  it("lists only well-formed records", async () => {
    const base = deps();
    await register(base, { jobId: "job-0001", runId: "run-0001", fence: 1, deadline: at(60) });
    await register(base, { jobId: "job-0002", runId: "run-0002", fence: 1, deadline: at(90) });
    await base.fs.writeFileAtomic(`${DIR}/junk.json`, "{}");
    const records = await listWatches(base);
    expect(records.map((record) => record.jobId)).toEqual(["job-0001", "job-0002"]);
  });

  it("forgets a record on request", async () => {
    const { deps: base } = await armed();
    await forget(base, "job-0001");
    expect(await readWatch(base, "job-0001")).toBeNull();
  });

  it("raises a typed error for bad input", async () => {
    const base = deps();
    const error = await register(base, {
      jobId: "bad id",
      runId: "run-0001",
      fence: 1,
      deadline: at(60),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WatchdogError);
    expect((error as WatchdogError).reason).toBe("invalid-input");
  });
});
