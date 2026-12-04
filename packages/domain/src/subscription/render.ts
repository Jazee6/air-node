import { parse, parseDocument, stringify } from "yaml";
import { vlessRealityLink } from "../share-link.ts";
import { type Capability, type SubscriptionFormat, type TemplateFormat, supports } from "./formats.ts";
import { BUILTIN_TEMPLATES } from "./templates.ts";

/** 订阅中的一个代理（一个入站） */
export type SubscriptionProxy = {
  /** {节点名} {入站名} */
  name: string;
  host: string;
  port: number;
  protocol: "vless";
  credential: string;
  flow: string;
  security: { type: "reality"; serverName: string; publicKey: string; shortId: string };
  /** 该入站在订阅中需要的能力，用于按能力矩阵过滤 */
  requires: readonly Capability[];
};

/** sing-box 模板中，selector/urltest 的 outbounds 里出现该占位符时替换为全部代理 */
export const SING_BOX_ALL = "{all}";

const FINGERPRINT = "chrome";

/** 占位节点：用户不可用或没有可用入站时，返回同格式、名称写明原因的不可连通节点 */
export function placeholderProxy(name: string): SubscriptionProxy {
  return {
    name,
    host: "127.0.0.1",
    port: 1,
    protocol: "vless",
    credential: "00000000-0000-4000-8000-000000000000",
    flow: "",
    security: {
      type: "reality",
      serverName: "invalid",
      publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
      shortId: "",
    },
    requires: [],
  };
}

export function filterForFormat(proxies: readonly SubscriptionProxy[], format: SubscriptionFormat) {
  return proxies.filter((p) => supports(format, p.requires));
}

/** 同名代理在多数客户端中冲突：追加序号去重 */
function uniqueNames(proxies: readonly SubscriptionProxy[]): SubscriptionProxy[] {
  const seen = new Map<string, number>();
  return proxies.map((p) => {
    const n = (seen.get(p.name) ?? 0) + 1;
    seen.set(p.name, n);
    return n === 1 ? p : { ...p, name: `${p.name} ${n}` };
  });
}

// ---------------- 分享链接 ----------------

