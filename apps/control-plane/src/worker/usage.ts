import {
  applyFlush,
  effectivePeriodStart,
  type ResetCycle,
  remainingBucket,
  startOfHour,
  type UsageCounter,
  userStatus,
} from "@airnode/domain";
import type { UsageEntry, UsageFlushAckMessage, UsageFlushMessage } from "@airnode/protocol";
import { ulid } from "@airnode/domain";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "./db/index.ts";
import { availabilityEvent, type DomainEvent, writeEvents } from "./events.ts";
import { readSettings } from "./settings.ts";

/** D1 单条语句最多 100 个绑定参数 */
const ID_CHUNK = 90;
const PAIR_CHUNK = 45;

export function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const pairKey = (userId: string, periodStart: number) => `${userId}|${periodStart}`;

type PeriodPair = { userId: string; periodStart: number };

/** (userId, periodStart) IN (VALUES …) */
function pairsIn(pairs: readonly PeriodPair[]) {
  const t = schema.usagePeriod;
  return sql`(${t.userId}, ${t.periodStart}) IN (VALUES ${sql.join(
    pairs.map((p) => sql`(${p.userId}, ${p.periodStart})`),
    sql`, `,
  )})`;
}

/** 各 (用户, 周期) 在所有节点上的计费流量之和 */
export async function billedByPeriod(d1: D1Database, pairs: readonly PeriodPair[]): Promise<Map<string, number>> {
  const db = getDb(d1);
  const t = schema.usagePeriod;
  const result = new Map<string, number>();
  const unique = [...new Map(pairs.map((p) => [pairKey(p.userId, p.periodStart), p])).values()];
  const rows = await Promise.all(
    chunks(unique, PAIR_CHUNK).map((part) =>
      db
        .select({ userId: t.userId, periodStart: t.periodStart, billed: sql<number>`sum(${t.billedBytes})` })
        .from(t)
        .where(pairsIn(part))
        .groupBy(t.userId, t.periodStart),
    ),
  );
  for (const r of rows.flat()) result.set(pairKey(r.userId, r.periodStart), Number(r.billed));
  return result;
}

export type UsageSubject = { id: string; resetCycle: ResetCycle; periodAnchor: Date; usageResetAt?: Date | null };

/** 用户在 now 所在有效重置周期内的已用流量（字节）= Σ usage_period.billedBytes（同一 periodStart） */
export async function usageOf(
  d1: D1Database,
  users: readonly UsageSubject[],
  timezone: string,
  now = Date.now(),
): Promise<Map<string, number>> {
  const pairs = users.map((u) => ({
    userId: u.id,
    periodStart: effectivePeriodStart(
      u.resetCycle,
      u.periodAnchor.getTime(),
      now,
      timezone,
      u.usageResetAt?.getTime() ?? null,
    ),
  }));
  const billed = await billedByPeriod(d1, pairs);
  return new Map(pairs.map((p) => [p.userId, billed.get(pairKey(p.userId, p.periodStart)) ?? 0]));
}

/** 同一条落库中重复的 (用户, 周期) 取各方向的最大累计值 */
function dedupe(entries: readonly UsageEntry[]): UsageEntry[] {
  const map = new Map<string, UsageEntry>();
  for (const e of entries) {
    const key = pairKey(e.userId, e.periodStart);
    const prev = map.get(key);
    map.set(key, prev ? { ...e, rawUp: Math.max(prev.rawUp, e.rawUp), rawDown: Math.max(prev.rawDown, e.rawDown) } : e);
  }
  return [...map.values()];
}

export type FlushOutcome = {
  ack: UsageFlushAckMessage;
  /** 可用性变化或剩余配额跨档、需要重新下发期望状态的用户 */
  notifyUserIds: string[];
};

/**
 * 处理一次落库（architecture §7.2）：按纪元判定增量，按当前流量倍率累加计费流量，
 * 在一个 D1 batch 中写入 usage_period 与 usage_hourly；之后重新推导受影响用户的状态。
 * 调用方（NodeConnection DO）须串行调用：usage_period 中 nodeId 相同的行只由这一个 DO 写入。
 */
