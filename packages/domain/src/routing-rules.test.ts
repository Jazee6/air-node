import { describe, expect, it } from "vitest";
import {
  collectReferencedOutboundIds,
  compileNodeRoutingRules,
  computeDomainStrategy,
  isLoopbackHost,
  isValidRoutingDomain,
  isValidRoutingIp,
  type RoutingRuleRecord,
} from "./routing-rules.ts";

describe("compileNodeRoutingRules", () => {
  const rules: RoutingRuleRecord[] = [
    {
      id: "g2",
      nodeId: null,
      enabled: true,
      priority: 20,
      match: { domains: ["geosite:netflix"] },
      action: "outbound",
      outboundId: "warp",
    },
    {
      id: "g1",
      nodeId: null,
      enabled: true,
      priority: 10,
      match: { ips: ["geoip:cn"] },
      action: "direct",
      outboundId: null,
    },
    {
      id: "n2",
      nodeId: "nodeA",
      enabled: true,
      priority: 50,
      match: { ports: "25,587" },
      action: "block",
      outboundId: null,
    },
    {
      id: "n1",
      nodeId: "nodeA",
      enabled: true,
      priority: 5,
      match: { inboundIds: ["in1", "deleted-in"], domains: ["domain:openai.com"] },
      action: "outbound",
      outboundId: "chainB",
    },
    {
      id: "n-dead",
      nodeId: "nodeA",
      enabled: true,
      priority: 1,
      match: { inboundIds: ["deleted-in"] },
      action: "block",
      outboundId: null,
    },
    {
      id: "n-disabled",
      nodeId: "nodeA",
      enabled: false,
      priority: 1,
      match: { domains: ["domain:example.com"] },
      action: "block",
      outboundId: null,
    },
    {
      id: "other-node",
      nodeId: "nodeB",
      enabled: true,
      priority: 1,
      match: { domains: ["domain:other.com"] },
      action: "block",
      outboundId: null,
    },
  ];

  it("places node rules (layer 3) before global rules (layer 4) sorted by priority", () => {
    const compiled = compileNodeRoutingRules("nodeA", rules, new Set(["in1"]));
    expect(compiled).toEqual([
      { domains: ["domain:openai.com"], inboundTags: ["in1"], outboundTag: "chainB" },
      { ports: "25,587", outboundTag: "block" },
      { ips: ["geoip:cn"], outboundTag: "direct" },
      { domains: ["geosite:netflix"], outboundTag: "warp" },
    ]);
  });

  it("skips node rules whose inboundIds are all deleted instead of turning into match-all", () => {
    const compiled = compileNodeRoutingRules("nodeA", rules, new Set(["in2"]));
    expect(compiled.map((r) => r.outboundTag)).toEqual(["block", "direct", "warp"]);
  });
});

describe("computeDomainStrategy", () => {
  it("returns AsIs when no rule has ips", () => {
    expect(computeDomainStrategy([{ ips: undefined }, {}])).toBe("AsIs");
  });

  it("returns IPIfNonMatch when any rule has ips or geoip", () => {
    expect(computeDomainStrategy([{}, { ips: ["geoip:cn"] }])).toBe("IPIfNonMatch");
    expect(computeDomainStrategy([{ ips: ["1.1.1.1/32"] }])).toBe("IPIfNonMatch");
  });

  it("returns IPIfNonMatch when custom outbounds are present and blockPrivate is enabled", () => {
    expect(computeDomainStrategy([], { hasCustomOutbounds: true, blockPrivate: true })).toBe("IPIfNonMatch");
    expect(computeDomainStrategy([], { hasCustomOutbounds: true, blockPrivate: false })).toBe("AsIs");
    expect(computeDomainStrategy([], { hasCustomOutbounds: false, blockPrivate: true })).toBe("AsIs");
  });
});

describe("collectReferencedOutboundIds", () => {
  it("deduplicates and excludes built-in direct/block", () => {
    expect(
      collectReferencedOutboundIds("warp", [
        { outboundTag: "direct" },
        { outboundTag: "block" },
        { outboundTag: "chainB" },
        { outboundTag: "warp" },
      ]),
    ).toEqual(["chainB", "warp"]);
  });

  it("handles null or built-in defaultOutboundId", () => {
    expect(collectReferencedOutboundIds(null, [{ outboundTag: "direct" }])).toEqual([]);
    expect(collectReferencedOutboundIds("direct", [{ outboundTag: "block" }])).toEqual([]);
  });
});

describe("isLoopbackHost", () => {
  it("identifies loopback hosts and RFC 4291 variants", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.255.0.1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(true);
    expect(isLoopbackHost("0.1.2.3")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0::1")).toBe(true);
    expect(isLoopbackHost("::0001")).toBe(true);
    expect(isLoopbackHost("0000:0000:0000:0000:0000:0000:0000:0001")).toBe(true);
    expect(isLoopbackHost("0000::0000")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("sub.localhost.")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::ffff:7f00:1")).toBe(true);
    expect(isLoopbackHost("::ffff:0.0.0.0")).toBe(true);
    expect(isLoopbackHost("::127.0.0.1")).toBe(true);
  });

  it("allows public hosts and non-loopback IPs", () => {
    expect(isLoopbackHost("1.1.1.1")).toBe(false);
    expect(isLoopbackHost("proxy.example.com")).toBe(false);
    expect(isLoopbackHost("2606:4700::1")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});

describe("isValidRoutingDomain & isValidRoutingIp", () => {
  it("validates Xray domain matchers", () => {
    expect(isValidRoutingDomain("geosite:openai")).toBe(true);
    expect(isValidRoutingDomain("geosite:google@cn")).toBe(true);
    expect(isValidRoutingDomain("domain:example.com")).toBe(true);
    expect(isValidRoutingDomain("full:api.example.com")).toBe(true);
    expect(isValidRoutingDomain("keyword:openai")).toBe(true);
    expect(isValidRoutingDomain("regexp:^.*\\.example\\.com$")).toBe(true);
    expect(isValidRoutingDomain("example.com")).toBe(true);

    expect(isValidRoutingDomain("")).toBe(false);
    expect(isValidRoutingDomain("geosite:")).toBe(false);
    expect(isValidRoutingDomain("regexp:[unclosed")).toBe(false);
    expect(isValidRoutingDomain("unknown:foo")).toBe(false);
    expect(isValidRoutingDomain("has space.com")).toBe(false);
  });

  it("validates Xray IP/CIDR and geoip matchers", () => {
    expect(isValidRoutingIp("1.1.1.1")).toBe(true);
    expect(isValidRoutingIp("10.0.0.0/8")).toBe(true);
    expect(isValidRoutingIp("2606:4700::/32")).toBe(true);
    expect(isValidRoutingIp("geoip:cn")).toBe(true);
    expect(isValidRoutingIp("geoip:!cn")).toBe(true);

    expect(isValidRoutingIp("999.1.1.1")).toBe(false);
    expect(isValidRoutingIp("1.1.1.1/33")).toBe(false);
    expect(isValidRoutingIp("::::/64")).toBe(false);
    expect(isValidRoutingIp("geoip:")).toBe(false);
    expect(isValidRoutingIp("not-an-ip")).toBe(false);
  });
});
