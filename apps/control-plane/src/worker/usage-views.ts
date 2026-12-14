import {
  bucketize,
  dayStarts,
  effectivePeriodStart,
  HOUR_MS,
  type ResetCycle,
  startOfHour,
  type UsagePoint,
  userStatus,
} from "@airnode/domain";
import type { UsageEntry } from "@airnode/protocol";
import { and, asc, eq, gte, inArray, lt, type SQL, sql } from "drizzle-orm";
import { certificateJob } from "./certificates.ts";
import { NEAR_EXPIRY_MS, NEAR_QUOTA_RATIO } from "./constants.ts";
import { getDb, schema } from "./db/index.ts";
import { nodeConnection, reachableNodeIds } from "./desired-state.ts";
import { nodeTrafficColumns, nodeTrafficViews } from "./node-traffic.ts";
import { readSettings } from "./settings.ts";
import { chunks, usageOf } from "./usage.ts";

/** 趋势的范围：最近 24 小时（按小时）或最近 30 天（按实例时区的自然日） */
export const TREND_RANGES = ["24h", "30d"] as const;
export type TrendRange = (typeof TREND_RANGES)[number];

/** 趋势的对象：某个用户、某个节点，或整个实例 */
export type TrendScope = { userId?: string; nodeId?: string };

/**
 * 最近这么多个自然日从小时汇总读取，更早的从日汇总读取：
 * 每日 Cron 会重算“昨天”与“前天”，所以前天之前的日汇总一定已经完整；今天与昨天可能还没有汇总。
 */
const RECENT_DAYS_FROM_HOURLY = 3;

function scopeFilters(t: typeof schema.usageHourly | typeof schema.usageDaily, scope: TrendScope): SQL[] {
  return [...(scope.userId ? [eq(t.userId, scope.userId)] : []), ...(scope.nodeId ? [eq(t.nodeId, scope.nodeId)] : [])];
}

async function hourlyPoints(d1: D1Database, scope: TrendScope, from: number, to: number): Promise<UsagePoint[]> {
  const t = schema.usageHourly;
  const rows = await getDb(d1)
    .select({ at: t.hour, raw: sql<number>`sum(${t.rawBytes})`, billed: sql<number>`sum(${t.billedBytes})` })
    .from(t)
    .where(and(gte(t.hour, from), lt(t.hour, to), ...scopeFilters(t, scope)))
    .groupBy(t.hour)
    .orderBy(asc(t.hour));
  return rows.map((r) => ({ at: r.at, rawBytes: Number(r.raw), billedBytes: Number(r.billed) }));
}

async function dailyPoints(d1: D1Database, scope: TrendScope, from: number, to: number): Promise<UsagePoint[]> {
  const t = schema.usageDaily;
  const rows = await getDb(d1)
    .select({ at: t.day, raw: sql<number>`sum(${t.rawBytes})`, billed: sql<number>`sum(${t.billedBytes})` })
    .from(t)
    .where(and(gte(t.day, from), lt(t.day, to), ...scopeFilters(t, scope)))
    .groupBy(t.day)
    .orderBy(asc(t.day));
  return rows.map((r) => ({ at: r.at, rawBytes: Number(r.raw), billedBytes: Number(r.billed) }));
}

/** 每小时一个点，覆盖 now 所在小时及之前的 hours − 1 个小时 */
export async function hourlySeries(d1: D1Database, scope: TrendScope, hours: number, now: number) {
  const end = startOfHour(now) + HOUR_MS;
  const buckets = Array.from({ length: hours }, (_, i) => end - (hours - i) * HOUR_MS);
  return bucketize(await hourlyPoints(d1, scope, buckets[0]!, end), buckets);
}

/** 每个自然日一个点，覆盖 [from 所在日, now 所在日] */
export async function dailySeries(d1: D1Database, scope: TrendScope, from: number, now: number, timezone: string) {
  const days = dayStarts(from, now, timezone);
  if (days.length === 0) return [];
  const split = days[Math.max(0, days.length - RECENT_DAYS_FROM_HOURLY)]!;
  const [old, recent] = await Promise.all([
    split > days[0]! ? dailyPoints(d1, scope, days[0]!, split) : Promise.resolve([]),
    hourlyPoints(d1, scope, split, now + HOUR_MS),
  ]);
  return bucketize([...old, ...recent], days);
}

