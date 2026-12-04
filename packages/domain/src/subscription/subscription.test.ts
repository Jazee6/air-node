import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CAPABILITIES, USER_AGENT_RULES, detectFormat, isBrowserRequest, supports } from "./formats.ts";
import {
  type SubscriptionProxy,
  filterForFormat,
  placeholderProxy,
  renderSubscription,
  validateTemplate,
} from "./render.ts";
import { BUILTIN_TEMPLATES } from "./templates.ts";

const proxy = (name: string, extra: Partial<SubscriptionProxy> = {}): SubscriptionProxy => ({
  name,
  host: "203.0.113.10",
  port: 443,
  protocol: "vless",
  credential: "c1b2d3e4-0000-4000-8000-000000000001",
  flow: "xtls-rprx-vision",
  security: {
    type: "reality",
    serverName: "www.example.com",
    publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
    shortId: "6ba85179e30d4fc2",
  },
  requires: ["vless-reality"],
  ...extra,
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

  it("sing-box 不支持 XHTTP 与整本证书 SHA-256 固定", () => {
    expect(supports("sing-box", ["xhttp"])).toBe(false);
    expect(supports("sing-box", ["cert-pin-sha256"])).toBe(false);
    expect(supports("mihomo", ["xhttp", "cert-pin-sha256"])).toBe(true);
    expect(supports("xray", ["xhttp", "cert-pin-sha256"])).toBe(true);
  });

  it("按格式过滤入站", () => {
    const list = [proxy("a"), proxy("b", { requires: ["vless-reality", "xhttp"] })];
    expect(filterForFormat(list, "sing-box").map((p) => p.name)).toEqual(["a"]);
    expect(filterForFormat(list, "mihomo").map((p) => p.name)).toEqual(["a", "b"]);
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

  it("占位节点在各格式下都是合法内容", () => {
    const ph = [placeholderProxy("流量已用尽")];
    expect((parse(renderSubscription("mihomo", ph)) as any).proxies[0].name).toBe("流量已用尽");
    expect(JSON.parse(renderSubscription("sing-box", ph)).outbounds.at(-1).tag).toBe("流量已用尽");
    expect(JSON.parse(renderSubscription("xray", ph))[0].remarks).toBe("流量已用尽");
    expect(atob(renderSubscription("links", [placeholderProxy("Expired")]))).toContain("#Expired");
  });
});

describe("validateTemplate", () => {
  it("内置模板合法", () => {
    expect(validateTemplate("mihomo", BUILTIN_TEMPLATES.mihomo)).toBeNull();
    expect(validateTemplate("sing-box", BUILTIN_TEMPLATES["sing-box"])).toBeNull();
    expect(validateTemplate("xray", BUILTIN_TEMPLATES.xray)).toBeNull();
  });

  it("拒绝非法模板", () => {
    expect(validateTemplate("mihomo", "a: [")).toBe("invalid_yaml");
    expect(validateTemplate("mihomo", "- a")).toBe("invalid_yaml");
    expect(validateTemplate("sing-box", "{")).toBe("invalid_json");
    expect(validateTemplate("sing-box", JSON.stringify({ outbounds: [{ type: "direct", tag: "direct" }] }))).toBe(
      "missing_all_placeholder",
    );
    expect(validateTemplate("xray", JSON.stringify({ routing: {} }))).toBe("invalid_template");
    expect(validateTemplate("xray", JSON.stringify({ outbounds: [{ tag: "proxy" }] }))).toBe("proxy_tag_reserved");
  });
});
