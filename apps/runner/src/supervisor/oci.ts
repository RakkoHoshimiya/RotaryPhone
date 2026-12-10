/**
 * The OCI boundary around one Harness job.
 *
 * The threat this module answers is not "a buggy job" but "a job that runs
 * whatever the project tells it to". Project content is under someone else's
 * control: a `Makefile` target, an npm postinstall script, a test that shells
 * out. So the container's shape is fixed by `infra/runner/job-profile.json` and
 * never assembled from anything a project supplies. Everything below follows
 * from that one rule:
 *
 * 1. **The runner chooses the flags; callers choose what goes inside them.**
 *    A caller may pick a mount inside an allowed root. It may not pick a
 *    network, a user, capabilities, a stop grace period or an image. Those are
 *    read from the profile and are the same for every job.
 *
 * 2. **Identity is `runId` + `fence`, and it is carried on the container.**
 *    `runId` says which run this container belongs to; the fence says which
 *    *attempt* of that run. A re-dispatched run gets a higher fence, and the old
 *    container — even if it is somehow still alive — can never be mistaken for
 *    the new one. Startup is therefore idempotent by identity: ask what exists
 *    with this label pair first, and only create when nothing does. Two
 *    concurrent calls converge on one container instead of racing to create two.
 *
 * 3. **Nothing from the host control plane goes inside.** Not the Docker socket
 *    (that is host root), not the runner's credential file, not a sibling job's
 *    directory, not `/etc`. Mounts are checked against both an allow-list of
 *    roots and a deny-list of host paths, and the check is on the *resolved*
 *    path — a symlink that points at `/raw` must fail exactly like `/raw` does.
 *
 * 4. **"Stopped" is a claim the host has to verify.** `stop` asks Docker to
 *    terminate with the profile's short grace period, then reads the container
 *    back. A stop that returns while the container still reports `running` is
 *    reported as `still-running`, not as success: the caller has to decide, and
 *    it must not decide "the job is dead" on the strength of an exit code.
 */

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, normalize, resolve, sep } from "node:path";

export type OciFailure =
  | "invalid-job-id"
  | "invalid-fence"
  | "invalid-spec"
  | "profile-invalid"
  | "mount-forbidden"
  | "mount-outside-roots"
  | "image-mismatch"
  | "duplicate-identity"
  | "runtime-unavailable"
  | "system-unreachable"
  | "command-failed"
  | "still-running";

export class OciError extends Error {
  readonly reason: OciFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: OciFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "OciError";
    this.reason = reason;
    this.details = details;
  }
}

