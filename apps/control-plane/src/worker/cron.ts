import { currentPeriod, effectivePeriodStart, startOfDayAt, ulidMin, userStatus } from "@airnode/domain";
import { isNotNull, lt } from "drizzle-orm";
import { getDb, schema } from "./db/index.ts";
import { reconcileCertificates } from "./certificates.ts";
import { enrolledNodeIds, pushDesiredState, reachableNodeIds } from "./desired-state.ts";
import { availabilityEvent, type DomainEvent, writeEvents } from "./events.ts";
import { readSettings } from "./settings.ts";
import { capEvent, nodePeriod, nodeTrafficColumns, nodeTrafficViews } from "./node-traffic.ts";
import { publishEvents, retryNotifications } from "./notifications.ts";
import { billedByPeriod } from "./usage.ts";

export const CRON_EVERY_5_MIN = "*/5 * * * *";
export const CRON_DAILY = "0 3 * * *";

const WINDOW_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** 小时数据与领域事件保留期（90 天） */
export const HOURLY_RETENTION_MS = 90 * DAY_MS;
export const EVENTS_RETENTION_MS = 90 * DAY_MS;

/** Cron 入口 */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  switch (controller.cron) {
    case CRON_EVERY_5_MIN:
      // 先完成周期切换与节点超限解除（可能写入领域事件入队），再执行通知聚合与重试投递
      await Promise.all([
        checkTransitions(env, controller.scheduledTime),
        checkNodePeriods(env, controller.scheduledTime),
      ]);
      await retryNotifications(env);
      return;
    case CRON_DAILY: {
      const nodes = await enrolledNodeIds(env.DB);
      await Promise.all([
        // 兜底收敛：任何遗漏的变化都会在这里下发（DO 只在内容变化时推送）
        pushDesiredState(env, nodes),
        // DNS 记录与证书续期（剩余不足 30 天）
        reconcileCertificates(env, nodes),
        rollupDaily(env.DB, Date.now()),
        pruneStaleRecords(env.DB, Date.now()),
      ]);
      return;
    }
    default:
      console.warn("unknown cron", controller.cron);
  }
}

/**
 * 周期切换与到期检查（architecture §5.1、§5.2）：只看时刻落在 (windowEnd − 5 分钟, windowEnd] 的用户，
 * 重新下发他们可达节点的期望状态，并写入“用户变为不可用 / 用户恢复”事件。
 * 用户状态不存储（ADR-0003）：变化由“这个时刻之前”与“现在”的推导结果比较得出。
 * 1 分钟内生效由 Agent 本地按 expiresAt 移除保证（ADR-0004），这里负责让控制面收敛。
 */
export async function checkTransitions(env: Env, windowEnd: number) {
  const windowStart = windowEnd - WINDOW_MS;
  const inWindow = (t: number | null) => t !== null && t > windowStart && t <= windowEnd;
  const [users, settings] = await Promise.all([getDb(env.DB).select().from(schema.user), readSettings(env.DB)]);
  type Candidate = { user: (typeof users)[number]; at: number; before: number; after: number };
  const candidates: Candidate[] = [];
  for (const u of users) {
    const anchor = u.periodAnchor.getTime();
    const resetAt = u.usageResetAt?.getTime() ?? null;
    const period = currentPeriod(u.resetCycle, anchor, windowEnd, settings.timezone);
    const expiresAt = u.expiresAt?.getTime() ?? null;
    const periodChanged = inWindow(period.start);
    const expiredInWindow = inWindow(expiresAt);
    if (periodChanged || expiredInWindow) {
      const at =
        periodChanged && expiredInWindow
          ? Math.min(period.start, expiresAt!)
          : periodChanged
            ? period.start
            : expiresAt!;
      const before = periodChanged
        ? effectivePeriodStart(
            u.resetCycle,
            anchor,
            period.start - 1,
            settings.timezone,
            resetAt !== null && resetAt < period.start ? resetAt : null,
          )
        : effectivePeriodStart(u.resetCycle, anchor, windowEnd, settings.timezone, resetAt);
      const after = effectivePeriodStart(u.resetCycle, anchor, windowEnd, settings.timezone, resetAt);
      candidates.push({ user: u, at, before, after });
    }
  }
  if (candidates.length === 0) return;
  const billed = await billedByPeriod(
    env.DB,
    candidates.flatMap((c) => [
      { userId: c.user.id, periodStart: c.before },
      { userId: c.user.id, periodStart: c.after },
    ]),
  );
  const usage = (userId: string, periodStart: number) => billed.get(`${userId}|${periodStart}`) ?? 0;
  const events: DomainEvent[] = [];
  for (const c of candidates) {
    const u = c.user;
    const base = { disabled: u.disabled, expiresAt: u.expiresAt?.getTime() ?? null, quotaBytes: u.quotaBytes };
    const event = availabilityEvent(
      u.id,
      userStatus({ ...base, usageBytes: usage(u.id, c.before) }, c.at - 1),
      userStatus({ ...base, usageBytes: usage(u.id, c.after) }, windowEnd),
    );
    if (event) events.push(event);
  }
  const nodes = await reachableNodeIds(
    env.DB,
    candidates.map((c) => c.user.id),
  );
  await Promise.all([pushDesiredState(env, nodes), writeEvents(env.DB, events)]);
}

