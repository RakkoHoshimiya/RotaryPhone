/**
 * 性能测量的造数：同一颗种子，同一批工单。
 *
 * 测量报告里最容易被质疑的一句话是「这组数字说明系统能扛住」。它对不对，取决于
 * 两次测量是不是**真的在测同一件事**——同样的功能数、同样的工单大小、同样的类型
 * 分布、同样的长标题。用随机造数就做不到这一点：第一次跑出来 842 条工单里有 300
 * 条超长描述，第二次只有 12 条，P95 差三倍，而代码一行没改。
 *
 * 所以这里把「造什么」和「怎么造」分开：
 *
 *   1. `planSeed()` 是纯函数。给定种子与条数，它吐出一份**内容固定**的计划：功能
 *      标题、工单标题、目标、范围、交付物、验收标准、类型与模式。不碰数据库，
 *      不需要时钟，同一输入永远同一输出（下文 `digest` 就是这个承诺的可核验形式）。
 *   2. `seedProject()` 只负责把这份计划写进去。它调的是产品自己的 `createWorkOrder`
 *      而不是裸 INSERT——造数绕过状态机，测出来的就不是系统的性能，而是表的性能。
 *
 * 为什么种子默认是 1000：RP-O04 的交付接口写的是「可重放 seed=1000 工单」。条数
 * 可以传别的值（小规模冒烟用 50），但默认值必须是工单里那一个，否则复现命令和
 * 工单对不上。
 *
 * 为什么不用 `Math.random()`：它不能被种子化。Node 没有内置的可种子随机数，这里
 * 用 mulberry32——32 位状态、一次乘加移位，够用且实现只有五行，读的人不必信任
 * 一个黑盒库。
 */
import { createHash, randomUUID } from "node:crypto";

import type { Principal } from "../../apps/api/src/auth/principal.ts";
import type { Pool } from "pg";

import { createFeature } from "../../apps/api/src/features/mutations.ts";
import { createProject } from "../../apps/api/src/projects/create.ts";
import { createWorkOrder, type WorkOrderType } from "../../apps/api/src/work-orders/draft.ts";

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 工单里点名的那颗种子。改它等于换了一套测量口径，报告里必须写出来。 */
export const DEFAULT_SEED = 1000;
/** 交付接口写死的规模。 */
export const DEFAULT_WORK_ORDERS = 1000;
/** 1000 条工单摊到 20 个功能上：50 条一个，接近真实功能的量级。 */
export const DEFAULT_FEATURES = 20;
/** 计划格式的版本。字段增删时改它，免得旧报告被当成同一口径。 */
export const SEED_SCHEMA = "rotaryphone.perf.seed.v1";

export const WORK_ORDER_TYPES: readonly WorkOrderType[] = ["design", "development", "test", "acceptance"];

/** 每 20 条里有一条人工单：读侧一视同仁，但分布里得有。 */
export const MANUAL_EVERY = 20;

/* ------------------------------------------------------------------ */
/* 可种子随机                                                          */
/* ------------------------------------------------------------------ */

/** mulberry32：32 位状态，`>>> 0` 保证各步都在无符号域内。 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* 计划                                                                */
/* ------------------------------------------------------------------ */

export interface SeededFeature {
  /** 计划里的序号，从 0 起。写库后功能真正的 id 不参与摘要。 */
  readonly index: number;
  readonly title: string;
  readonly summary: string;
  readonly ownerId: string;
}

export interface SeededWorkOrder {
  readonly index: number;
  /** 人类可读编号，写库后必须与 `work_orders.number` 一致。 */
  readonly number: number;
  readonly key: string;
  readonly type: WorkOrderType;
  readonly mode: "agent" | "manual";
  readonly featureIndex: number;
  readonly title: string;
  readonly goal: string;
  readonly scope: string;
  readonly deliverables: readonly string[];
  readonly criteria: readonly string[];
}

export interface SeedPlan {
  readonly schema: string;
  readonly seed: number;
  readonly features: readonly SeededFeature[];
  readonly workOrders: readonly SeededWorkOrder[];
  /** 计划内容的指纹：内容相同则相同，与写库的时间、id 无关。 */
  readonly digest: string;
}

export interface PlanSeedOptions {
  readonly seed?: number;
  readonly count?: number;
  readonly features?: number;
  /** 造数时用的所有者 id，会写进功能行；同一计划换人写库摘要不变。 */
  readonly ownerId?: string;
}

/**
 * 把种子摊成一份内容固定的计划。
 *
 * 句子里刻意放长短不一的文本：全用「标题 1」「标题 2」测出来的是常量字符串的
 * 查询耗时，而真正影响正文投影的是 markdown 渲染与字符串拼接。
 */