export async function recordUsageFlush(
  d1: D1Database,
  nodeId: string,
  msg: UsageFlushMessage,
  now = Date.now(),
): Promise<FlushOutcome> {
  const db = getDb(d1);
  const entries = dedupe(msg.entries);
  const ack: UsageFlushAckMessage = { type: "usage_flush_ack", id: ulid(), ledgerEpoch: msg.ledgerEpoch, entries };
  if (entries.length === 0) return { ack, notifyUserIds: [] };

  const userIds = [...new Set(entries.map((e) => e.userId))];
  const t = schema.usagePeriod;
  const [node, settings, users, existing] = await Promise.all([
    db.select({ multiplier: schema.node.trafficMultiplier }).from(schema.node).where(eq(schema.node.id, nodeId)).get(),
    readSettings(d1),
    Promise.all(
      chunks(userIds, ID_CHUNK).map((part) => db.select().from(schema.user).where(inArray(schema.user.id, part))),
    ).then((r) => new Map(r.flat().map((u) => [u.id, u]))),
    Promise.all(
      chunks(entries, PAIR_CHUNK).map((part) =>
        db
          .select()
          .from(t)
          .where(and(eq(t.nodeId, nodeId), pairsIn(part))),
      ),
    ).then((r) => new Map(r.flat().map((row) => [pairKey(row.userId, row.periodStart), row]))),
  ]);
  // 节点已删除：不再记账，但仍回执，让 Agent 不再重发
  if (!node) return { ack, notifyUserIds: [] };

  const hour = startOfHour(now);
  const statements = [];
  /** 每个用户在当前周期新增的计费流量 */
  const currentDelta = new Map<string, number>();
  for (const e of entries) {
    const user = users.get(e.userId);
    if (!user) continue; // 用户已删除
    const prev = existing.get(pairKey(e.userId, e.periodStart));
    const prevCounter: UsageCounter | null = prev
      ? { ledgerEpoch: prev.ledgerEpoch, rawUp: prev.rawUp, rawDown: prev.rawDown, billedBytes: prev.billedBytes }
      : null;
    const res = applyFlush(prevCounter, { ledgerEpoch: msg.ledgerEpoch, ...e }, node.multiplier);
    if (!res) continue;
    statements.push(
      db
        .insert(t)
        .values({ userId: e.userId, nodeId, periodStart: e.periodStart, ...res.counter })
        .onConflictDoUpdate({ target: [t.userId, t.periodStart, t.nodeId], set: res.counter }),
    );
    if (res.rawDelta > 0) {
      const h = schema.usageHourly;
      statements.push(
        db
          .insert(h)
          .values({ hour, userId: e.userId, nodeId, rawBytes: res.rawDelta, billedBytes: res.billedDelta })
          .onConflictDoUpdate({
            target: [h.hour, h.userId, h.nodeId],
            set: {
              rawBytes: sql`${h.rawBytes} + excluded.raw_bytes`,
              billedBytes: sql`${h.billedBytes} + excluded.billed_bytes`,
            },
          }),
      );
    }
    const currentStart = effectivePeriodStart(
      user.resetCycle,
      user.periodAnchor.getTime(),
      now,
      settings.timezone,
      user.usageResetAt?.getTime() ?? null,
    );
    if (currentStart === e.periodStart && res.billedDelta > 0) {
      currentDelta.set(e.userId, (currentDelta.get(e.userId) ?? 0) + res.billedDelta);
    }
  }
  for (const part of chunks(statements, 100)) {
    const [first, ...rest] = part;
    await db.batch([first!, ...rest]);
  }

  // 重新推导：只有有配额的用户会因流量增长改变状态或阈值
  const quotaUsers = [...currentDelta.keys()].map((id) => users.get(id)!).filter((u) => u.quotaBytes !== null);
  if (quotaUsers.length === 0) return { ack, notifyUserIds: [] };
  // 提交后再读：其他节点并发的落库也计入 after，保证跨过配额的那次落库一定能发现
  const after = await usageOf(d1, quotaUsers, settings.timezone, now);
  const notify: string[] = [];
  const events: DomainEvent[] = [];
  for (const u of quotaUsers) {
    const usageAfter = after.get(u.id) ?? 0;
    const usageBefore = usageAfter - currentDelta.get(u.id)!;
    const base = { disabled: u.disabled, expiresAt: u.expiresAt?.getTime() ?? null, quotaBytes: u.quotaBytes };
    const event = availabilityEvent(
      u.id,
      userStatus({ ...base, usageBytes: usageBefore }, now),
      userStatus({ ...base, usageBytes: usageAfter }, now),
    );
    if (event) events.push(event);
    const quota = u.quotaBytes!;
    if (event || remainingBucket(quota - usageBefore) !== remainingBucket(quota - usageAfter)) notify.push(u.id);
  }
  await writeEvents(d1, events);
  return { ack, notifyUserIds: notify };
}
