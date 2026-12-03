import { describe, expect, it } from "vitest";
import { ulid, ulidTime } from "./ulid.ts";

describe("ulid", () => {
  it("is 26 Crockford Base32 characters", () => {
    expect(ulid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("encodes the timestamp so ids sort by creation time", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(ulidTime(a)).toBe(1_700_000_000_000);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
  });

  it("is unique across calls in the same millisecond", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => ulid(42)));
    expect(ids.size).toBe(1000);
  });

  it("rejects out-of-range timestamps", () => {
    expect(() => ulid(-1)).toThrow(RangeError);
    expect(() => ulid(2 ** 48)).toThrow(RangeError);
  });
});