/** One `docker` invocation. Injected so tests never reach a real daemon. */
export interface CommandSpec {
  args: readonly string[];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (spec: CommandSpec) => Promise<CommandResult>;

export interface MountRequest {
  /** Host path. Must live under one of the profile's `allowedMountRoots`. */
  source: string;
  /** Path inside the container. Absolute, no `..`. */
  target: string;
  /** Read-only unless the job genuinely needs to write results. */
  mode?: "ro" | "rw";
}

export interface JobSpec {
  /** Digest-pinned image reference, e.g. `repo/name@sha256:…`. */
  image: string;
  argv: readonly string[];
  runId: string;
  fence: number;
  mounts?: readonly MountRequest[];
  env?: Readonly<Record<string, string>>;
}

export interface JobProfile {
  version: number;
  image: { ref: string; digest: string };
  user: string;
  network: string;
  readOnlyRoot: boolean;
  init: boolean;
  noNewPrivileges: boolean;
  capDrop: readonly string[];
  stopGraceSeconds: number;
  labels: Readonly<Record<string, string>>;
  resources: { memoryMb: number; cpus: number; pidsLimit: number };
  tmpfs: readonly { path: string; sizeMb: number; noexec: boolean }[];
  allowedMountRoots: readonly string[];
  forbiddenHostPaths: readonly string[];
}

export const LABEL_RUN_ID = "rotaryphone.run";
export const LABEL_FENCE = "rotaryphone.fence";
export const LABEL_JOB = "rotaryphone.job";
export const LABEL_MANAGED = "rotaryphone.managed";

export const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_FENCE = 2_147_483_647;
const MAX_ARGV = 128;
const MAX_ARG_LENGTH = 4096;
const MAX_MOUNTS = 8;
const MAX_ENV = 32;

export interface JobIdentity {
  jobId: string;
  runId: string;
  fence: number;
}

export interface JobContainer {
  identity: JobIdentity;
  containerId: string | null;
  name: string;
  status: "running" | "exited" | "created" | "unknown";
  exitCode: number | null;
  createdAt: string | null;
  /** True when `createOrInspect` found an existing container instead of making one. */
  adopted: boolean;
}

export interface JobInspector {
  createOrInspect(spec: JobSpec, jobId: string): Promise<JobContainer>;
  inspect(jobId: string): Promise<JobContainer | null>;
  stop(jobId: string): Promise<JobContainer>;
}

export interface OciOptions {
  profile: JobProfile;
  runner?: CommandRunner;
  dockerBinary?: string;
}

const CONTAINER_PREFIX = "rotaryphone-job-";

/* ------------------------------------------------------------------ */
/* profile                                                             */
/* ------------------------------------------------------------------ */

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * The profile is a deployment artefact, so a bad one is a startup failure and
 * not a request-level error. It is validated strictly here rather than trusted:
 * a profile that dropped `network` or set it to `bridge` would silently undo
 * the whole boundary, and that must not be discovered per job.
 */
export function assertProfile(raw: unknown): JobProfile {
  const fail = (message: string): never => {
    throw new OciError("profile-invalid", `job profile is invalid: ${message}`);
  };
  if (raw === null || typeof raw !== "object") fail("not an object");
  const value = raw as Record<string, unknown>;

  const image = value.image as Record<string, unknown> | undefined;
  const imageDigest = image?.digest;
  if (typeof imageDigest !== "string") {
    fail("image.digest is required");
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(imageDigest as string)) {
    fail("image.digest must be sha256:<64 hex>; a tag can be repointed after review");
  }
  if (value.network !== "none" && value.network !== "internal") {
    fail('network must be "none" or "internal"; the default bridge reaches the host');
  }
  if (value.readOnlyRoot !== true) fail("readOnlyRoot must be true");
  if (value.noNewPrivileges !== true) fail("noNewPrivileges must be true");
  if (!isStringArray(value.capDrop) || value.capDrop.length === 0) {
    fail("capDrop must list at least one capability (ALL)");
  }
  if (typeof value.user !== "string" || !/^\d+:\d+$/.test(value.user)) {
    fail('user must be "uid:gid"; running as root inside undoes the mount boundary');
  }

  const resources = value.resources as Record<string, unknown> | undefined;
  if (resources === undefined) fail("resources are required");
  if (!Number.isInteger(resources!.memoryMb) || (resources!.memoryMb as number) <= 0) {
    fail("resources.memoryMb must be a positive integer");
  }
  if (!Number.isFinite(resources!.cpus) || (resources!.cpus as number) <= 0) {
    fail("resources.cpus must be positive");
  }
  if (!Number.isInteger(resources!.pidsLimit) || (resources!.pidsLimit as number) <= 0) {
    fail("resources.pidsLimit must be a positive integer");
  }

  if (!Array.isArray(value.tmpfs)) fail("tmpfs must be an array");
  for (const entry of value.tmpfs as unknown[]) {
    const mount = entry as Record<string, unknown>;
    if (typeof mount?.path !== "string" || !mount.path.startsWith("/")) {
      fail("each tmpfs entry needs an absolute path");
    }
    if (!Number.isInteger(mount.sizeMb) || (mount.sizeMb as number) <= 0) {
      fail(`tmpfs ${String(mount.path)} needs a positive sizeMb`);
    }
  }

  if (!isStringArray(value.allowedMountRoots) || value.allowedMountRoots.length === 0) {
    fail("allowedMountRoots must list at least one root");
  }
  for (const root of value.allowedMountRoots as string[]) {
    if (!isAbsolute(root)) fail(`allowedMountRoots entry is not absolute: ${root}`);
    if (normalize(root) !== root) fail(`allowedMountRoots entry is not normalised: ${root}`);
    if (root === "/") fail('allowedMountRoots must not contain "/" — that allows everything');
  }
  if (!isStringArray(value.forbiddenHostPaths)) fail("forbiddenHostPaths must be an array");

  const labels = value.labels as Record<string, unknown> | undefined;
  if (labels === undefined || typeof labels !== "object") fail("labels are required");
  for (const [key, entry] of Object.entries(labels!)) {
    if (key.startsWith("rotaryphone.")) {
      fail(`labels must not redefine the runner's own ${key} label`);
    }
    if (typeof entry !== "string") fail(`label ${key} must be a string`);
  }

  if (!Number.isInteger(value.stopGraceSeconds) || (value.stopGraceSeconds as number) < 1) {
    fail("stopGraceSeconds must be at least 1: the Docker default of 10 keeps the job writing");
  }
  if ((value.stopGraceSeconds as number) > 5) {
    fail("stopGraceSeconds above 5 gives a cancelling job too long to keep writing");
  }

  return value as unknown as JobProfile;
}

export async function loadProfile(path: string): Promise<JobProfile> {
  return assertProfile(JSON.parse(await readFile(path, "utf8")) as unknown);
}

/* ------------------------------------------------------------------ */
/* identity and paths                                                  */
/* ------------------------------------------------------------------ */

export function assertJobId(raw: unknown): string {
  if (typeof raw !== "string" || !JOB_ID_PATTERN.test(raw) || raw === "." || raw === "..") {
    throw new OciError(
      "invalid-job-id",
      "jobId must be 1-64 characters of letters, digits, dot, underscore or hyphen",
      { jobId: raw },
    );
  }
  return raw;
}

export function assertFence(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > MAX_FENCE) {
    throw new OciError("invalid-fence", "fence must be a positive integer; it distinguishes attempts", {
      fence: raw,
    });
  }
  return raw as number;
}

