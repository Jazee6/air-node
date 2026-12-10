import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CAPABILITIES, USER_AGENT_RULES, detectFormat, isBrowserRequest, supports } from "./formats.ts";
import {
  type SubscriptionProxy,
  type TlsClientSecurity,
  filterForFormat,
  placeholderProxy,
  renderSubscription,
  requiredCapabilities,
  validateTemplate,
} from "./render.ts";
import { BUILTIN_TEMPLATES } from "./templates.ts";

const proxy = (name: string, extra: { port?: number } = {}): SubscriptionProxy => ({
  name,
  host: "203.0.113.10",
  port: 443,
  protocol: "vless",
  credential: "c1b2d3e4-0000-4000-8000-000000000001",
  flow: "xtls-rprx-vision",
  transport: { type: "raw" },
  security: {
    type: "reality",
    serverName: "www.example.com",
    publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
    shortId: "6ba85179e30d4fc2",
  },
  ...extra,
});

const PIN = "679c6cda3906bd7ac37f2edadf416da2db96a7084e3c394f0b687f50a995e09c";
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const pinned: TlsClientSecurity = { type: "tls", serverName: "0a1b2c3d4e5f.invalid", pin: { sha256: PIN, pem: PEM } };

const hy2 = (name: string, security: TlsClientSecurity = pinned): SubscriptionProxy => ({
  name,
  host: "203.0.113.10",
  port: 443,
  protocol: "hysteria2",
  credential: "c1b2d3e4-0000-4000-8000-000000000001",
  security,
});

const vlessTls = (name: string, type: "ws" | "xhttp", security: TlsClientSecurity = pinned): SubscriptionProxy => ({
  name,
  host: "203.0.113.10",
  port: 8443,
  protocol: "vless",
  credential: "c1b2d3e4-0000-4000-8000-000000000001",
  flow: "",
  transport: { type, path: "/p" },
  security,
});

describe("isBrowserRequest", () => {
  const html = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

  it("浏览器打开订阅地址", () => {
    expect(isBrowserRequest(null, safari, html)).toBe(true);
    expect(isBrowserRequest("bogus", safari, html)).toBe(true);
  });

  it("指定格式、已知客户端或不接受 HTML 时不算浏览器", () => {
    expect(isBrowserRequest("links", safari, html)).toBe(false);
    expect(isBrowserRequest(null, "clash-verge/v2.4.2", html)).toBe(false);
    expect(isBrowserRequest(null, "v2rayN/7.0", "*/*")).toBe(false);
    expect(isBrowserRequest(null, "Shadowrocket/2.2", null)).toBe(false);
  });
});

describe("detectFormat", () => {
  it("?format= 优先", () => {
    expect(detectFormat("sing-box", "clash-verge/v2.0")).toBe("sing-box");
    expect(detectFormat("xray", null)).toBe("xray");
  });

  it("非法 format 回退到 User-Agent", () => {
    expect(detectFormat("bogus", "mihomo/1.19")).toBe("mihomo");
  });

  it.each([
    ["clash-verge/v2.4.2", "mihomo"],
    ["ClashMetaForAndroid/2.11", "mihomo"],
    ["FlClash/v0.8 clash-verge", "mihomo"],
    ["mihomo/1.19.15", "mihomo"],
    ["Stash/3.0", "mihomo"],
    ["sing-box 1.12.0", "sing-box"],
    ["SFA/1.12.0 (Android)", "sing-box"],
    ["SFI/1.12.0", "sing-box"],
    ["SFM/1.12.0", "sing-box"],
    ["v2rayNG/1.10.20", "xray"],
    ["Xray-core/26.11.9", "xray"],
    ["v2rayN/7.14", "links"],
    ["Shadowrocket/2070", "links"],
    ["Mozilla/5.0", "links"],
    ["", "links"],
  ] as const)("%s → %s", (ua, format) => {
    expect(detectFormat(null, ua)).toBe(format);
  });

  it("规则表顺序：mihomo 在前", () => {
    expect(USER_AGENT_RULES[0]![1]).toBe("mihomo");
  });
});

