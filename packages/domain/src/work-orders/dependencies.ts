/**
 * Work-order dependencies: the blocking graph and the readiness verdict.
 *
 * Pure functions only. The caller owns the transaction, the locking and every
 * write; this module answers two questions and nothing else:
 *
 *   * is this graph a DAG? (and if not, which cycle did we find?)
 *   * given the declared prerequisites and what actually happened to them, is
 *     this order dispatchable?
 *
 * ## One direction only
 *
 * The reference implementation (IssueDeck) stores both `blocks` and
 * `blocked_by` and derives one from the other on read. That is a permanent
 * source of disagreement: two rows describe one fact, and nothing stops them
 * from saying different things. Here an edge is always "this order depends on
 * that one", and the reverse relation is computed by inverting the set. The
 * plan's constraint — "首期只有 depends_on 阻塞" — is therefore not a special
 * case but the only shape that exists.
 *
 * ## Three verdicts, not two
 *
 * "Ready" and "not ready" would collapse the two very different kinds of
 * waiting. A predecessor that has not finished is `missing`; a predecessor that
 * finished but whose artefact nobody verified is `unverified`. The second is a
 * call to action ("verify the artefact"), the first is not ("wait"), and a
 * dispatcher that cannot tell them apart will either wait pointlessly or start
 * on unverified output.
 *
 * `missing` wins when both apply: while a predecessor is unfinished, asking
 * about its artefacts is meaningless — they may not exist yet.
 */

/** The only blocking relation in the first phase. */
export const DEPENDENCY_KINDS = ["depends_on"] as const;
export type DependencyKind = (typeof DEPENDENCY_KINDS)[number];

/** One declared prerequisite of a work order. */
export interface DependencyDecl {
  /** The prerequisite work order. */
  workOrderId: string;
  /**
   * Artefacts this dependency must produce before the dependent order may
   * start. Empty means "finishing is enough"; naming one means the value is in
   * what it produced, not merely that it stopped.
   */
  requiredArtifacts?: readonly string[];
}

/** One edge of the graph, directed from the blocked order to its blocker. */
export interface DependencyEdge {
  /** The order that waits. */
  orderId: string;
  /** The order it waits for. */
  dependsOnId: string;
}

/** What a predecessor actually did, as far as the caller can see. */
export interface DependencyActual {
  workOrderId: string;
  /** The state the predecessor is in. Only `done` satisfies a dependency. */
  state: string;
  /** Artefacts it produced, with whether each was verified. */
  artifacts?: readonly { name: string; sha256?: string; verified?: boolean }[];
}

export interface DependencyReason {
  workOrderId: string;
  /** Why this prerequisite blocks the dependent order. */
  kind: "missing" | "unverified";
  /** Machine-readable cause, for the API's `details`. */
  code:
    | "not-done"
    | "not-found"
    | "artifact-absent"
    | "artifact-unverified";
  /** Artefact name, when the reason is about one. */
  artifact?: string;
  /** Human sentence, in the project's working language. */
  message: string;
}

export interface DependencyStatus {
  status: "ready" | "missing" | "unverified";
  reasons: DependencyReason[];
}

export class DependencyCycleError extends Error {
  /** The cycle as a closed path: `[a, b, c, a]`. */
  readonly cycle: string[];

  constructor(cycle: string[]) {
    super(`依赖形成环：${cycle.join(" → ")}`);
    this.name = "DependencyCycleError";
    this.cycle = cycle;
  }
}

export class SelfDependencyError extends Error {
  constructor(orderId: string) {
    super(`工单不能依赖自身：${orderId}`);
    this.name = "SelfDependencyError";
  }
}

/** Work order states that satisfy a dependency. */
const SATISFIED_STATES: readonly string[] = ["done"];

/**
 * Normalise edges into a stable, duplicate-free set.
 *
 * Sorting makes the graph comparable in tests and in error messages; duplicate
 * edges are dropped because the relation is a set, and two rows for the same
 * fact would let a "remove" leave one behind.
 *
 * A self-edge is refused rather than ignored: an order that depends on itself
 * is a modelling mistake, and silently dropping it would make the graph look
 * fine while the request that produced it was wrong.
 */
export function normaliseEdges(edges: readonly DependencyEdge[]): DependencyEdge[] {
  const seen = new Map<string, DependencyEdge>();
  for (const edge of edges) {
    if (edge.orderId === edge.dependsOnId) {
      throw new SelfDependencyError(edge.orderId);
    }
    seen.set(`${edge.orderId}\u0000${edge.dependsOnId}`, edge);
  }
  return [...seen.values()].sort(
    (left, right) => left.orderId.localeCompare(right.orderId) || left.dependsOnId.localeCompare(right.dependsOnId),
  );
}

/** Direct prerequisites of an order, in stable order. */
export function prerequisitesOf(edges: readonly DependencyEdge[], orderId: string): string[] {
  return normaliseEdges(edges)
    .filter((edge) => edge.orderId === orderId)
    .map((edge) => edge.dependsOnId);
}

/** Direct dependents of an order (the inverted relation). */
export function dependentsOf(edges: readonly DependencyEdge[], orderId: string): string[] {
  return normaliseEdges(edges)
    .filter((edge) => edge.dependsOnId === orderId)
    .map((edge) => edge.orderId);
}

/**
 * Find a cycle, or nothing.
 *
 * Iterative depth-first search with an explicit stack: the plan allows chains
 * long enough that recursion would be a stack-overflow waiting for a data set,
 * and an overflow inside a validator reads as "valid".
 *
 * The returned path starts and ends at the same node, so a caller can print it
 * as `A → B → A` without wondering where the loop begins.
 */
