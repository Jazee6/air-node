import { describe, expect, it } from "vitest";
import {
  MIN_FLUSH_THRESHOLD,
  type UsageCounter,
  applyFlush,
  bucketize,
  dayStarts,
  flushThreshold,
  remainingBucket,
  stableThreshold,
  startOfHour,
} from "./usage.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** 依次合并一串落库，返回最终记录与每次的计费增量 */
function replay(reports: { e: string; up: number; down: number; m?: number }[]) {
  let counter: UsageCounter | null = null;
  const billed: number[] = [];
  for (const r of reports) {
    const res = applyFlush(counter, { ledgerEpoch: r.e, rawUp: r.up, rawDown: r.down }, r.m ?? 1);
    billed.push(res?.billedDelta ?? 0);
    if (res) counter = res.counter;
  }
  return { counter, billed };
}

describe("applyFlush", () => {
  it("首次落库：累计值整体视为增量", () => {
    const res = applyFlush(null, { ledgerEpoch: "a", rawUp: 10, rawDown: 90 }, 1);
    expect(res).toEqual({
      counter: { ledgerEpoch: "a", rawUp: 10, rawDown: 90, billedBytes: 100 },
      rawDelta: 100,
      billedDelta: 100,
    });
  });

  it("同纪元：增量 = 新累计值 − 已落库累计值", () => {
    const { counter, billed } = replay([
      { e: "a", up: 10, down: 90 },
      { e: "a", up: 30, down: 190 },
    ]);
    expect(billed).toEqual([100, 120]);
    expect(counter).toEqual({ ledgerEpoch: "a", rawUp: 30, rawDown: 190, billedBytes: 220 });
  });

  it("重复落库被忽略（幂等）", () => {
    const { counter, billed } = replay([
      { e: "a", up: 10, down: 90 },
      { e: "a", up: 10, down: 90 },
      { e: "a", up: 10, down: 90 },
    ]);
    expect(billed).toEqual([100, 0, 0]);
    expect(counter?.billedBytes).toBe(100);
  });

  it("乱序落库：较旧的累计值被忽略，不会少记也不会多记", () => {
    const { counter, billed } = replay([
      { e: "a", up: 0, down: 300 },
      { e: "a", up: 0, down: 100 },
      { e: "a", up: 0, down: 200 },
      { e: "a", up: 0, down: 400 },
    ]);
    expect(billed).toEqual([300, 0, 0, 100]);
    expect(counter?.billedBytes).toBe(400);
  });

  it("上下行分别取最大值：一个方向回退不抵消另一个方向的增长", () => {
    const { counter } = replay([
      { e: "a", up: 50, down: 100 },
      { e: "a", up: 40, down: 150 },
    ]);
    expect(counter).toMatchObject({ rawUp: 50, rawDown: 150, billedBytes: 200 });
  });

  it("纪元变化（账本丢失）：新累计值整体计入，即使小于旧值", () => {
    const { counter, billed } = replay([
      { e: "a", up: 0, down: 1000 },
      { e: "b", up: 0, down: 30 },
      { e: "b", up: 0, down: 50 },
    ]);
    expect(billed).toEqual([1000, 30, 20]);
    expect(counter).toEqual({ ledgerEpoch: "b", rawUp: 0, rawDown: 50, billedBytes: 1050 });
  });

  it("修改倍率只影响之后的流量", () => {
    const { counter, billed } = replay([
      { e: "a", up: 0, down: 100, m: 1 },
      { e: "a", up: 0, down: 200, m: 2 },
      { e: "a", up: 0, down: 300, m: 0.5 },
    ]);
    expect(billed).toEqual([100, 200, 50]);
    expect(counter?.billedBytes).toBe(350);
  });

  it("计费流量取整", () => {
    expect(applyFlush(null, { ledgerEpoch: "a", rawUp: 0, rawDown: 3 }, 1.5)?.billedDelta).toBe(5);
  });
});