describe("能力矩阵", () => {
  it("所有格式都支持 VLESS-Reality", () => {
    for (const caps of Object.values(CAPABILITIES)) expect(caps.has("vless-reality")).toBe(true);
  });

  it("sing-box 不支持 XHTTP；分享链接不固定 VLESS 自签证书", () => {
    expect(supports("sing-box", ["vless-xhttp"])).toBe(false);
    expect(supports("sing-box", ["vless-ws", "pin-vless"])).toBe(true);
    expect(supports("sing-box", ["hysteria2", "pin-hysteria2"])).toBe(true);
    expect(supports("links", ["vless-ws", "pin-vless"])).toBe(false);
    expect(supports("links", ["hysteria2", "pin-hysteria2"])).toBe(true);
    expect(supports("mihomo", ["vless-xhttp", "pin-vless"])).toBe(true);
    expect(supports("xray", ["vless-xhttp", "pin-vless"])).toBe(true);
  });

  it("所需能力由入站推导", () => {
    expect(requiredCapabilities(proxy("a"))).toEqual(["vless-reality"]);
    expect(requiredCapabilities(hy2("h"))).toEqual(["hysteria2", "pin-hysteria2"]);
    expect(requiredCapabilities(vlessTls("x", "xhttp"))).toEqual(["vless-xhttp", "pin-vless"]);
    // 公共 CA 签发的证书无需固定（M4b）
    expect(requiredCapabilities(vlessTls("w", "ws", { ...pinned, pin: null }))).toEqual(["vless-ws"]);
  });

  it("按格式过滤入站", () => {
    const list = [proxy("a"), vlessTls("x", "xhttp"), vlessTls("w", "ws"), hy2("h")];
    const names = (f: Parameters<typeof filterForFormat>[1]) => filterForFormat(list, f).map((p) => p.name);
    expect(names("sing-box")).toEqual(["a", "w", "h"]);
    expect(names("links")).toEqual(["a", "h"]);
    expect(names("mihomo")).toEqual(["a", "x", "w", "h"]);
    expect(names("xray")).toEqual(["a", "x", "w", "h"]);
  });
});

