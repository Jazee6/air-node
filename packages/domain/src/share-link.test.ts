import { describe, expect, it } from "vitest";
import { vlessRealityLink } from "./share-link.ts";

describe("vlessRealityLink", () => {
  const base = {
    credential: "9f5f0d43-5f0c-4b0a-9a3b-2a1f5c1d7e88",
    port: 443,
    flow: "xtls-rprx-vision",
    serverName: "www.example.com",
    publicKey: "Z84J2IelR9ch3k8VtlVhhs5ycBUlXA7wHBWcBrjqnAw",
    shortId: "6ba85179e30d4fc2",
    name: "东京 Reality",
  };

  it("生成标准的 Reality 分享链接", () => {
    const link = new URL(vlessRealityLink({ ...base, host: "203.0.113.1" }));
    expect(link.protocol).toBe("vless:");
    expect(link.username).toBe(base.credential);
    expect(link.hostname).toBe("203.0.113.1");
    expect(link.port).toBe("443");
    expect(Object.fromEntries(link.searchParams)).toEqual({
      encryption: "none",
      flow: "xtls-rprx-vision",
      security: "reality",
      sni: "www.example.com",
      fp: "chrome",
      pbk: base.publicKey,
      sid: base.shortId,
      type: "tcp",
    });
    expect(decodeURIComponent(link.hash.slice(1))).toBe("东京 Reality");
  });

  it("IPv6 地址加方括号", () => {
    expect(vlessRealityLink({ ...base, host: "2001:db8::1" })).toContain("@[2001:db8::1]:443?");
  });
});
