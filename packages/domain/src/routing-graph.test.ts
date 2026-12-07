import { describe, expect, it } from "vitest";
import { chainSourceNodeIds, detectRoutingCycle } from "./routing-graph.ts";

describe("detectRoutingCycle", () => {
  it("allows acyclic chains A -> B -> C", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: "out-b" },
        { id: "B", defaultOutboundId: "out-c" },
        { id: "C", defaultOutboundId: null },
      ],
      [
        { id: "out-b", type: "managed_chain", targetNodeId: "B" },
        { id: "out-c", type: "managed_chain", targetNodeId: "C" },
      ],
      [],
    );
    expect(res).toEqual({ hasCycle: false });
  });

  it("rejects self-loop via defaultOutboundId", () => {
    const res = detectRoutingCycle(
      [{ id: "A", defaultOutboundId: "out-a" }],
      [{ id: "out-a", type: "managed_chain", targetNodeId: "A" }],
      [],
    );
    expect(res).toEqual({ hasCycle: true, cycle: ["A", "A"] });
  });

  it("rejects 2-node cycle A -> B -> A via mixed defaultOutbound and node rule", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: "out-b" },
        { id: "B", defaultOutboundId: null },
      ],
      [
        { id: "out-b", type: "managed_chain", targetNodeId: "B" },
        { id: "out-a", type: "managed_chain", targetNodeId: "A" },
      ],
      [{ nodeId: "B", enabled: true, action: "outbound", outboundId: "out-a" }],
    );
    expect(res).toEqual({ hasCycle: true, cycle: ["A", "B", "A"] });
  });

  it("ignores disabled rules", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: "out-b" },
        { id: "B", defaultOutboundId: null },
      ],
      [
        { id: "out-b", type: "managed_chain", targetNodeId: "B" },
        { id: "out-a", type: "managed_chain", targetNodeId: "A" },
      ],
      [{ nodeId: "B", enabled: false, action: "outbound", outboundId: "out-a" }],
    );
    expect(res).toEqual({ hasCycle: false });
  });

  it("rejects enabled global rule pointing to managed_chain (self-loop on target node)", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: null },
        { id: "B", defaultOutboundId: null },
      ],
      [{ id: "out-b", type: "managed_chain", targetNodeId: "B" }],
      [{ nodeId: null, enabled: true, action: "outbound", outboundId: "out-b" }],
    );
    expect(res.hasCycle).toBe(true);
  });

  it("allows global rules referencing non-chain outbounds (e.g. wireguard)", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: null },
        { id: "B", defaultOutboundId: null },
      ],
      [{ id: "warp", type: "wireguard", targetNodeId: null }],
      [{ nodeId: null, enabled: true, action: "outbound", outboundId: "warp" }],
    );
    expect(res).toEqual({ hasCycle: false });
  });

  it("detects 3-node cycle A -> B -> C -> A", () => {
    const res = detectRoutingCycle(
      [
        { id: "A", defaultOutboundId: "out-b" },
        { id: "B", defaultOutboundId: "out-c" },
        { id: "C", defaultOutboundId: "out-a" },
      ],
      [
        { id: "out-b", type: "managed_chain", targetNodeId: "B" },
        { id: "out-c", type: "managed_chain", targetNodeId: "C" },
        { id: "out-a", type: "managed_chain", targetNodeId: "A" },
      ],
      [],
    );
    expect(res).toEqual({ hasCycle: true, cycle: ["A", "B", "C", "A"] });
  });
});

describe("chainSourceNodeIds", () => {
  it("finds all source nodes referencing managed_chain targeting node B", () => {
    const sources = chainSourceNodeIds(
      "B",
      [
        { id: "A", defaultOutboundId: "out-b" },
        { id: "B", defaultOutboundId: null },
        { id: "C", defaultOutboundId: null },
        { id: "D", defaultOutboundId: null },
      ],
      [{ id: "out-b", type: "managed_chain", targetNodeId: "B" }],
      [
        { nodeId: "C", enabled: true, action: "outbound", outboundId: "out-b" },
        { nodeId: "D", enabled: false, action: "outbound", outboundId: "out-b" },
      ],
    );
    expect(sources).toEqual(["A", "C"]);
  });
});