describe("渲染", () => {
  const proxies = [proxy("Tokyo Reality"), proxy("Tokyo Reality", { port: 8443 })];

  it("分享链接：Base64 编码的 vless:// 列表，重名追加序号", () => {
    const text = new TextDecoder().decode(
      Uint8Array.from(atob(renderSubscription("links", proxies)), (c) => c.charCodeAt(0)),
    );
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^vless:\/\/c1b2d3e4-[^@]+@203\.0\.113\.10:443\?/);
    expect(lines[0]).toContain("security=reality");
    expect(lines[0]).toContain("pbk=yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8");
    expect(lines[1]).toContain("#Tokyo%20Reality%202");
  });

  it("mihomo：代理注入 proxies，分组使用 include-all-proxies", () => {
    const doc = parse(renderSubscription("mihomo", proxies)) as any;
    expect(doc.proxies).toHaveLength(2);
    expect(doc.proxies[0]).toMatchObject({
      name: "Tokyo Reality",
      type: "vless",
      server: "203.0.113.10",
      port: 443,
      tls: true,
      flow: "xtls-rprx-vision",
      servername: "www.example.com",
      "client-fingerprint": "chrome",
      "reality-opts": { "public-key": "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8", "short-id": "6ba85179e30d4fc2" },
    });
    expect(doc.proxies[1].name).toBe("Tokyo Reality 2");
    expect(doc["proxy-groups"].every((g: any) => g["include-all-proxies"] === true)).toBe(true);
  });

  it("sing-box：{all} 展开为全部代理", () => {
    const config = JSON.parse(renderSubscription("sing-box", proxies));
    const selector = config.outbounds.find((o: any) => o.tag === "proxy");
    expect(selector.outbounds).toEqual(["auto", "Tokyo Reality", "Tokyo Reality 2"]);
    const vless = config.outbounds.filter((o: any) => o.type === "vless");
    expect(vless).toHaveLength(2);
    expect(vless[0].tls.reality).toEqual({
      enabled: true,
      public_key: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
      short_id: "6ba85179e30d4fc2",
    });
    expect(JSON.stringify(config)).not.toContain("{all}");
  });

  it("Xray JSON：每个代理一份完整配置，remarks 为名称，proxy 为默认出站", () => {
    const configs = JSON.parse(renderSubscription("xray", proxies));
    expect(configs).toHaveLength(2);
    expect(configs[0].remarks).toBe("Tokyo Reality");
    expect(configs[0].outbounds[0]).toMatchObject({ tag: "proxy", protocol: "vless" });
    expect(configs[1].outbounds[0].settings.vnext[0].port).toBe(8443);
    // v2rayNG 以此判断是完整配置
    for (const key of ["inbounds", "outbounds", "routing"]) expect(configs[0]).toHaveProperty(key);
  });

  it("Hysteria2 与 VLESS-TLS：各格式按指纹或内联 PEM 固定自签证书，从不设置 insecure", () => {
    const list = [hy2("H"), vlessTls("X", "xhttp"), vlessTls("W", "ws")];
    const links = atob(renderSubscription("links", [hy2("H")]));
    expect(links).toBe(
      `hysteria2://c1b2d3e4-0000-4000-8000-000000000001@203.0.113.10:443/?sni=0a1b2c3d4e5f.invalid&pinSHA256=${PIN}#H`,
    );

    const mihomo = (parse(renderSubscription("mihomo", list)) as any).proxies;
    expect(mihomo[0]).toEqual({
      name: "H",
      server: "203.0.113.10",
      port: 443,
      type: "hysteria2",
      password: "c1b2d3e4-0000-4000-8000-000000000001",
      sni: "0a1b2c3d4e5f.invalid",
      alpn: ["h3"],
      fingerprint: PIN,
    });
    expect(mihomo[1]).toMatchObject({
      network: "xhttp",
      "xhttp-opts": { host: "0a1b2c3d4e5f.invalid", path: "/p", mode: "auto" },
      fingerprint: PIN,
      tls: true,
    });
    expect(mihomo[2]).toMatchObject({ network: "ws", "ws-opts": { path: "/p" }, servername: "0a1b2c3d4e5f.invalid" });
    expect(mihomo.some((p: any) => p.flow || p["skip-cert-verify"])).toBe(false);

    const sb = JSON.parse(renderSubscription("sing-box", [hy2("H"), vlessTls("W", "ws")])).outbounds;
    const sbHy = sb.find((o: any) => o.type === "hysteria2");
    expect(sbHy.tls).toEqual({
      enabled: true,
      server_name: "0a1b2c3d4e5f.invalid",
      alpn: ["h3"],
      certificate: PEM.trim(),
    });
    const sbWs = sb.find((o: any) => o.tag === "W");
    expect(sbWs.transport).toEqual({ type: "ws", path: "/p", headers: { Host: "0a1b2c3d4e5f.invalid" } });
    expect(sbWs.tls.certificate).toBe(PEM.trim());
    expect(JSON.stringify(sb)).not.toContain("insecure");

    const xray = JSON.parse(renderSubscription("xray", list));
    expect(xray[0].outbounds[0]).toMatchObject({
      protocol: "hysteria",
      settings: { version: 2, address: "203.0.113.10", port: 443 },
      streamSettings: {
        network: "hysteria",
        hysteriaSettings: { version: 2, auth: "c1b2d3e4-0000-4000-8000-000000000001" },
        tlsSettings: { serverName: "0a1b2c3d4e5f.invalid", pinnedPeerCertSha256: PIN, alpn: ["h3"] },
      },
    });
    expect(xray[1].outbounds[0].streamSettings).toMatchObject({
      network: "xhttp",
      xhttpSettings: { host: "0a1b2c3d4e5f.invalid", path: "/p", mode: "auto" },
    });
    expect(xray[1].outbounds[0].settings.vnext[0].users[0]).not.toHaveProperty("flow");
    expect(JSON.stringify(xray)).not.toContain("allowInsecure");
  });

  it("XHTTP 指定 packet-up（经 CDN）在 mihomo、Xray JSON 与分享链接中生效", () => {
    const cdnXhttp: SubscriptionProxy = {
      name: "X CDN",
      host: "node-cdn.example.com",
      port: 443,
      protocol: "vless",
      credential: "c1b2d3e4-0000-4000-8000-000000000001",
      flow: "",
      transport: { type: "xhttp", path: "/x", mode: "packet-up" },
      security: { type: "tls", serverName: "node-cdn.example.com", pin: null },
    };
    const mihomo = (parse(renderSubscription("mihomo", [cdnXhttp])) as any).proxies[0];
    expect(mihomo).toMatchObject({
      server: "node-cdn.example.com",
      port: 443,
      network: "xhttp",
      servername: "node-cdn.example.com",
      "xhttp-opts": { host: "node-cdn.example.com", path: "/x", mode: "packet-up" },
    });
    const xray = JSON.parse(renderSubscription("xray", [cdnXhttp]))[0].outbounds[0];
    expect(xray.streamSettings).toMatchObject({
      network: "xhttp",
      xhttpSettings: { host: "node-cdn.example.com", path: "/x", mode: "packet-up" },
    });
    const link = new URL(atob(renderSubscription("links", [cdnXhttp])));
    expect(link.searchParams.get("mode")).toBe("packet-up");
    expect(link.searchParams.get("host")).toBe("node-cdn.example.com");
  });

  it("Hysteria2 端口跳跃：mihomo ports、sing-box server_ports、分享链接 mport；Xray JSON 只用入站端口", () => {
    const hop = { ...hy2("H"), hopPorts: { start: 20000, end: 30000 } };
    expect(atob(renderSubscription("links", [hop]))).toBe(
      `hysteria2://c1b2d3e4-0000-4000-8000-000000000001@203.0.113.10:443/?sni=0a1b2c3d4e5f.invalid&pinSHA256=${PIN}&mport=20000-30000#H`,
    );
    const mihomo = (parse(renderSubscription("mihomo", [hop])) as any).proxies[0];
    expect(mihomo).toMatchObject({ port: 443, ports: "20000-30000", type: "hysteria2" });
    const sb = JSON.parse(renderSubscription("sing-box", [hop])).outbounds.find((o: any) => o.type === "hysteria2");
    expect(sb).toMatchObject({ server_port: 443, server_ports: ["20000:30000"] });
    const xray = JSON.parse(renderSubscription("xray", [hop]));
    expect(xray[0].outbounds[0].settings.port).toBe(443);
    expect(JSON.stringify(xray)).not.toContain("20000");
    // 没有端口跳跃时不输出这些字段
    expect((parse(renderSubscription("mihomo", [hy2("H")])) as any).proxies[0]).not.toHaveProperty("ports");
    expect(JSON.stringify(JSON.parse(renderSubscription("sing-box", [hy2("H")])))).not.toContain("server_ports");
  });

  it("占位节点在各格式下都是合法内容", () => {
    const ph = [placeholderProxy("已超额")];
    expect((parse(renderSubscription("mihomo", ph)) as any).proxies[0].name).toBe("已超额");
    expect(JSON.parse(renderSubscription("sing-box", ph)).outbounds.at(-1).tag).toBe("已超额");
    expect(JSON.parse(renderSubscription("xray", ph))[0].remarks).toBe("已超额");
    expect(atob(renderSubscription("links", [placeholderProxy("Expired")]))).toContain("#Expired");
  });

  it("代理名与模板已有 tag/名称冲突时自动追加序号", () => {
    const sb = JSON.parse(renderSubscription("sing-box", [proxy("proxy"), proxy("direct")]));
    const tags = sb.outbounds.map((o: any) => o.tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags).toContain("proxy 2");
    expect(tags).toContain("direct 2");

    const mh = parse(renderSubscription("mihomo", [proxy("PROXY")])) as any;
    expect(mh.proxies[0].name).toBe("PROXY 2");
  });

  it("sing-box 遇到未过滤的 XHTTP 代理时显式抛错", () => {
    expect(() => renderSubscription("sing-box", [vlessTls("X", "xhttp")])).toThrow(/xhttp/i);
  });
});