describe("flushThreshold", () => {
  it("没有配额或倍率为 0 时只按小时落库", () => {
    expect(flushThreshold(null, 0, 3, 1)).toBeNull();
    expect(flushThreshold(GiB, 0, 3, 0)).toBeNull();
  });

  it("剩余 / (k × 倍率 × 2)", () => {
    expect(flushThreshold(10 * GiB, 4 * GiB, 3, 1)).toBe(GiB);
    expect(flushThreshold(10 * GiB, 4 * GiB, 3, 2)).toBe(GiB / 2);
  });

  it("不低于 16 MiB，超额后同样如此", () => {
    expect(flushThreshold(GiB, GiB - MiB, 3, 1)).toBe(MIN_FLUSH_THRESHOLD);
    expect(flushThreshold(GiB, 2 * GiB, 3, 1)).toBe(MIN_FLUSH_THRESHOLD);
  });

  it("所有节点同时积压的未落库流量不超过剩余配额的一半", () => {
    const remaining = 8 * GiB;
    const k = 3;
    const multipliers = [1, 1.5, 3];
    const backlog = multipliers.reduce((sum, m) => sum + flushThreshold(remaining, 0, k, m)! * m, 0);
    expect(backlog).toBeLessThanOrEqual(remaining / 2);
  });
});

describe("stableThreshold", () => {
  it("变化不超过 10% 时沿用旧值", () => {
    expect(stableThreshold(1000, 1090)).toBe(1000);
    expect(stableThreshold(1000, 910)).toBe(1000);
  });

  it("变化超过 10% 或从无到有时取新值", () => {
    expect(stableThreshold(1000, 1200)).toBe(1200);
    expect(stableThreshold(1000, 800)).toBe(800);
    expect(stableThreshold(undefined, 800)).toBe(800);
    expect(stableThreshold(1000, null)).toBeNull();
    expect(stableThreshold(null, 500)).toBe(500);
  });
});

describe("remainingBucket", () => {
  it("剩余配额每下降约 10% 换一档", () => {
    for (const r of [GiB, 7.3 * GiB, 300 * MiB]) {
      expect(remainingBucket(r) - remainingBucket(r * 0.95)).toBeLessThanOrEqual(1);
      expect(remainingBucket(r) - remainingBucket(r * 0.8)).toBeGreaterThanOrEqual(1);
      expect(remainingBucket(r * 0.8)).toBeLessThanOrEqual(remainingBucket(r));
    }
  });

  it("16 MiB 以下都在第 0 档", () => {
    expect(remainingBucket(0)).toBe(0);
    expect(remainingBucket(-5)).toBe(0);
    expect(remainingBucket(MIN_FLUSH_THRESHOLD)).toBe(0);
    expect(remainingBucket(MIN_FLUSH_THRESHOLD * 2)).toBeGreaterThan(0);
  });
});

it("startOfHour", () => {
  expect(startOfHour(Date.UTC(2026, 0, 1, 5, 59, 59, 999))).toBe(Date.UTC(2026, 0, 1, 5));
});

describe("dayStarts", () => {
  it("按时区列出自然日", () => {
    const tz = "Asia/Shanghai";
    const d0 = Date.UTC(2026, 0, 1, -8); // 上海 1 月 1 日 00:00
    expect(dayStarts(d0 + 5 * 3_600_000, d0 + 2 * 86_400_000, tz)).toEqual([d0, d0 + 86_400_000, d0 + 2 * 86_400_000]);
  });

  it("夏令时切换日为 23 / 25 小时", () => {
    const tz = "America/New_York";
    // 2026-03-08 切换为夏令时（当日 23 小时）
    const days = dayStarts(Date.UTC(2026, 2, 7, 12), Date.UTC(2026, 2, 10, 12), tz);
    expect(days.map((d, i) => (i ? (d - days[i - 1]!) / 3_600_000 : 0))).toEqual([0, 24, 23, 24]);
    // 2026-11-01 切换回标准时间（当日 25 小时）
    const fall = dayStarts(Date.UTC(2026, 9, 31, 12), Date.UTC(2026, 10, 2, 12), tz);
    expect((fall[2]! - fall[1]!) / 3_600_000).toBe(25);
  });
});

describe("bucketize", () => {
  it("归入起点不晚于数据点的最后一个桶，空桶为 0，早于首桶的点丢弃", () => {
    const p = (at: number, raw: number) => ({ at, rawBytes: raw, billedBytes: raw * 2 });
    expect(bucketize([p(5, 1), p(10, 2), p(19, 3), p(30, 4), p(-1, 100)], [0, 10, 20])).toEqual([
      { at: 0, rawBytes: 1, billedBytes: 2 },
      { at: 10, rawBytes: 5, billedBytes: 10 },
      { at: 20, rawBytes: 4, billedBytes: 8 },
    ]);
    expect(bucketize([p(1, 1)], [])).toEqual([]);
  });
});
