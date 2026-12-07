import { describe, expect, it } from "vitest";
import { currentPeriod, startOfZonedDay } from "./reset-cycle.ts";

const SH = "Asia/Shanghai";
const at = (iso: string) => Date.parse(iso);

describe("startOfZonedDay", () => {
  it("按时区取零点", () => {
    expect(startOfZonedDay({ y: 2026, m: 12, d: 1 }, SH)).toBe(at("2026-11-30T16:00:00Z"));
    expect(startOfZonedDay({ y: 2026, m: 12, d: 1 }, "UTC")).toBe(at("2026-12-01T00:00:00Z"));
  });

  it("夏令时切换日", () => {
    // 2026-03-08 美东进入夏令时，零点仍为 EST
    expect(startOfZonedDay({ y: 2026, m: 3, d: 8 }, "America/New_York")).toBe(at("2026-03-08T05:00:00Z"));
    expect(startOfZonedDay({ y: 2026, m: 3, d: 9 }, "America/New_York")).toBe(at("2026-03-09T04:00:00Z"));
    // 2026-11-01 美东结束夏令时，零点仍为 EDT
    expect(startOfZonedDay({ y: 2026, m: 11, d: 1 }, "America/New_York")).toBe(at("2026-11-01T04:00:00Z"));
    expect(startOfZonedDay({ y: 2026, m: 11, d: 2 }, "America/New_York")).toBe(at("2026-11-02T05:00:00Z"));
  });

  it("午夜夏令时向前跳变时取目标日最早时刻", () => {
    // America/Havana 在 2026-03-08 00:00 跳变到 01:00 (UTC-5 → UTC-4)，00:00 不存在
    // 最早合法时刻为 2026-03-08 01:00 EDT = 2026-03-08T05:00:00Z（而非前一日 23:00 = 04:00Z）
    expect(startOfZonedDay({ y: 2026, m: 3, d: 8 }, "America/Havana")).toBe(at("2026-03-08T05:00:00Z"));
    expect(startOfZonedDay({ y: 2026, m: 3, d: 7 }, "America/Havana")).toBe(at("2026-03-07T05:00:00Z"));
  });
});

describe("currentPeriod", () => {
  it("monthly：当月重置日之后", () => {
    expect(currentPeriod({ type: "monthly", day: 1 }, 0, at("2026-12-04T07:00:00Z"), SH)).toEqual({
      start: at("2026-11-30T16:00:00Z"),
      end: at("2026-12-31T16:00:00Z"),
    });
  });

  it("monthly：当月重置日之前取上个月", () => {
    expect(currentPeriod({ type: "monthly", day: 15 }, 0, at("2026-12-04T07:00:00Z"), "UTC")).toEqual({
      start: at("2026-11-15T00:00:00Z"),
      end: at("2026-12-15T00:00:00Z"),
    });
  });

  it("monthly：日期不存在时取当月最后一天（含闰年 2 月 29 日）", () => {
    expect(currentPeriod({ type: "monthly", day: 31 }, 0, at("2027-02-10T00:00:00Z"), "UTC")).toEqual({
      start: at("2027-01-31T00:00:00Z"),
      end: at("2027-02-28T00:00:00Z"),
    });
    expect(currentPeriod({ type: "monthly", day: 31 }, 0, at("2027-02-28T00:00:00Z"), "UTC").start).toBe(
      at("2027-02-28T00:00:00Z"),
    );
    expect(currentPeriod({ type: "monthly", day: 31 }, 0, at("2028-02-10T00:00:00Z"), "UTC")).toEqual({
      start: at("2028-01-31T00:00:00Z"),
      end: at("2028-02-29T00:00:00Z"),
    });
  });

  it("monthly：跨年", () => {
    expect(currentPeriod({ type: "monthly", day: 5 }, 0, at("2027-01-02T00:00:00Z"), "UTC")).toEqual({
      start: at("2026-12-05T00:00:00Z"),
      end: at("2027-01-05T00:00:00Z"),
    });
  });

  it("monthly：边界时刻属于新周期", () => {
    const boundary = at("2026-12-01T00:00:00Z");
    expect(currentPeriod({ type: "monthly", day: 1 }, 0, boundary, "UTC").start).toBe(boundary);
  });

  it("every：从 anchor 所在日起算", () => {
    const anchor = at("2026-11-01T10:00:00Z");
    expect(currentPeriod({ type: "every", days: 30 }, anchor, at("2026-12-04T00:00:00Z"), "UTC")).toEqual({
      start: at("2026-12-01T00:00:00Z"),
      end: at("2026-12-31T00:00:00Z"),
    });
    expect(currentPeriod({ type: "every", days: 30 }, anchor, at("2026-11-01T00:00:00Z"), "UTC").start).toBe(
      at("2026-11-01T00:00:00Z"),
    );
  });

  it("every：非正天数抛错", () => {
    expect(() => currentPeriod({ type: "every", days: 0 }, 0, at("2026-12-01T00:00:00Z"), "UTC")).toThrow(RangeError);
  });

  it("never：从 anchor 所在日起永不结束", () => {
    expect(currentPeriod({ type: "never" }, at("2026-11-01T10:00:00Z"), at("2027-05-01T00:00:00Z"), "UTC")).toEqual({
      start: at("2026-11-01T00:00:00Z"),
      end: null,
    });
  });
});