describe("validateTemplate", () => {
  it("内置模板合法", () => {
    expect(validateTemplate("mihomo", BUILTIN_TEMPLATES.mihomo)).toBeNull();
    expect(validateTemplate("sing-box", BUILTIN_TEMPLATES["sing-box"])).toBeNull();
    expect(validateTemplate("xray", BUILTIN_TEMPLATES.xray)).toBeNull();
  });

  it("内置模板关键结构：私网直连、DNS 防环路与防泄漏、规则集同源直连下载与缓存", () => {
    const mh = parse(BUILTIN_TEMPLATES.mihomo) as any;
    expect(mh.profile).toEqual({ "store-selected": true, "store-fake-ip": true });
    expect(mh.sniffer.enable).toBe(true);
    expect(mh.dns["respect-rules"]).toBe(true);
    expect(mh.dns["fake-ip-range6"]).toBe("fc00::/18");
    expect(mh.dns["fake-ip-filter-mode"]).toBe("rule");
    expect(mh.dns["proxy-server-nameserver"]).toEqual([
      "https://dns.alidns.com/dns-query",
      "https://doh.pub/dns-query",
    ]);
    expect(mh.dns["direct-nameserver-follow-policy"]).toBe(true);
    expect(mh.dns.nameserver).toEqual(["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"]);
    expect(mh.dns["nameserver-policy"]["rule-set:private"]).toEqual(["system"]);
    expect(mh["rule-providers"]["private-ip"]).toMatchObject({
      behavior: "ipcidr",
      format: "mrs",
      proxy: "DIRECT",
      interval: 86400,
    });
    for (const provider of Object.values(mh["rule-providers"]) as any[]) {
      expect(provider.url).toMatch(/^https:\/\/fastly\.jsdelivr\.net\/gh\/MetaCubeX\/meta-rules-dat@meta\//);
      expect(provider.proxy).toBe("DIRECT");
      expect(provider.interval).toBe(86400);
    }
    expect(mh.rules).toEqual([
      "RULE-SET,private,DIRECT",
      "RULE-SET,private-ip,DIRECT,no-resolve",
      "DST-PORT,853,REJECT",
      "RULE-SET,cn,DIRECT",
      "RULE-SET,geolocation-!cn,PROXY",
      "RULE-SET,cn-ip,DIRECT",
      "MATCH,PROXY",
    ]);

    const sb = JSON.parse(BUILTIN_TEMPLATES["sing-box"]);
    expect(sb.dns.servers).toContainEqual({ type: "local", tag: "system" });
    expect(sb.dns.servers).toContainEqual({
      type: "fakeip",
      tag: "fakeip",
      inet4_range: "198.18.0.0/15",
      inet6_range: "fc00::/18",
    });
    expect(sb.dns.rules).toEqual([
      { rule_set: ["geosite-private"], server: "system" },
      { rule_set: ["geosite-cn"], server: "local" },
      {
        domain_suffix: ["msftconnecttest.com", "msftncsi.com", "ntp.org", "time.windows.com", "time.apple.com"],
        server: "local",
      },
      { query_type: ["A", "AAAA"], server: "fakeip" },
    ]);
    expect(sb.outbounds.find((o: any) => o.tag === "auto")).toMatchObject({
      type: "urltest",
      url: "https://www.gstatic.com/generate_204",
      interval: "5m",
      tolerance: 50,
    });
    expect(sb.http_clients).toEqual([{ tag: "direct" }]);
    expect(sb.route.default_http_client).toBe("direct");
    expect(sb.route.rules).toEqual([
      { action: "sniff" },
      { type: "logical", mode: "or", rules: [{ protocol: "dns" }, { port: 53 }], action: "hijack-dns" },
      { ip_is_private: true, outbound: "direct" },
      { port: 853, action: "reject" },
      { rule_set: ["geosite-private", "geosite-cn"], outbound: "direct" },
      { rule_set: ["geosite-geolocation-!cn"], outbound: "proxy" },
      { action: "resolve", server: "remote" },
      { rule_set: ["geoip-cn"], outbound: "direct" },
    ]);
    for (const rs of sb.route.rule_set) {
      expect(rs.url).toMatch(/^https:\/\/fastly\.jsdelivr\.net\/gh\/MetaCubeX\/meta-rules-dat@sing\//);
      expect(rs.update_interval).toBe("1d");
    }
    expect(sb.experimental).toEqual({ cache_file: { enabled: true, store_fakeip: true } });

    const xr = JSON.parse(BUILTIN_TEMPLATES.xray);
    expect(xr.dns.disableFallbackIfMatch).toBe(true);
    expect(xr.dns.servers).toEqual([
      "https://1.1.1.1/dns-query",
      "https://8.8.8.8/dns-query",
      {
        address: "https+local://223.5.5.5/dns-query",
        domains: ["geosite:cn"],
        expectIPs: ["geoip:cn"],
        skipFallback: true,
      },
      {
        address: "localhost",
        domains: ["geosite:private"],
        skipFallback: true,
      },
    ]);
    expect(xr.inbounds.every((i: any) => i.sniffing.enabled && !i.sniffing.routeOnly)).toBe(true);
    expect(xr.outbounds).toEqual([
      { tag: "direct", protocol: "freedom", settings: { domainStrategy: "UseIP" } },
      { tag: "dns-out", protocol: "dns" },
      { tag: "block", protocol: "blackhole" },
    ]);
    expect(xr.routing.rules).toEqual([
      { inboundTag: ["socks"], port: 53, outboundTag: "dns-out" },
      { ip: ["geoip:private"], outboundTag: "direct" },
      { port: 853, outboundTag: "block" },
      { domain: ["geosite:private", "geosite:cn"], outboundTag: "direct" },
      { domain: ["geosite:geolocation-!cn"], outboundTag: "proxy" },
      { ip: ["geoip:cn"], outboundTag: "direct" },
    ]);
  });

  it("拒绝非法模板", () => {
    expect(validateTemplate("mihomo", "a: [")).toBe("invalid_yaml");
    expect(validateTemplate("mihomo", "- a")).toBe("invalid_yaml");
    expect(validateTemplate("sing-box", "{")).toBe("invalid_json");
    expect(validateTemplate("sing-box", JSON.stringify({ outbounds: [{ type: "direct", tag: "direct" }] }))).toBe(
      "missing_all_placeholder",
    );
    expect(validateTemplate("sing-box", JSON.stringify({ outbounds: [null, { outbounds: ["{all}"] }] }))).toBe(
      "invalid_template",
    );
    expect(validateTemplate("xray", JSON.stringify({ routing: {} }))).toBe("invalid_template");
    expect(validateTemplate("xray", JSON.stringify({ outbounds: [null] }))).toBe("invalid_template");
    expect(validateTemplate("xray", JSON.stringify({ outbounds: [{ tag: "proxy" }] }))).toBe("proxy_tag_reserved");
  });
});
