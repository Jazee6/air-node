import {
  currentPeriod,
  isNodeNearCap,
  isNodeOverCap,
  type NodeTrafficDirection,
  nodeTrafficBytes,
  type Period,
  startOfDayAt,
} from "@airnode/domain";
import type { NodeTraffic, NodeTrafficReport } from "@airnode/protocol";
import { and, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, schema } from "./db/index.ts";
import type { DomainEvent } from "./events.ts";
import { chunks } from "./usage.ts";

type NodeRow = typeof schema.node.$inferSelect;

/** 计算节点周期所需的字段 */
export type NodeTrafficSubject = Pick<
  NodeRow,
  | "id"
  | "trafficCapBytes"
  | "trafficDirection"
  | "trafficResetCycle"
  | "trafficPeriodAnchor"
  | "trafficCalibration"
  | "createdAt"
>;

export const nodeTrafficColumns = {
  id: schema.node.id,
  trafficCapBytes: schema.node.trafficCapBytes,
  trafficDirection: schema.node.trafficDirection,
  trafficResetCycle: schema.node.trafficResetCycle,
  trafficPeriodAnchor: schema.node.trafficPeriodAnchor,
  trafficCalibration: schema.node.trafficCalibration,
  createdAt: schema.node.createdAt,
};

/** 节点在 now 所在的重置周期（实例时区） */
export function nodePeriod(node: NodeTrafficSubject, now: number, timezone: string): Period {
  const anchor = (node.trafficPeriodAnchor ?? node.createdAt).getTime();
  return currentPeriod(node.trafficResetCycle, anchor, now, timezone);
}

/** 下发给 Agent 的节点流量配置；校准只在属于当前周期时下发 */
export function desiredNodeTraffic(node: NodeTrafficSubject, now: number, timezone: string): NodeTraffic {
  const period = nodePeriod(node, now, timezone);
  const calibration = node.trafficCalibration;
  return {
    capBytes: node.trafficCapBytes,
    direction: node.trafficDirection,
    periodStart: period.start,
    periodEnd: period.end,
    ...(calibration && calibration.periodStart === period.start ? { calibration } : {}),
  };
}

export type NodeTrafficCounter = { rx: number; tx: number; offset: number };

export type NodeTrafficView = {
  period: Period;
  capBytes: number | null;
  direction: NodeTrafficDirection;
  /** 节点流量（本周期，按当前计费方向） */
  bytes: number;
  rx: number;
  tx: number;
  overCap: boolean;
  nearCap: boolean;
  /** 最近一次落库的时刻；本周期还没有数据时为 null */
  updatedAt: number | null;
};

export function trafficView(
  node: NodeTrafficSubject,
  counter: NodeTrafficCounter | null,
  period: Period,
  updatedAt: number | null,
): NodeTrafficView {
  const c = counter ?? { rx: 0, tx: 0, offset: 0 };
  const bytes = nodeTrafficBytes(c, node.trafficDirection);
  return {
    period,
    capBytes: node.trafficCapBytes,
    direction: node.trafficDirection,
    bytes,
    rx: c.rx,
    tx: c.tx,
    overCap: isNodeOverCap(node.trafficCapBytes, bytes),
    nearCap: isNodeNearCap(node.trafficCapBytes, bytes),
    updatedAt,
  };
}

/**
 * 各节点本周期的节点流量。只采用周期与控制面计算一致的记录：Agent 在本地换了周期而控制面
 * 尚未换（或反之）时，不同周期的数据不会被混用。
 */
export async function nodeTrafficViews(
  d1: D1Database,
  nodes: readonly NodeTrafficSubject[],
  timezone: string,
  now = Date.now(),
): Promise<Map<string, NodeTrafficView>> {
  const db = getDb(d1);
  const t = schema.nodeTrafficPeriod;
  const periods = new Map(nodes.map((n) => [n.id, nodePeriod(n, now, timezone)]));
  const rows = (
    await Promise.all(
      chunks(nodes, 45).map((part) =>
        part.length === 0
          ? []
          : db
              .select()
              .from(t)
              .where(
                sql`(${t.nodeId}, ${t.periodStart}) IN (VALUES ${sql.join(
                  part.map((n) => sql`(${n.id}, ${periods.get(n.id)!.start})`),
                  sql`, `,
                )})`,
              ),
      ),
    )
  ).flat();
  const byNode = new Map(rows.map((r) => [r.nodeId, r]));
  return new Map(
    nodes.map((n) => {
      const row = byNode.get(n.id);
      return [n.id, trafficView(n, row ?? null, periods.get(n.id)!, row?.updatedAt.getTime() ?? null)];
    }),
  );
}

/** 当前超限的节点（只看设置了上限的节点） */
export async function overCapNodeIds(
  d1: D1Database,
  timezone: string,
  now = Date.now(),
  nodeIds?: readonly string[],
): Promise<Set<string>> {
  const db = getDb(d1);
  const nodes = nodeIds
    ? (
        await Promise.all(
          chunks([...new Set(nodeIds)], 90).map((part) =>
            db
              .select(nodeTrafficColumns)
              .from(schema.node)
              .where(and(inArray(schema.node.id, part), isNotNull(schema.node.trafficCapBytes))),
          ),
        )
      ).flat()
    : await db.select(nodeTrafficColumns).from(schema.node).where(isNotNull(schema.node.trafficCapBytes));
  if (nodes.length === 0) return new Set();
  const views = await nodeTrafficViews(d1, nodes, timezone, now);
  return new Set([...views].filter(([, v]) => v.overCap).map(([id]) => id));
}

