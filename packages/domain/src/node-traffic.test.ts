import { describe, expect, it } from "vitest";
import { directedBytes, isNodeNearCap, isNodeOverCap, nodeTrafficBytes } from "./node-traffic.ts";

describe("节点流量", () => {
  it("按计费方向折算", () => {
    expect(directedBytes(100, 30, "out")).toBe(30);
    expect(directedBytes(100, 30, "both")).toBe(130);
    expect(directedBytes(100, 30, "max")).toBe(100);
  });

  it("加上校准偏移，且不为负", () => {
    expect(nodeTrafficBytes({ rx: 10, tx: 20, offset: 1000 }, "out")).toBe(1020);
    expect(nodeTrafficBytes({ rx: 10, tx: 20, offset: -500 }, "both")).toBe(0);
  });

  it("未设置上限时从不超限", () => {
    expect(isNodeOverCap(null, Number.MAX_SAFE_INTEGER)).toBe(false);
    expect(isNodeNearCap(null, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("达到上限即超限，达到 90% 即预警", () => {
    expect(isNodeOverCap(100, 99)).toBe(false);
    expect(isNodeOverCap(100, 100)).toBe(true);
    expect(isNodeNearCap(100, 89)).toBe(false);
    expect(isNodeNearCap(100, 90)).toBe(true);
  });
});
