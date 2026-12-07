import { describe, expect, it } from "vitest";
import { hysteria2Link, vlessRealityLink, vlessTlsLink } from "./share-link.ts";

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

describe("vlessTlsLink", () => {
  it("XHTTP：type、path 与 mode，固定时写入 pcs", () => {
    const link = new URL(
      vlessTlsLink({
        credential: "c1b2d3e4-0000-4000-8000-000000000001",
        host: "203.0.113.1",
        port: 8443,
        transport: { type: "xhttp", path: "/a b" },
        serverName: "x.invalid",
        pinSha256: "ab".repeat(32),
        name: "X",
      }),
    );
    expect(link.protocol).toBe("vless:");
    expect(Object.fromEntries(link.searchParams)).toEqual({
      encryption: "none",
      security: "tls",
      sni: "x.invalid",
      fp: "chrome",
      type: "xhttp",
      path: "/a b",
      host: "x.invalid",
      mode: "auto",
      pcs: "ab".repeat(32),
    });
  });

  it("XHTTP 指定 mode（经 CDN 使用 packet-up）", () => {
    const link = new URL(
      vlessTlsLink({
        credential: "c1b2d3e4-0000-4000-8000-000000000001",
        host: "node-cdn.example.com",
        port: 443,
        transport: { type: "xhttp", path: "/x", mode: "packet-up" },
        serverName: "node-cdn.example.com",
        pinSha256: null,
        name: "X CDN",
      }),
    );
    expect(Object.fromEntries(link.searchParams)).toEqual({
      encryption: "none",
      security: "tls",
      sni: "node-cdn.example.com",
      fp: "chrome",
      type: "xhttp",
      path: "/x",
      host: "node-cdn.example.com",
      mode: "packet-up",
    });
  });
});

describe("hysteria2Link", () => {
  it("凭据转义，IPv6 加方括号，无固定时不带 pinSHA256", () => {
    const link = hysteria2Link({
      credential: "a@b",
      host: "2001:db8::1",
      port: 443,
      serverName: "h.invalid",
      pinSha256: null,
      name: "香港",
    });
    expect(link).toBe(`hysteria2://a%40b@[2001:db8::1]:443/?sni=h.invalid#${encodeURIComponent("香港")}`);
  });
});