export function renderLinks(proxies: readonly SubscriptionProxy[]): string {
  const lines = uniqueNames(proxies).map((p) =>
    vlessRealityLink({
      credential: p.credential,
      host: p.host,
      port: p.port,
      flow: p.flow,
      serverName: p.security.serverName,
      publicKey: p.security.publicKey,
      shortId: p.security.shortId,
      name: p.name,
      fingerprint: FINGERPRINT,
    }),
  );
  const text = lines.join("\n");
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// ---------------- mihomo ----------------

function mihomoProxy(p: SubscriptionProxy) {
  return {
    name: p.name,
    type: "vless",
    server: p.host,
    port: p.port,
    uuid: p.credential,
    network: "tcp",
    udp: true,
    tls: true,
    ...(p.flow ? { flow: p.flow } : {}),
    servername: p.security.serverName,
    "client-fingerprint": FINGERPRINT,
    "reality-opts": { "public-key": p.security.publicKey, "short-id": p.security.shortId },
  };
}

/**
 * 代理追加到模板的顶层 proxies；proxy-groups 用 mihomo 原生的 include-all-proxies 引用全部代理。
 */
export function renderMihomo(proxies: readonly SubscriptionProxy[], template: string): string {
  const doc = parse(template) as Record<string, unknown>;
  const existing = Array.isArray(doc.proxies) ? doc.proxies : [];
  doc.proxies = [...existing, ...uniqueNames(proxies).map(mihomoProxy)];
  return stringify(doc, { lineWidth: 0 });
}

// ---------------- sing-box ----------------

function singBoxOutbound(p: SubscriptionProxy) {
  return {
    type: "vless",
    tag: p.name,
    server: p.host,
    server_port: p.port,
    uuid: p.credential,
    ...(p.flow ? { flow: p.flow } : {}),
    tls: {
      enabled: true,
      server_name: p.security.serverName,
      utls: { enabled: true, fingerprint: FINGERPRINT },
      reality: { enabled: true, public_key: p.security.publicKey, short_id: p.security.shortId },
    },
  };
}

type Json = Record<string, unknown>;

/**
 * 代理追加到 outbounds 末尾；selector/urltest 的 outbounds 中的 "{all}" 展开为全部代理的 tag。
 */
export function renderSingBox(proxies: readonly SubscriptionProxy[], template: string): string {
  const config = JSON.parse(template) as Json;
  const list = uniqueNames(proxies);
  const tags = list.map((p) => p.name);
  const outbounds = (Array.isArray(config.outbounds) ? config.outbounds : []) as Json[];
  config.outbounds = [
    ...outbounds.map((o) =>
      Array.isArray(o.outbounds) && o.outbounds.includes(SING_BOX_ALL)
        ? { ...o, outbounds: o.outbounds.flatMap((t: unknown) => (t === SING_BOX_ALL ? tags : [t])) }
        : o,
    ),
    ...list.map(singBoxOutbound),
  ];
  return JSON.stringify(config, null, 2);
}

// ---------------- Xray JSON ----------------

function xrayOutbound(p: SubscriptionProxy) {
  return {
    tag: "proxy",
    protocol: "vless",
    settings: {
      vnext: [
        {
          address: p.host,
          port: p.port,
          users: [{ id: p.credential, encryption: "none", ...(p.flow ? { flow: p.flow } : {}) }],
        },
      ],
    },
    streamSettings: {
      network: "raw",
      security: "reality",
      realitySettings: {
        serverName: p.security.serverName,
        fingerprint: FINGERPRINT,
        publicKey: p.security.publicKey,
        shortId: p.security.shortId,
      },
    },
  };
}

/**
 * 每个代理生成一份完整的客户端配置（v2rayNG 按 JSON 数组导入，名称取 remarks）；
 * 代理出站以 tag "proxy" 插入到模板 outbounds 的最前面，成为默认出站。
 */
export function renderXray(proxies: readonly SubscriptionProxy[], template: string): string {
  const base = JSON.parse(template) as Json;
  const outbounds = (Array.isArray(base.outbounds) ? base.outbounds : []) as Json[];
  const configs = uniqueNames(proxies).map((p) => ({
    ...base,
    remarks: p.name,
    outbounds: [xrayOutbound(p), ...outbounds],
  }));
  return JSON.stringify(configs, null, 2);
}

// ---------------- 汇总 ----------------

export const CONTENT_TYPES: Record<SubscriptionFormat, string> = {
  mihomo: "text/yaml; charset=utf-8",
  "sing-box": "application/json; charset=utf-8",
  links: "text/plain; charset=utf-8",
  xray: "application/json; charset=utf-8",
};

export const FILE_EXTENSIONS: Record<SubscriptionFormat, string> = {
  mihomo: "yaml",
  "sing-box": "json",
  links: "txt",
  xray: "json",
};

/**
 * 渲染订阅正文。proxies 为空时由调用方传入占位节点；
 * templates 中缺少的格式使用内置模板。
 */
export function renderSubscription(
  format: SubscriptionFormat,
  proxies: readonly SubscriptionProxy[],
  templates: Partial<Record<TemplateFormat, string>> = {},
): string {
  switch (format) {
    case "links":
      return renderLinks(proxies);
    case "mihomo":
      return renderMihomo(proxies, templates.mihomo ?? BUILTIN_TEMPLATES.mihomo);
    case "sing-box":
      return renderSingBox(proxies, templates["sing-box"] ?? BUILTIN_TEMPLATES["sing-box"]);
    case "xray":
      return renderXray(proxies, templates.xray ?? BUILTIN_TEMPLATES.xray);
  }
}

/** 校验管理员覆盖的模板；返回错误码，合法时返回 null */
export function validateTemplate(format: TemplateFormat, body: string): string | null {
  try {
    if (format === "mihomo") {
      const doc = parseDocument(body);
      if (doc.errors.length > 0) return "invalid_yaml";
      const value = doc.toJS() as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_yaml";
      const groups = (value as Json)["proxy-groups"];
      if (groups !== undefined && !Array.isArray(groups)) return "invalid_template";
      return null;
    }
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_json";
    const config = value as Json;
    if (!Array.isArray(config.outbounds)) return "invalid_template";
    if (format === "sing-box") {
      const hasAll = (config.outbounds as Json[]).some(
        (o) => Array.isArray(o?.outbounds) && o.outbounds.includes(SING_BOX_ALL),
      );
      if (!hasAll) return "missing_all_placeholder";
    }
    if (format === "xray" && (config.outbounds as Json[]).some((o) => o?.tag === "proxy")) return "proxy_tag_reserved";
    return null;
  } catch {
    return format === "mihomo" ? "invalid_yaml" : "invalid_json";
  }
}