export function containerName(jobId: string): string {
  return `${CONTAINER_PREFIX}${assertJobId(jobId)}`;
}

/**
 * Resolves a host path and refuses anything the job must not see.
 *
 * Both checks matter and they are not the same check: the allow-list stops a
 * typo'd mount from exposing an arbitrary directory, and the deny-list catches
 * the paths that are catastrophic even if somebody adds them to the roots later
 * (the Docker socket above all). The deny check runs on the resolved path so
 * `/var/lib/rotaryphone/runs/../credentials` fails like the literal path would.
 */
export function assertMountAllowed(
  profile: JobProfile,
  mount: MountRequest,
  runId?: string,
): { source: string; target: string } {
  if (typeof mount?.source !== "string" || !isAbsolute(mount.source)) {
    throw new OciError("invalid-spec", "mount source must be an absolute host path", { source: mount?.source });
  }
  if (typeof mount.target !== "string" || !isAbsolute(mount.target)) {
    throw new OciError("invalid-spec", "mount target must be an absolute container path", {
      target: mount?.target,
    });
  }
  if (mount.target.split("/").includes("..")) {
    throw new OciError("invalid-spec", "mount target must not contain ..", { target: mount.target });
  }
  // The mount is handed to Docker as a comma-separated `--mount` string, so a
  // comma or newline inside either path would let the caller append options —
  // `target=/task,readonly=false` turns a read-only task mount writable.
  assertNoMountSeparators(mount.source, "source");
  assertNoMountSeparators(mount.target, "target");

  // `resolve` only normalises the string: a symlink inside an allowed root still
  // passes, and Docker follows it. Everything below compares real paths so an
  // allowed root cannot be used as a springboard to `/etc` or the Docker socket.
  const source = realpathOf(mount.source);
  const roots = profile.allowedMountRoots.map((root) => realpathOf(root));
  const forbiddenRoots = profile.forbiddenHostPaths.map((path) => realpathOf(path));

  for (const [index, blocked] of forbiddenRoots.entries()) {
    if (source === blocked || source.startsWith(`${blocked}${sep}`)) {
      const declared = profile.forbiddenHostPaths[index] ?? blocked;
      const what = /docker\.sock$/.test(blocked) ? "the Docker socket" : declared;
      throw new OciError(
        "mount-forbidden",
        `refusing to mount ${source}: ${what} must never be visible inside a job`,
        { source, forbidden: declared },
      );
    }
  }
  if (/docker\.sock$/.test(source)) {
    // Belt and braces: the deny-list is data and can be edited; the socket is
    // the one mount that hands out the host, so it is also refused by name.
    throw new OciError("mount-forbidden", `refusing to mount the Docker socket at ${source}: it is host root`, { source });
  }

  const permitted = roots.some((normalised) => {
    // With a run id in hand the root is narrowed to that run's own directory:
    // an allowed root is not one shared directory, it is a parent that every
    // job gets a private child of. Without the narrowing, job A could mount
    // job B's workspace and read or rewrite its evidence.
    const scoped =
      runId === undefined ? normalised : realpathOf(resolve(normalised, assertJobId(runId)));
    // The root itself is a parent of per-job directories, never a mount of its
    // own: allowing the parent would make every sibling readable at once.
    return source.startsWith(`${scoped}${sep}`);
  });
  if (!permitted) {
    throw new OciError("mount-outside-roots", `mount ${source} is outside the allowed roots`, {
      source,
      allowedMountRoots: profile.allowedMountRoots,
    });
  }

  return { source, target: normalize(mount.target) };
}

