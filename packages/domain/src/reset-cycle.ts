/** 重置周期（architecture §5.2）：周期边界按实例时区计算 */
export type ResetCycle = { type: "monthly"; day: number } | { type: "every"; days: number } | { type: "never" };

export type Period = {
  /** 周期起点（毫秒时间戳），也是周期标识 */
  start: number;
  /** 下一次重置的时刻；never 时为 null */
  end: number | null;
};

const DAY_MS = 86_400_000;

type YMD = { y: number; m: number; d: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function zonedParts(ts: number, timeZone: string) {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(ts))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  return parts;
}

/** 时区相对 UTC 的偏移（毫秒） */
function offsetAt(ts: number, timeZone: string): number {
  const p = zonedParts(ts, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** 某时区某日 00:00 对应的时间戳；若该日 00:00 因夏令时向前跳变不存在，取该日最早时刻 */
export function startOfZonedDay({ y, m, d }: YMD, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d);
  // 两次迭代可覆盖常规夏令时切换
  let ts = guess - offsetAt(guess, timeZone);
  ts = guess - offsetAt(ts, timeZone);
  // 00:00 向前跳变（如 America/Havana）：二次迭代会落到前一日 23:00，补足跳变跨度进入目标日
  const p = zonedParts(ts, timeZone);
  if (p.year !== y || p.month !== m || p.day !== d) {
    const gap = Date.UTC(y, m - 1, d) - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (gap > 0) ts += gap;
  }
  return ts;
}

/** ts 所在自然日（某时区）的 00:00 */
export function startOfDayAt(ts: number, timeZone: string): number {
  return startOfZonedDay(zonedDate(ts, timeZone), timeZone);
}

function zonedDate(ts: number, timeZone: string): YMD {
  const p = zonedParts(ts, timeZone);
  return { y: p.year, m: p.month, d: p.day };
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** monthly(day) 在某年某月的重置日；日期不存在时取当月最后一天 */
function monthlyBoundary(y: number, m: number, day: number, timeZone: string): number {
  // 规范化月份溢出
  const norm = new Date(Date.UTC(y, m - 1, 1));
  const ny = norm.getUTCFullYear();
  const nm = norm.getUTCMonth() + 1;
  return startOfZonedDay({ y: ny, m: nm, d: Math.min(day, daysInMonth(ny, nm)) }, timeZone);
}

/**
 * 计算 now 所在的周期。
 * anchor 是 every(nDays) 的起算时刻（取其所在日的 00:00）；never 时周期从 anchor 起永不结束。
 */
export function currentPeriod(cycle: ResetCycle, anchor: number, now: number, timeZone: string): Period {
  switch (cycle.type) {
    case "never":
      return { start: startOfZonedDay(zonedDate(anchor, timeZone), timeZone), end: null };
    case "monthly": {
      const { y, m } = zonedDate(now, timeZone);
      let start = monthlyBoundary(y, m, cycle.day, timeZone);
      let end: number;
      if (start > now) {
        end = start;
        start = monthlyBoundary(y, m - 1, cycle.day, timeZone);
      } else {
        end = monthlyBoundary(y, m + 1, cycle.day, timeZone);
      }
      return { start, end };
    }
    case "every": {
      if (cycle.days <= 0) throw new RangeError("reset cycle days must be positive");
      const a = zonedDate(anchor, timeZone);
      const anchorDay = Date.UTC(a.y, a.m - 1, a.d);
      const t = zonedDate(now, timeZone);
      const today = Date.UTC(t.y, t.m - 1, t.d);
      const elapsed = Math.floor((today - anchorDay) / DAY_MS);
      const n = Math.floor(elapsed / cycle.days) * cycle.days;
      const toYmd = (utc: number): YMD => {
        const d = new Date(utc);
        return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
      };
      return {
        start: startOfZonedDay(toYmd(anchorDay + n * DAY_MS), timeZone),
        end: startOfZonedDay(toYmd(anchorDay + (n + cycle.days) * DAY_MS), timeZone),
      };
    }
  }
}

/**
 * 有效重置周期起点（v2 architecture §5.4）：
 * effectivePeriodStart = max(cyclePeriodStart(cycle, anchor, now), usageResetAt ?? -∞)。
 * 用于手工/批量重置用户本周期已用流量，与 ADR-0005 周期切换机制零竞态衔接。
 */
export function effectivePeriodStart(
  cycle: ResetCycle,
  anchor: number,
  now: number,
  timeZone: string,
  usageResetAt?: number | null,
): number {
  const cycleStart = currentPeriod(cycle, anchor, now, timeZone).start;
  return usageResetAt != null ? Math.max(cycleStart, usageResetAt) : cycleStart;
}

/** 有效重置周期：起点取 max(自然周期起点, usageResetAt)，下一次自然重置时刻 end 保持不变 */
export function effectivePeriod(
  cycle: ResetCycle,
  anchor: number,
  now: number,
  timeZone: string,
  usageResetAt?: number | null,
): Period {
  const period = currentPeriod(cycle, anchor, now, timeZone);
  return {
    start: usageResetAt != null ? Math.max(period.start, usageResetAt) : period.start,
    end: period.end,
  };
}