/**
 * 节点的周期切换（ADR-0007）：节点重置周期的起点落在 (windowEnd − 5 分钟, windowEnd] 的节点，
 * 下发新的周期起止（Agent 已在本地按 periodEnd 清零），并在上一个周期超限时记录“节点超限解除”。
 */
export async function checkNodePeriods(env: Env, windowEnd: number) {
  const windowStart = windowEnd - WINDOW_MS;
  const [nodes, settings] = await Promise.all([
    getDb(env.DB).select(nodeTrafficColumns).from(schema.node).where(isNotNull(schema.node.agentPublicKey)),
    readSettings(env.DB),
  ]);
  const candidates = nodes.filter((n) => {
    const start = nodePeriod(n, windowEnd, settings.timezone).start;
    return start > windowStart && start <= windowEnd;
  });
  if (candidates.length === 0) return;
  const events: DomainEvent[] = [];
  const capped = candidates.filter((n) => n.trafficCapBytes !== null);
  if (capped.length > 0) {
    const after = await nodeTrafficViews(env.DB, capped, settings.timezone, windowEnd);
    // 按新周期起点分组批量查询旧周期状态，避免逐节点 N+1 查询
    const byStart = new Map<number, typeof capped>();
    for (const n of capped) {
      const start = after.get(n.id)!.period.start;
      const group = byStart.get(start) ?? [];
      group.push(n);
      byStart.set(start, group);
    }
    const beforeGroups = await Promise.all(
      [...byStart.entries()].map(([start, group]) => nodeTrafficViews(env.DB, group, settings.timezone, start - 1)),
    );
    const before = new Map(beforeGroups.flatMap((m) => [...m.entries()]));
    for (const n of capped) {
      const event = capEvent(n.id, before.get(n.id)!.overCap, after.get(n.id)!.overCap);
      if (event) events.push(event);
    }
  }
  await Promise.all([
    pushDesiredState(
      env,
      candidates.map((n) => n.id),
    ),
    publishEvents(env, events),
  ]);
}

/**
 * 小时汇总折叠为日汇总（实例时区的自然日）：重算最近两个完整的自然日，结果覆盖写入，可重复执行。
 */
export async function rollupDaily(d1: D1Database, now: number) {
  const { timezone } = await readSettings(d1);
  const today = startOfDayAt(now, timezone);
  const yesterday = startOfDayAt(today - 1, timezone);
  const before = startOfDayAt(yesterday - 1, timezone);
  const fold = d1.prepare(`
    INSERT INTO usage_daily (day, user_id, node_id, raw_bytes, billed_bytes)
    SELECT ?1, user_id, node_id, sum(raw_bytes), sum(billed_bytes)
    FROM usage_hourly WHERE hour >= ?1 AND hour < ?2
    GROUP BY user_id, node_id
    ON CONFLICT (day, user_id, node_id) DO UPDATE
    SET raw_bytes = excluded.raw_bytes, billed_bytes = excluded.billed_bytes`);
  await d1.batch([fold.bind(before, yesterday), fold.bind(yesterday, today)]);
}

/** 清理超过保留期的小时数据 */
export async function pruneHourly(d1: D1Database, now: number) {
  await getDb(d1)
    .delete(schema.usageHourly)
    .where(lt(schema.usageHourly.hour, now - HOURLY_RETENTION_MS));
}

/** 每日清理：超过 90 天的小时流量与领域事件，以及已过期的会话、接入令牌与挑战记录 */
export async function pruneStaleRecords(d1: D1Database, now: number) {
  const db = getDb(d1);
  const cutoff = new Date(now);
  await db.batch([
    db.delete(schema.usageHourly).where(lt(schema.usageHourly.hour, now - HOURLY_RETENTION_MS)),
    db.delete(schema.events).where(lt(schema.events.id, ulidMin(now - EVENTS_RETENTION_MS))),
    db.delete(schema.session).where(lt(schema.session.expiresAt, cutoff)),
    db.delete(schema.enrollmentToken).where(lt(schema.enrollmentToken.expiresAt, cutoff)),
    db.delete(schema.authChallenge).where(lt(schema.authChallenge.expiresAt, cutoff)),
  ]);
}
