/** 流量记账（ADR-0005、architecture §5.3、§7.2）：纯函数，无 IO */

import { startOfDayAt } from "./reset-cycle.ts";

export const HOUR_MS = 3_600_000;

/** 落库阈值下限：16 MiB */
export const MIN_FLUSH_THRESHOLD = 16 * 1024 * 1024;

/** 阈值变化不超过这个比例时保留旧值，避免每次重新计算都向节点推送 patch */
export const THRESHOLD_TOLERANCE = 0.1;

/** 控制面为某个 (用户, 节点, 周期) 记录的落库状态 */
export type UsageCounter = {
  ledgerEpoch: string;
  /** 该纪元下最近一次落库的累计值 */
  rawUp: number;
  rawDown: number;
  billedBytes: number;
};

/** Agent 落库请求中的一条累计值 */
export type UsageReport = { ledgerEpoch: string; rawUp: number; rawDown: number };

export type FlushResult = {
  counter: UsageCounter;
  /** 本次新增的实际流量 */
  rawDelta: number;
  /** 本次新增的计费流量 = rawDelta × 当前倍率 */
  billedDelta: number;
};

/**
 * 把一次落库合并进已有记录（architecture §7.2）。
 * - 同纪元：增量 = 新累计值 − 已落库累计值，上下行分别计算；不增长（重复或乱序）的方向忽略。
 * - 新记录或换纪元：新累计值整体视为增量。
 * 没有任何增量时返回 null（无需写库）。倍率只作用于本次增量，不追溯重算。
 */
export function applyFlush(prev: UsageCounter | null, report: UsageReport, multiplier: number): FlushResult | null {
  const sameEpoch = prev !== null && prev.ledgerEpoch === report.ledgerEpoch;
  const baseUp = sameEpoch ? prev.rawUp : 0;
  const baseDown = sameEpoch ? prev.rawDown : 0;
  const up = Math.max(0, report.rawUp - baseUp);
  const down = Math.max(0, report.rawDown - baseDown);
  const rawDelta = up + down;
  if (sameEpoch && rawDelta === 0) return null;
  const billedDelta = Math.round(rawDelta * multiplier);
  return {
    counter: {
      ledgerEpoch: report.ledgerEpoch,
      rawUp: Math.max(baseUp, report.rawUp),
      rawDown: Math.max(baseDown, report.rawDown),
      billedBytes: (prev?.billedBytes ?? 0) + billedDelta,
    },
    rawDelta,
    billedDelta,
  };
}

/**
 * 用户 u 在节点 n 上的落库阈值（实际流量字节，architecture §5.3）：
 * max(16 MiB, remaining / (k × multiplier(n) × 2))；k 为 u 可用的节点数。
 * 没有配额或倍率为 0（不计费）时返回 null：只按小时落库。
 */
export function flushThreshold(
  quotaBytes: number | null,
  usageBytes: number,
  nodeCount: number,
  multiplier: number,
): number | null {
  if (quotaBytes === null || multiplier <= 0) return null;
  const remaining = Math.max(0, quotaBytes - usageBytes);
  return Math.max(MIN_FLUSH_THRESHOLD, Math.floor(remaining / (Math.max(1, nodeCount) * multiplier * 2)));
}

/** 新阈值与旧阈值相差不超过 THRESHOLD_TOLERANCE 时沿用旧值 */
export function stableThreshold(prev: number | null | undefined, next: number | null): number | null {
  if (prev == null || next === null) return next;
  return Math.abs(next - prev) <= prev * THRESHOLD_TOLERANCE ? prev : next;
}

/**
 * 剩余配额所在的档位：每下降约 10% 换一档。落库前后档位不同，说明阈值需要更新，
 * 才向用户的其他可用节点推送（避免每次落库都产生 DO 请求）。
 */
export function remainingBucket(remaining: number): number {
  if (remaining <= MIN_FLUSH_THRESHOLD) return 0;
  return 1 + Math.floor(Math.log(remaining / MIN_FLUSH_THRESHOLD) / Math.log(1 / (1 - THRESHOLD_TOLERANCE)));
}

/** 时间戳所在小时的起点（usage_hourly 的主键） */
export function startOfHour(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

// ---------------- 流量趋势 ----------------

const DAY_PROBE_MS = 36 * HOUR_MS;

/** 时区 timeZone 中 [from, to] 覆盖的每个自然日的 00:00（毫秒时间戳），升序；夏令时日为 23 或 25 小时 */
export function dayStarts(from: number, to: number, timeZone: string): number[] {
  const out: number[] = [];
  for (let d = startOfDayAt(from, timeZone); d <= to; d = startOfDayAt(d + DAY_PROBE_MS, timeZone)) out.push(d);
  return out;
}

export type UsagePoint = { at: number; rawBytes: number; billedBytes: number };

/**
 * 把按时刻的数据点归入 buckets（升序的桶起点）中“起点 ≤ at 的最后一个桶”；早于第一个桶的点丢弃。
 * 返回每个桶一个点（没有数据的桶为 0）。
 */
export function bucketize(points: readonly UsagePoint[], buckets: readonly number[]): UsagePoint[] {
  const out = buckets.map((at) => ({ at, rawBytes: 0, billedBytes: 0 }));
  for (const p of points) {
    let lo = 0;
    let hi = buckets.length - 1;
    if (hi < 0 || p.at < buckets[0]!) continue;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (buckets[mid]! <= p.at) lo = mid;
      else hi = mid - 1;
    }
    out[lo]!.rawBytes += p.rawBytes;
    out[lo]!.billedBytes += p.billedBytes;
  }
  return out;
}