export function findCycle(edges: readonly DependencyEdge[]): string[] | null {
  const normalised = normaliseEdges(edges);
  const adjacency = new Map<string, string[]>();
  for (const edge of normalised) {
    const list = adjacency.get(edge.orderId) ?? [];
    list.push(edge.dependsOnId);
    adjacency.set(edge.orderId, list);
  }

  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>();

  for (const node of adjacency.keys()) {
    if ((colour.get(node) ?? WHITE) !== WHITE) continue;

    const stack: { node: string; index: number }[] = [{ node, index: 0 }];
    const path: string[] = [];
    colour.set(node, GREY);
    path.push(node);

    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { node: string; index: number };
      const neighbours = adjacency.get(frame.node) ?? [];
      if (frame.index >= neighbours.length) {
        colour.set(frame.node, BLACK);
        stack.pop();
        path.pop();
        continue;
      }

      const next = neighbours[frame.index] as string;
      frame.index += 1;
      const state = colour.get(next) ?? WHITE;
      if (state === GREY) {
        // `next` is on the current path: the cycle is the tail of the path from
        // the first occurrence of `next`, closed by `next` itself.
        const start = path.indexOf(next);
        return [...path.slice(start), next];
      }
      if (state === WHITE) {
        colour.set(next, GREY);
        path.push(next);
        stack.push({ node: next, index: 0 });
      }
    }
  }
  return null;
}

/**
 * Throw if the graph has a cycle.
 *
 * Separate from `findCycle` because the callers differ: a validator wants the
 * exception with its readable path, while a UI wants to render the path.
 */
export function assertAcyclic(edges: readonly DependencyEdge[]): void {
  const cycle = findCycle(edges);
  if (cycle !== null) {
    throw new DependencyCycleError(cycle);
  }
}

/**
 * Transitive prerequisites of an order, nearest first, cycle-safe.
 *
 * 邻接表在循环外建一次。`prerequisitesOf` 每次调用都会 `normaliseEdges`
 * （含排序），而这里是逐节点 BFS —— 放在循环里就是 `O(V · E log E)`，一张
 * 稍大的依赖图会明显变慢。边集在本次调用内不变，建一次就够。
 *
 * `seen` **不**预置 `orderId`：含环时把起点本身也列进结果，是这个函数的
 * 既定语义（`RP-W03` 的「stays cycle-safe in the transitive walk」把
 * `["b", "a"]` 写成了预期）。改掉它会静默改变对外行为。
 */
export function transitivePrerequisites(edges: readonly DependencyEdge[], orderId: string): string[] {
  const adjacency = new Map<string, string[]>();
  for (const edge of normaliseEdges(edges)) {
    const list = adjacency.get(edge.orderId) ?? [];
    list.push(edge.dependsOnId);
    adjacency.set(edge.orderId, list);
  }

  const seen = new Set<string>();
  const queue = [...(adjacency.get(orderId) ?? [])];
  const result: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    result.push(current);
    queue.push(...(adjacency.get(current) ?? []));
  }
  return result;
}

/**
 * The readiness verdict for one order.
 *
 * Every reason is reported, not just the first: a dispatcher asking "why can't
 * this start?" should get the whole list, otherwise the order appears to become
 * blocked again each time one prerequisite is fixed.
 *
 * Order of reasons is stable — declarations in the order they were given, then
 * artefacts in the order declared — so the API response does not churn between
 * two identical calls.
 */
export function dependencyStatus(
  dependencies: readonly DependencyDecl[],
  actual: readonly DependencyActual[],
): DependencyStatus {
  const known = new Map<string, DependencyActual>();
  for (const entry of actual) {
    known.set(entry.workOrderId, entry);
  }

  const missing: DependencyReason[] = [];
  const unverified: DependencyReason[] = [];

  for (const dependency of dependencies) {
    const record = known.get(dependency.workOrderId);
    if (record === undefined) {
      missing.push({
        workOrderId: dependency.workOrderId,
        kind: "missing",
        code: "not-found",
        message: `前置工单 ${dependency.workOrderId} 不存在或不在本项目`,
      });
      continue;
    }
    if (!SATISFIED_STATES.includes(record.state)) {
      missing.push({
        workOrderId: dependency.workOrderId,
        kind: "missing",
        code: "not-done",
        message: `前置工单尚未完成（当前状态 ${record.state}）`,
      });
      continue;
    }

    // The predecessor is done. Anything it was required to produce must exist
    // *and* be verified: an artefact with no verification is a claim, and the
    // dependent order would be built on top of an unproven claim.
    const artifacts = record.artifacts ?? [];
    for (const required of dependency.requiredArtifacts ?? []) {
      const found = artifacts.find((artifact) => artifact.name === required);
      if (found === undefined) {
        unverified.push({
          workOrderId: dependency.workOrderId,
          kind: "unverified",
          code: "artifact-absent",
          artifact: required,
          message: `前置工单没有产出所需的制品：${required}`,
        });
        continue;
      }
      if (found.verified !== true) {
        unverified.push({
          workOrderId: dependency.workOrderId,
          kind: "unverified",
          code: "artifact-unverified",
          artifact: required,
          message: `制品 ${required} 尚未验证`,
        });
      }
    }
  }

  // A missing predecessor makes the artefact questions moot: they may not exist
  // yet, and reporting both at once would suggest two independent problems.
  if (missing.length > 0) {
    return { status: "missing", reasons: missing };
  }
  if (unverified.length > 0) {
    return { status: "unverified", reasons: unverified };
  }
  return { status: "ready", reasons: [] };
}

/** A single boolean view for callers that only gate on it. */
export function isReady(status: DependencyStatus): boolean {
  return status.status === "ready";
}