/** Rejects the characters that end one `--mount` field and start another. */
function assertNoMountSeparators(value: string, field: "source" | "target"): void {
  if (/[,\0\r\n]/.test(value)) {
    throw new OciError("invalid-spec", `mount ${field} must not contain commas or control characters`, {
      field,
      value,
    });
  }
}

/**
 * Resolves symlinks so a check and the mount see the same bytes.
 *
 * `realpathSync` refuses paths that do not exist yet, and a run directory is
 * created just before its mounts are built — so the *deepest existing ancestor*
 * is resolved and the not-yet-created tail is re-appended. That closes the
 * symlink escape (`roots/run-1/evil -> /etc`) without rejecting a legitimate
 * path whose last components are still to be created.
 */
function realpathOf(path: string): string {
  const absolute = resolve(path);
  const segments = absolute.split(sep).filter((segment) => segment !== "");
  // Build up from the root, keeping as much of the original tail as cannot be
  // resolved yet.
  const parts: string[] = [];
  let current: string = sep;
  for (const [index, segment] of segments.entries()) {
    const next = current === sep ? `${sep}${segment}` : `${current}${sep}${segment}`;
    try {
      current = realpathSync(next);
      parts.length = 0;
      parts.push(current);
    } catch {
      // Not resolvable from here down: keep the rest verbatim.
      const rest = segments.slice(index);
      return parts.length === 0
        ? absolute
        : `${parts[parts.length - 1]}${sep}${rest.join(sep)}`;
    }
  }
  return current;
}