export function planSeed(options: PlanSeedOptions = {}): SeedPlan {
  const seed = options.seed ?? DEFAULT_SEED;
  const count = options.count ?? DEFAULT_WORK_ORDERS;
  const featureCount = options.features ?? DEFAULT_FEATURES;
  const ownerId = options.ownerId ?? "perf-owner@example.test";
  assertCount(count, "count");
  assertCount(featureCount, "features");

  const random = seededRandom(seed);
  const features: SeededFeature[] = [];
  for (let index = 0; index < featureCount; index += 1) {
    features.push({
      index,
      title: `性能样本功能 ${pad(index + 1, 2)} · ${pick(random, FEATURE_TOPICS)}`,
      summary: `压测用功能，覆盖 ${pick(random, FEATURE_TOPICS)} 相关的读取路径。`,
      ownerId,
    });
  }

  const workOrders: SeededWorkOrder[] = [];
  for (let index = 0; index < count; index += 1) {
    const number = index + 1;
    const type = WORK_ORDER_TYPES[index % WORK_ORDER_TYPES.length]!;
    const featureIndex = index % featureCount;
    const criterion = `AC-PERF-${pad(number, 4)}`;
    workOrders.push({
      index,
      number,
      key: `WO-${pad(number, 3)}`,
      type,
      mode: number % MANUAL_EVERY === 0 ? "manual" : "agent",
      featureIndex,
      title: `${TYPE_LABELS[type]} ${pad(number, 3)} · ${pick(random, ORDER_TOPICS)}`,
      goal: `让 ${pick(random, ORDER_TOPICS)} 在 ${pick(random, ORDER_TOPICS)} 上可用，并由 ${criterion} 判定。`,
      scope: [
        `apps/api/src/${pick(random, MODULES)}`,
        `apps/web/src/${pick(random, MODULES)}`,
        pick(random, MODULES) === "docs" ? "docs/" : `packages/domain/src/${pick(random, MODULES)}`,
      ].join("、"),
      deliverables: [`${criterion} 通过`, `${pick(random, ORDER_TOPICS)} 的说明文档`],
      criteria: [criterion, `${criterion}-NO-REGRESSION`],
    });
  }

  const featuresOut = features.map((row) => ({ ...row }));
  const ordersOut = workOrders.map((row) => ({ ...row, deliverables: [...row.deliverables], criteria: [...row.criteria] }));
  return { schema: SEED_SCHEMA, seed, features: featuresOut, workOrders: ordersOut, digest: seedDigest(featuresOut, ordersOut) };
}

const FEATURE_TOPICS = [
  "排期与容量",
  "需求评审",
  "任务包发布",
  "运行领取",
  "进度回写",
  "结单与复核",
  "独立验证",
  "集成与签署",
  "事件时间线",
  "成员与权限",
  "仓库基线",
  "执行实例",
];

const ORDER_TOPICS = ["工作日历", "容量上限", "乐观并发", "投影读", "重放保护", "裁剪策略", "候选提交", "断言覆盖"];

const MODULES = ["schedule", "documents", "packages", "dispatch", "reporting", "quality", "events", "docs"];

const TYPE_LABELS: Record<WorkOrderType, string> = {
  design: "设计单",
  development: "开发单",
  test: "测试单",
  acceptance: "验收单",
};