/** 返回实例时区：按日的点是该时区的 00:00，前端须按它显示日期 */
export async function trend(d1: D1Database, scope: TrendScope, range: TrendRange, now = Date.now()) {
  const { timezone } = await readSettings(d1);
  const points =
    range === "24h"
      ? await hourlySeries(d1, scope, 24, now)
      : await dailySeries(d1, scope, now - 29 * 86_400_000, now, timezone);
  return { timezone, points };
}

/** 门户与用户详情：本周期每天的已用流量（最多最近 92 天） */
export async function periodSeries(
  d1: D1Database,
  userId: string,
  periodStart: number,
  timezone: string,
  now = Date.now(),
) {
  return dailySeries(d1, { userId }, Math.max(periodStart, now - 91 * 86_400_000), now, timezone);
}

export type OverviewNodeIssue = "offline" | "over_cap" | "apply_failed" | "cert_failed" | "pending";

export type OverviewAttentionNode = {
  id: string;
  name: string;
  issues: OverviewNodeIssue[];
};

const ISSUE_SEVERITY: Record<OverviewNodeIssue, number> = {
  apply_failed: 5,
  cert_failed: 4,
  over_cap: 3,
  offline: 2,
  pending: 1,
};

/** 管理界面总览（M3）：节点在线数、今日流量、即将超额与到期的用户、需关注的异常节点 */
export async function overview(env: Env, now = Date.now()) {
  const db = getDb(env.DB);
  const [nodes, users, settings] = await Promise.all([
    db
      .select({
        ...nodeTrafficColumns,
        name: schema.node.name,
        agentPublicKey: schema.node.agentPublicKey,
        agentVersion: schema.node.agentVersion,
        certificateJobId: schema.node.certificateJobId,
      })
      .from(schema.node)
      .orderBy(asc(schema.node.createdAt)),
    db.select().from(schema.user),
    readSettings(env.DB),
  ]);
  const enrolled = nodes.filter((n) => n.agentPublicKey !== null);
  const [liveInfos, trafficViews, certJobs, usage, days] = await Promise.all([
    Promise.all(
      enrolled.map(
        async (n) =>
          [
            n.id,
            await nodeConnection(env, n.id)
              .info()
              .catch(() => null),
          ] as const,
      ),
    ),
    nodeTrafficViews(env.DB, enrolled, settings.timezone, now),
    Promise.all(
      nodes
        .filter((n) => n.certificateJobId)
        .map(async (n) => [n.id, await certificateJob(env, n.certificateJobId).catch(() => null)] as const),
    ),
    usageOf(env.DB, users, settings.timezone, now),
    dailySeries(env.DB, {}, now, now, settings.timezone),
  ]);
  const liveById = new Map(liveInfos);
  const certJobById = new Map(certJobs);
  const onlineCount = enrolled.filter((n) => liveById.get(n.id)?.online === true).length;

  const attentionNodes: OverviewAttentionNode[] = [];
  const onlineNodeVersions: Array<{ id: string; name: string; agentVersion: string | null }> = [];
  for (const n of nodes) {
    const issues: OverviewNodeIssue[] = [];
    if (n.agentPublicKey === null) {
      issues.push("pending");
    } else {
      const info = liveById.get(n.id);
      const traffic = trafficViews.get(n.id);
      if (!info?.online) {
        issues.push("offline");
      } else {
        onlineNodeVersions.push({ id: n.id, name: n.name, agentVersion: n.agentVersion });
      }
      if (traffic?.overCap) issues.push("over_cap");
      if (info?.lastAck && !info.lastAck.ok) issues.push("apply_failed");
      if (certJobById.get(n.id)?.status === "errored") issues.push("cert_failed");
    }
    if (issues.length > 0) {
      attentionNodes.push({ id: n.id, name: n.name, issues });
    }
  }
  attentionNodes.sort((a, b) => {
    const sa = Math.max(...a.issues.map((i) => ISSUE_SEVERITY[i]));
    const sb = Math.max(...b.issues.map((i) => ISSUE_SEVERITY[i]));
    return sb - sa;
  });

  const view = users.map((u) => {
    const usageBytes = usage.get(u.id) ?? 0;
    const expiresAt = u.expiresAt?.getTime() ?? null;
    const status = userStatus({ disabled: u.disabled, expiresAt, quotaBytes: u.quotaBytes, usageBytes }, now);
    return { id: u.id, name: u.name, status, usageBytes, quotaBytes: u.quotaBytes, expiresAt };
  });
  const active = view.filter((u) => u.status === "active");
  return {
    nodes: { total: nodes.length, enrolled: enrolled.length, online: onlineCount },
    users: { total: users.length, active: active.length },
    today: days.at(-1) ?? { at: now, rawBytes: 0, billedBytes: 0 },
    nearQuota: active
      .filter((u) => u.quotaBytes !== null && u.usageBytes >= u.quotaBytes * NEAR_QUOTA_RATIO)
      .sort((a, b) => b.usageBytes / b.quotaBytes! - a.usageBytes / a.quotaBytes!),
    nearExpiry: active
      .filter((u) => u.expiresAt !== null && u.expiresAt - now <= NEAR_EXPIRY_MS)
      .sort((a, b) => a.expiresAt! - b.expiresAt!),
    attentionNodes,
    onlineNodeVersions,
  };
}