export function assertJobSpec(profile: JobProfile, spec: JobSpec): void {
  if (spec === null || typeof spec !== "object") {
    throw new OciError("invalid-spec", "spec is required");
  }
  assertJobId(spec.runId);
  assertFence(spec.fence);
  if (typeof spec.image !== "string" || !spec.image.includes("@sha256:")) {
    throw new OciError(
      "image-mismatch",
      "the job image must be digest-pinned (repo@sha256:…); a tag can be repointed after review",
      { image: spec.image },
    );
  }
  const digest = spec.image.slice(spec.image.indexOf("@") + 1);
  if (digest !== profile.image.digest) {
    throw new OciError(
      "image-mismatch",
      "the job image digest does not match the profile; the boundary is only as good as the bytes it runs",
      { requested: digest, profile: profile.image.digest },
    );
  }
  if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw new OciError("invalid-spec", "argv must be a non-empty array; no shell string is accepted");
  }
  if (spec.argv.length > MAX_ARGV) {
    throw new OciError("invalid-spec", `argv must have at most ${MAX_ARGV} entries`);
  }
  for (const arg of spec.argv) {
    if (typeof arg !== "string" || arg.length > MAX_ARG_LENGTH) {
      throw new OciError("invalid-spec", "each argv entry must be a string of at most 4096 characters");
    }
  }
  if (spec.mounts !== undefined) {
    if (!Array.isArray(spec.mounts) || spec.mounts.length > MAX_MOUNTS) {
      throw new OciError("invalid-spec", `at most ${MAX_MOUNTS} mounts are allowed`);
    }
  }
  if (spec.env !== undefined) {
    const entries = Object.entries(spec.env);
    if (entries.length > MAX_ENV) {
      throw new OciError("invalid-spec", `at most ${MAX_ENV} environment entries are allowed`);
    }
    for (const [key, value] of entries) {
      if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(key)) {
        throw new OciError("invalid-spec", `environment name is not a plain variable name: ${key}`);
      }
      if (typeof value !== "string") {
        throw new OciError("invalid-spec", `environment value for ${key} must be a string`);
      }
      // The job gets names, not secrets: a token pasted in here lands in
      // `docker inspect` and in every log that prints the run command.
      if (/^eyJ|^(sk|ghp|gho|glpat|xox[bp])[-_]/.test(value)) {
        throw new OciError(
          "invalid-spec",
          `environment value for ${key} looks like a secret; pass a credential reference instead`,
        );
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* command construction                                                */
/* ------------------------------------------------------------------ */

export function buildCreateArgs(profile: JobProfile, spec: JobSpec, jobId: string): string[] {
  const args: string[] = ["create", "--name", containerName(jobId)];

  for (const [key, value] of Object.entries(profile.labels)) {
    args.push("--label", `${key}=${value}`);
  }
  args.push("--label", `${LABEL_MANAGED}=true`);
  args.push("--label", `${LABEL_JOB}=${jobId}`);
  args.push("--label", `${LABEL_RUN_ID}=${spec.runId}`);
  args.push("--label", `${LABEL_FENCE}=${spec.fence}`);

  if (profile.readOnlyRoot) args.push("--read-only");
  if (profile.init) args.push("--init");
  if (profile.noNewPrivileges) args.push("--security-opt", "no-new-privileges");
  args.push("--cap-drop", profile.capDrop.join(","));
  args.push("--user", profile.user);
  args.push("--network", profile.network);
  args.push("--memory", `${profile.resources.memoryMb}m`);
  // Equal to the limit on purpose: leaving swap allowed turns an OOM kill into
  // a slow thrash that outlives the deadline it was supposed to enforce.
  args.push("--memory-swap", `${profile.resources.memoryMb}m`);
  args.push("--cpus", String(profile.resources.cpus));
  args.push("--pids-limit", String(profile.resources.pidsLimit));
  args.push("--stop-timeout", String(profile.stopGraceSeconds));

  for (const mount of profile.tmpfs) {
    const options = [`rw`, `size=${mount.sizeMb}m`];
    if (mount.noexec) options.push("noexec");
    args.push("--tmpfs", `${mount.path}:${options.join(",")}`);
  }

  for (const mount of spec.mounts ?? []) {
    const resolved = assertMountAllowed(profile, mount, spec.runId);
    args.push("--mount", `type=bind,source=${resolved.source},target=${resolved.target},readonly=${mount.mode !== "rw" ? "true" : "false"}`);
  }

  for (const [key, value] of Object.entries(spec.env ?? {})) {
    args.push("--env", `${key}=${value}`);
  }

  args.push(spec.image, ...spec.argv);
  return args;
}

/* ------------------------------------------------------------------ */
/* runtime                                                             */
/* ------------------------------------------------------------------ */

interface InspectResult {
  Id?: string;
  Name?: string;
  Created?: string;
  State?: { Status?: string; Running?: boolean; ExitCode?: number };
  Config?: { Labels?: Record<string, string> | null };
}

const EXISTING_CONTAINER = new Set(["running", "created", "paused", "restarting", "exited", "dead"]);

function toContainer(jobId: string, raw: InspectResult, adopted: boolean): JobContainer {
  const labels = raw.Config?.Labels ?? {};
  const fence = Number(labels[LABEL_FENCE] ?? "0");
  const state = raw.State?.Status ?? "unknown";
  return {
    identity: {
      jobId,
      runId: labels[LABEL_RUN_ID] ?? "",
      fence: Number.isInteger(fence) ? fence : 0,
    },
    containerId: raw.Id ?? null,
    name: (raw.Name ?? containerName(jobId)).replace(/^\//, ""),
    status: (state === "running" || state === "created" || state === "exited" ? state : "unknown") as JobContainer["status"],
    exitCode: typeof raw.State?.ExitCode === "number" ? raw.State.ExitCode : null,
    createdAt: raw.Created ?? null,
    adopted,
  };
}

export class OciSupervisor implements JobInspector {
  readonly #profile: JobProfile;
  readonly #run: CommandRunner;
  readonly #docker: string;
  /** Serialises creation per job id inside this process. */
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: OciOptions) {
    this.#profile = assertProfile(options.profile);
    this.#docker = options.dockerBinary ?? "docker";
    this.#run = options.runner ?? defaultRunner(this.#docker);
  }

  get profile(): JobProfile {
    return this.#profile;
  }

  /**
   * Starts the job, or returns the one that already exists for this identity.
   *
   * "Already exists" is decided by the label pair `(run, fence)` on a container
   * whose name belongs to this job id. Repeating a dispatch is then a no-op
   * rather than a second container: the outcome the operator cares about is one
   * job, not one call.
   */
  async createOrInspect(spec: JobSpec, jobId: string): Promise<JobContainer> {
    const id = assertJobId(jobId);
    assertJobSpec(this.#profile, spec);

    return this.#withLock(id, async () => {
      const found = await this.#findByIdentity(id, spec.runId, spec.fence);
      if (found !== null) return found;

      const conflicting = await this.#inspectNamed(id);
      if (conflicting !== null && conflicting.identity.runId === spec.runId && conflicting.identity.fence === spec.fence) {
        return conflicting;
      }
      if (conflicting !== null && EXISTING_CONTAINER.has(conflicting.status)) {
        // Same job id, different attempt. The old container owns the name; the
        // new attempt must be addressed by its own fence rather than by
        // overwriting a container that may still be writing evidence.
        throw new OciError(
          "duplicate-identity",
          `job ${id} already has a container for run ${conflicting.identity.runId} fence ${conflicting.identity.fence}`,
          {
            jobId: id,
            existingRunId: conflicting.identity.runId,
            existingFence: conflicting.identity.fence,
            requestedRunId: spec.runId,
            requestedFence: spec.fence,
          },
        );
      }

      const created = await this.#run({ args: buildCreateArgs(this.#profile, spec, id) });
      if (created.exitCode !== 0) {
        // Lost a race with another process that created the same container.
        const raced = await this.#findByIdentity(id, spec.runId, spec.fence);
        if (raced !== null) return raced;
        throw new OciError("command-failed", `docker create failed for job ${id}`, {
          exitCode: created.exitCode,
          stderr: created.stderr.trim().slice(0, 2000),
        });
      }

      const started = await this.#run({ args: ["start", containerName(id)] });
      if (started.exitCode !== 0) {
        throw new OciError("command-failed", `docker start failed for job ${id}`, {
          exitCode: started.exitCode,
          stderr: started.stderr.trim().slice(0, 2000),
        });
      }

      const container = await this.#inspectNamed(id, false);
      if (container === null) {
        throw new OciError("system-unreachable", `container for job ${id} vanished after start`);
      }
      return container;
    });
  }

  async inspect(jobId: string): Promise<JobContainer | null> {
    return this.#inspectNamed(assertJobId(jobId));
  }

  /**
   * Stops the job and reports what the host actually sees afterwards.
   *
   * `docker stop` returns before the process is necessarily gone, so the state
   * read afterwards is the answer. A container still marked running becomes
   * `still-running` instead of a silent success: the caller is about to tell an
   * operator that the job stopped, and that claim needs evidence.
   */
  async stop(jobId: string): Promise<JobContainer> {
    const id = assertJobId(jobId);
    const current = await this.#inspectNamed(id);
    if (current === null) {
      throw new OciError("command-failed", `no container for job ${id}`, { jobId: id });
    }

    if (current.status === "running") {
      const stopped = await this.#run({
        args: ["stop", `--time`, String(this.#profile.stopGraceSeconds), containerName(id)],
      });
      if (stopped.exitCode !== 0) {
        throw new OciError("command-failed", `docker stop failed for job ${id}`, {
          exitCode: stopped.exitCode,
          stderr: stopped.stderr.trim().slice(0, 2000),
        });
      }
    }

    const after = await this.#inspectNamed(id);
    if (after === null) {
      throw new OciError("command-failed", `container for job ${id} disappeared during stop`, { jobId: id });
    }
    if (after.status === "running") {
      throw new OciError("still-running", `job ${id} is still running after stop`, {
        jobId: id,
        containerId: after.containerId,
      });
    }
    return after;
  }

  async #findByIdentity(jobId: string, runId: string, fence: number): Promise<JobContainer | null> {
    const listed = await this.#run({
      args: [
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=${LABEL_MANAGED}=true`,
        "--filter",
        `label=${LABEL_JOB}=${jobId}`,
        "--filter",
        `label=${LABEL_RUN_ID}=${runId}`,
        "--filter",
        `label=${LABEL_FENCE}=${fence}`,
      ],
    });
    if (listed.exitCode !== 0) {
      throw new OciError("runtime-unavailable", "docker ps failed; the runner cannot see the container runtime", {
        stderr: listed.stderr.trim().slice(0, 2000),
      });
    }
    const ids = listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    if (ids.length === 0) return null;
    if (ids.length > 1) {
      throw new OciError("duplicate-identity", `job ${jobId} has ${ids.length} containers for one fence`, {
        jobId,
        runId,
        fence,
        containerIds: ids,
      });
    }
    const raw = await this.#inspectId(ids[0]!);
    return raw === null ? null : toContainer(jobId, raw, true);
  }

  async #inspectNamed(jobId: string, adopted = true): Promise<JobContainer | null> {
    const result = await this.#run({ args: ["inspect", containerName(jobId)] });
    if (result.exitCode !== 0) {
      if (/no such (object|container)/i.test(result.stderr) || result.stderr.trim() === "") return null;
      throw new OciError("command-failed", `docker inspect failed for job ${jobId}`, {
        exitCode: result.exitCode,
        stderr: result.stderr.trim().slice(0, 2000),
      });
    }
    const parsed = parseInspect(result.stdout);
    return parsed === null ? null : toContainer(jobId, parsed, adopted);
  }

  async #inspectId(containerId: string): Promise<InspectResult | null> {
    const result = await this.#run({ args: ["inspect", containerId] });
    if (result.exitCode !== 0) return null;
    return parseInspect(result.stdout);
  }

  #withLock<T>(jobId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(jobId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.#locks.set(
      jobId,
      next.catch(() => undefined),
    );
    return next;
  }
}

function parseInspect(stdout: string): InspectResult | null {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return first !== null && typeof first === "object" ? (first as InspectResult) : null;
}

function defaultRunner(binary: string): CommandRunner {
  return async (spec) => {
    const { execFile } = await import("node:child_process");
    return new Promise((resolvePromise) => {
      execFile(
        binary,
        spec.args as string[],
        { maxBuffer: 4 * 1024 * 1024, timeout: 120_000 },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
          resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: code });
        },
      );
    });
  };
}

export function createOciSupervisor(options: OciOptions): OciSupervisor {
  return new OciSupervisor(options);
}