function pick(random: () => number, values: readonly string[]): string {
  const index = Math.floor(random() * values.length);
  return values[Math.min(index, values.length - 1)]!;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function assertCount(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${field} 必须是正整数，收到 ${String(value)}`);
}

/**
 * 计划内容的指纹。
 *
 * 只覆盖会进数据库的那些字段，且**不含 id 与时间**——它们是写库的产物，不是计划
 * 的一部分。两次跑出同一个指纹，就说明两次压的是同一批数据。
 */
export function seedDigest(features: readonly SeededFeature[], workOrders: readonly SeededWorkOrder[]): string {
  const payload = {
    schema: SEED_SCHEMA,
    features: features.map((row) => [row.index, row.title, row.summary]),
    workOrders: workOrders.map((row) => [
      row.number,
      row.key,
      row.type,
      row.mode,
      row.featureIndex,
      row.title,
      row.goal,
      row.scope,
      row.deliverables,
      row.criteria,
    ]),
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** 键排序的 JSON：对象字面量的书写顺序不该改变指纹。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/* ------------------------------------------------------------------ */
/* 写库                                                                */
/* ------------------------------------------------------------------ */

export interface SeedProjectOptions extends PlanSeedOptions {
  readonly pool: Pool;
  readonly principal: Principal;
  readonly slug?: string;
  readonly name?: string;
  readonly timeZone?: string;
  /** 命令行键前缀。两次用同一个库造数时必须换一个，否则命中幂等回执。 */
  readonly commandPrefix?: string;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export interface SeededProject {
  readonly projectId: string;
  readonly featureIds: readonly string[];
  readonly workOrderIds: readonly string[];
  readonly plan: SeedPlan;
  /** 写库实际花的时间；报告里要写它，否则「造数不影响测量」只是信念。 */
  readonly elapsedMs: number;
}

/**
 * 把计划写进数据库。
 *
 * 走 `createProject` / `createFeature` / `createWorkOrder` 三个产品入口而不是裸
 * INSERT：状态机、编号分配、事件追加都在里面，绕过去就等于同时绕过了被测对象的
 * 一半逻辑。代价是慢一些——1000 条大概几秒——这一点写在报告的「造数耗时」里，
 * 读的人自己判断它有没有污染下面的数字（测量阶段已经不再造数了）。
 */
export async function seedProject(options: SeedProjectOptions): Promise<SeededProject> {
  const started = Date.now();
  const newId = options.newId ?? (() => randomUUID());
  const now = options.now ?? (() => new Date());
  const commandPrefix = options.commandPrefix ?? `perf-${options.seed ?? DEFAULT_SEED}`;
  const plan = planSeed({ ...options, ownerId: options.principal.id });

  const project = await createProject(
    options.principal,
    { slug: options.slug ?? `perf-${plan.seed}`, name: options.name ?? `性能样本 ${plan.seed}`, timeZone: options.timeZone ?? "Asia/Shanghai" },
    { pool: options.pool, newId, now },
  );

  const featureIds: string[] = [];
  for (const feature of plan.features) {
    const created = await createFeature(
      { pool: options.pool, newId, now },
      options.principal,
      project.id,
      { title: feature.title, ownerId: options.principal.id, summary: feature.summary },
    );
    featureIds.push(created.id);
  }

  const workOrderIds: string[] = [];
  for (const order of plan.workOrders) {
    const featureId = featureIds[order.featureIndex];
    if (featureId === undefined) throw new Error(`计划里的功能序号 ${order.featureIndex} 不存在`);
    const created = await createWorkOrder(
      { pool: options.pool, newId, now },
      options.principal,
      project.id,
      {
        type: order.type,
        title: order.title,
        goal: order.goal,
        scope: order.scope,
        deliverables: [...order.deliverables],
        criteria: [...order.criteria],
        featureId,
        mode: order.mode,
        commandKey: `${commandPrefix}-order-${order.number}`,
      },
    );
    workOrderIds.push(created.id);
  }

  return { projectId: project.id, featureIds, workOrderIds, plan, elapsedMs: Date.now() - started };
}

/**
 * 写完之后复核一遍：条数、编号、类型分布是否与计划一致。
 *
 * 造数出错最坏的情况不是报错，而是**静默少了 200 条**——那样 P95 会好看得多，
 * 而没人会发现。所以测量前先量一次实物。
 */
export async function verifySeed(pool: Pool, seeded: SeededProject): Promise<SeedVerification> {
  const counts = await pool.query<{ features: string; work_orders: string; min_number: string | null; max_number: string | null }>(
    `SELECT (SELECT count(*)::text FROM features WHERE project_id = $1) AS features,
            (SELECT count(*)::text FROM work_orders WHERE project_id = $1) AS work_orders,
            (SELECT MIN(number)::text FROM work_orders WHERE project_id = $1) AS min_number,
            (SELECT MAX(number)::text FROM work_orders WHERE project_id = $1) AS max_number`,
    [seeded.projectId],
  );
  const row = counts.rows[0];
  const byType = await pool.query<{ type: string; count: string }>(
    "SELECT type, count(*)::text AS count FROM work_orders WHERE project_id = $1 GROUP BY type ORDER BY type",
    [seeded.projectId],
  );
  const actualTypes = Object.fromEntries(byType.rows.map((entry) => [entry.type, Number(entry.count)]));
  const expectedTypes = tally(seeded.plan.workOrders.map((order) => order.type));

  const problems: string[] = [];
  const featureCount = Number(row?.features ?? 0);
  const orderCount = Number(row?.work_orders ?? 0);
  if (featureCount !== seeded.plan.features.length) {
    problems.push(`功能数对不上：计划 ${seeded.plan.features.length}，库里 ${featureCount}`);
  }
  if (orderCount !== seeded.plan.workOrders.length) {
    problems.push(`工单数对不上：计划 ${seeded.plan.workOrders.length}，库里 ${orderCount}`);
  }
  if (Number(row?.min_number ?? 0) !== 1 || Number(row?.max_number ?? 0) !== seeded.plan.workOrders.length) {
    problems.push(`编号不连续：${row?.min_number}..${row?.max_number}`);
  }
  for (const [type, expected] of Object.entries(expectedTypes)) {
    if ((actualTypes[type] ?? 0) !== expected) {
      problems.push(`类型 ${type} 数量对不上：计划 ${expected}，库里 ${actualTypes[type] ?? 0}`);
    }
  }

  return { ok: problems.length === 0, featureCount, orderCount, byType: actualTypes, problems };
}

export interface SeedVerification {
  readonly ok: boolean;
  readonly featureCount: number;
  readonly orderCount: number;
  readonly byType: Readonly<Record<string, number>>;
  readonly problems: readonly string[];
}

function tally(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}