/** 节点超限状态在前后两次推导之间变化时对应的事件 */
export function capEvent(nodeId: string, before: boolean, after: boolean): DomainEvent | null {
  if (!before && after) return { type: "node.over_cap", payload: { nodeId } };
  if (before && !after) return { type: "node.cap_restored", payload: { nodeId } };
  return null;
}

// ---------------- 状态上报的落库（NodeConnection DO） ----------------

/** DO 中保存的上一次看到的累计值，用于计算按天统计的增量 */
export type TrafficSeen = { epoch: string; totalRx: number; totalTx: number };
/** DO 中尚未落库的增量：按 UTC 整点分桶 */
export type TrafficPending = Record<string, { rx: number; tx: number }>;
/** DO 中保存的最近一次落库：保存计数而不是节点流量，计费方向改变后按新的方向比较 */
export type TrafficPersisted = NodeTrafficCounter & {
  periodStart: number;
  hour: number;
  overCap: boolean;
  /** 已记过预警事件的周期 */
  warnedPeriod: number | null;
};

type TrafficNext = NodeTrafficCounter & { periodStart: number; hour: number; overCap: boolean };

/** 本次上报相对上一次的网卡增量：同一纪元取累计值之差，新纪元时累计值整体视为增量 */
export function trafficDelta(seen: TrafficSeen | undefined, r: NodeTrafficReport): { rx: number; tx: number } {
  if (!seen || seen.epoch !== r.epoch) return { rx: r.totalRx, tx: r.totalTx };
  return { rx: Math.max(0, r.totalRx - seen.totalRx), tx: Math.max(0, r.totalTx - seen.totalTx) };
}

/**
 * 是否需要现在落库：整点已变化、周期已变化、超限状态变化，或跨过了预警线（ADR-0005 的写入预算：
 * 每个节点每小时约 2 行）。
 */
export function shouldPersist(
  prev: TrafficPersisted | undefined,
  next: TrafficNext,
  capBytes: number | null,
  direction: NodeTrafficDirection,
): boolean {
  if (!prev) return true;
  if (prev.hour !== next.hour || prev.periodStart !== next.periodStart || prev.overCap !== next.overCap) return true;
  return (
    isNodeNearCap(capBytes, nodeTrafficBytes(next, direction)) !==
    isNodeNearCap(capBytes, nodeTrafficBytes(prev, direction))
  );
}

/** 落库后应记录的事件：同一周期内的超限/解除，以及每周期一次的预警 */
export function persistEvents(
  nodeId: string,
  prev: TrafficPersisted | undefined,
  next: TrafficNext,
  capBytes: number | null,
  direction: NodeTrafficDirection,
): { events: DomainEvent[]; warnedPeriod: number | null } {
  const events: DomainEvent[] = [];
  const samePeriod = prev?.periodStart === next.periodStart;
  // 上一次与这一次都按当前的上限与计费方向推导：管理员修改设置时由路由记录的事件不会重复
  const before = samePeriod ? isNodeOverCap(capBytes, nodeTrafficBytes(prev, direction)) : false;
  const nextBytes = nodeTrafficBytes(next, direction);
  const after = isNodeOverCap(capBytes, nextBytes);
  // 换周期时的解除由 Cron 记录
  const cap = samePeriod || after ? capEvent(nodeId, before, after) : null;
  if (cap) events.push(cap);
  let warnedPeriod = samePeriod ? (prev?.warnedPeriod ?? null) : null;
  if (!after && isNodeNearCap(capBytes, nextBytes) && warnedPeriod !== next.periodStart) {
    events.push({ type: "node.traffic_warning", payload: { nodeId } });
    warnedPeriod = next.periodStart;
  }
  if (after) warnedPeriod = next.periodStart;
  return { events, warnedPeriod };
}

/** 把节点流量与按小时分桶的网卡增量写入 D1（一个 batch） */
export async function persistNodeTraffic(
  d1: D1Database,
  nodeId: string,
  report: NodeTrafficReport,
  pending: TrafficPending,
  timezone: string,
  now: number,
) {
  const db = getDb(d1);
  const p = schema.nodeTrafficPeriod;
  const d = schema.nodeTrafficDaily;
  const counter = { rx: report.rx, tx: report.tx, offset: report.offset, updatedAt: new Date(now) };
  const daily = new Map<number, { rx: number; tx: number }>();
  for (const [hour, delta] of Object.entries(pending)) {
    const day = startOfDayAt(Number(hour), timezone);
    const sum = daily.get(day) ?? { rx: 0, tx: 0 };
    daily.set(day, { rx: sum.rx + delta.rx, tx: sum.tx + delta.tx });
  }
  await db.batch([
    db
      .insert(p)
      .values({ nodeId, periodStart: report.periodStart, ...counter })
      .onConflictDoUpdate({ target: [p.nodeId, p.periodStart], set: counter }),
    ...[...daily]
      .filter(([, v]) => v.rx + v.tx > 0)
      .map(([day, v]) =>
        db
          .insert(d)
          .values({ nodeId, day, ...v })
          .onConflictDoUpdate({
            target: [d.nodeId, d.day],
            set: { rx: sql`${d.rx} + excluded.rx`, tx: sql`${d.tx} + excluded.tx` },
          }),
      ),
  ]);
}