export type UserNodeLive = {
  id: string;
  name: string;
  online: boolean;
  /** 在线 IP 数；节点离线或尚未收到状态上报时为 null */
  onlineIps: number | null;
  /** 当前在该节点上处于在线 IP 上限冷却暂停的摘要（读 DO status，不落 D1） */
  ipLimitCooldown: { until: number; activeIps: number; limit: number } | null;
  /** 未落库的计费流量（按节点当前倍率折算）；无法获取时为 null */
  liveBytes: number | null;
};

/** 本周期内未落库的原始流量 */
export function pendingRaw(entries: readonly UsageEntry[], periodStart: number): number {
  return entries.filter((e) => e.periodStart === periodStart).reduce((s, e) => s + e.rawUp + e.rawDown, 0);
}

/**
 * 管理员查看用户详情时按需拉取（architecture §6 request_live_usage）：
 * 每个可达节点上未落库的实时增量与在线 IP 数。只给管理员使用——合并为单次 DO RPC，每个节点仅消耗 1 个 DO 请求。
 */
export async function userLive(
  env: Env,
  user: { id: string; resetCycle: ResetCycle; periodAnchor: Date; usageResetAt?: Date | null },
  now = Date.now(),
) {
  const { timezone } = await readSettings(env.DB);
  const periodStart = effectivePeriodStart(
    user.resetCycle,
    user.periodAnchor.getTime(),
    now,
    timezone,
    user.usageResetAt?.getTime() ?? null,
  );
  const ids = [...(await reachableNodeIds(env.DB, [user.id]))];
  if (ids.length === 0) return { nodes: [] as UserNodeLive[], liveBytes: 0 };
  const nodes = (
    await Promise.all(
      chunks(ids, 90).map((part) =>
        getDb(env.DB)
          .select({ id: schema.node.id, name: schema.node.name, multiplier: schema.node.trafficMultiplier })
          .from(schema.node)
          .where(inArray(schema.node.id, part)),
      ),
    )
  )
    .flat()
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const result = await Promise.all(
    nodes.map(async (n): Promise<UserNodeLive> => {
      const res = await nodeConnection(env, n.id)
        .infoWithLiveUsage([user.id])
        .catch(() => null);
      const info = res?.info ?? null;
      const entries = res?.live ?? null;
      const online = info?.online ?? false;
      const status = online ? (info?.status ?? null) : null;
      const cooldown = status
        ? (status.ipLimitedUsers?.find((x) => x.userId === user.id && x.until > now) ?? null)
        : null;
      return {
        id: n.id,
        name: n.name,
        online,
        onlineIps: status ? (status.onlineIps?.[user.id] ?? 0) : null,
        ipLimitCooldown: cooldown
          ? { until: cooldown.until, activeIps: cooldown.activeIps, limit: cooldown.limit }
          : null,
        liveBytes: entries ? Math.round(pendingRaw(entries, periodStart) * n.multiplier) : null,
      };
    }),
  );
  return { nodes: result, liveBytes: result.reduce((s, n) => s + (n.liveBytes ?? 0), 0) };
}
