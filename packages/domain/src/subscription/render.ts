import { parse, parseDocument, stringify } from "yaml";
import { hysteria2Link, vlessRealityLink, vlessTlsLink } from "../share-link.ts";
import { type Capability, type SubscriptionFormat, type TemplateFormat, supports } from "./formats.ts";
import { BUILTIN_TEMPLATES } from "./templates.ts";

export type RealityClientSecurity = { type: "reality"; serverName: string; publicKey: string; shortId: string };

/**
 * TLS 入站的客户端参数。pin 为自签证书（ADR-0002）：sha256 是叶子证书 DER 的 SHA-256（小写 hex），
 * pem 是证书本身（sing-box 以内联 PEM 固定）。pin 为 null 表示证书由公共 CA 签发（M4b）。
 */
export type TlsClientSecurity = {
  type: "tls";
  serverName: string;
  pin: { sha256: string; pem: string } | null;
};

export type XhttpMode = "auto" | "packet-up";
export type VlessTransport =
  { type: "raw" } | { type: "xhttp"; path: string; mode?: XhttpMode } | { type: "ws"; path: string };

type ProxyBase = {
  /** {节点名} {入站名} */
  name: string;
  host: string;
  port: number;
  credential: string;
};

export type VlessProxy = ProxyBase & {
  protocol: "vless";
  flow: string;
  transport: VlessTransport;
  security: RealityClientSecurity | TlsClientSecurity;
};

/**
 * hopPorts：UDP 端口跳跃范围，节点上的转发已生效时才会出现。各格式的写法：mihomo `ports`、
 * sing-box `server_ports`、分享链接 `mport`；Xray JSON 不写入（仍连接入站端口本身）。
 */
export type Hysteria2Proxy = ProxyBase & {
  protocol: "hysteria2";
  security: TlsClientSecurity;
  hopPorts?: { start: number; end: number };
};

/** 订阅中的一个代理（一个入站） */
export type SubscriptionProxy = VlessProxy | Hysteria2Proxy;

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
    transport: { type: "raw" },
    security: {
      type: "reality",
      serverName: "invalid",
      publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
      shortId: "",
    },
  };
}

/** 代理在订阅中需要的能力，用于按能力矩阵过滤 */
export function requiredCapabilities(p: SubscriptionProxy): Capability[] {
  if (p.protocol === "hysteria2") return p.security.pin ? ["hysteria2", "pin-hysteria2"] : ["hysteria2"];
  const transport: Capability =
    p.transport.type === "raw" ? "vless-reality" : p.transport.type === "ws" ? "vless-ws" : "vless-xhttp";
  return p.security.type === "tls" && p.security.pin ? [transport, "pin-vless"] : [transport];
}

export function filterForFormat(proxies: readonly SubscriptionProxy[], format: SubscriptionFormat) {
  return proxies.filter((p) => supports(format, requiredCapabilities(p)));
}

/** 同名代理（或与模板中已有名称/tag 冲突时）在多数客户端中报错：追加序号去重 */
function uniqueNames(proxies: readonly SubscriptionProxy[], reserved?: ReadonlySet<string>): SubscriptionProxy[] {
  const used = new Set(reserved);
  return proxies.map((p) => {
    let candidate = p.name;
    let n = 2;
    while (used.has(candidate)) {
      candidate = `${p.name} ${n++}`;
    }
    used.add(candidate);
    return candidate === p.name ? p : { ...p, name: candidate };
  });
}

// ---------------- 分享链接 ----------------

function shareLink(p: SubscriptionProxy): string {
  if (p.protocol === "hysteria2") {
    return hysteria2Link({
      credential: p.credential,
      host: p.host,
      port: p.port,
      serverName: p.security.serverName,
      pinSha256: p.security.pin?.sha256 ?? null,
      name: p.name,
      ...(p.hopPorts ? { hopPorts: p.hopPorts } : {}),
    });
  }
  if (p.security.type === "reality") {
    return vlessRealityLink({
      credential: p.credential,
      host: p.host,
      port: p.port,
      flow: p.flow,
      serverName: p.security.serverName,
      publicKey: p.security.publicKey,
      shortId: p.security.shortId,
      name: p.name,
      fingerprint: FINGERPRINT,
    });
  }
  if (p.transport.type === "raw") throw new Error("vless raw transport requires reality");
  return vlessTlsLink({
    credential: p.credential,
    host: p.host,
    port: p.port,
    transport: p.transport,
    serverName: p.security.serverName,
    pinSha256: p.security.pin?.sha256 ?? null,
    name: p.name,
    fingerprint: FINGERPRINT,
  });
}

export function renderLinks(proxies: readonly SubscriptionProxy[]): string {
  const text = uniqueNames(proxies).map(shareLink).join("\n");
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// ---------------- mihomo ----------------

function mihomoTls(security: TlsClientSecurity) {
  return {
    sni: security.serverName,
    ...(security.pin ? { fingerprint: security.pin.sha256 } : {}),
  };
}

function mihomoProxy(p: SubscriptionProxy) {
  const base = { name: p.name, server: p.host, port: p.port };
  if (p.protocol === "hysteria2") {
    const { sni, ...pin } = mihomoTls(p.security);
    const ports = p.hopPorts ? { ports: `${p.hopPorts.start}-${p.hopPorts.end}` } : {};
    return { ...base, ...ports, type: "hysteria2", password: p.credential, sni, alpn: ["h3"], ...pin };
  }
  const vless = { ...base, type: "vless", uuid: p.credential, udp: true, tls: true };
  if (p.security.type === "reality") {
    return {
      ...vless,
      network: "tcp",
      ...(p.flow ? { flow: p.flow } : {}),
      servername: p.security.serverName,
      "client-fingerprint": FINGERPRINT,
      "reality-opts": { "public-key": p.security.publicKey, "short-id": p.security.shortId },
    };
  }
  const { sni, ...pin } = mihomoTls(p.security);
  const transport =
    p.transport.type === "ws"
      ? { network: "ws", "ws-opts": { path: p.transport.path, headers: { Host: sni } } }
      : p.transport.type === "xhttp"
        ? {
            network: "xhttp",
            "xhttp-opts": { host: sni, path: p.transport.path, mode: p.transport.mode ?? "auto" },
          }
        : { network: "tcp" };
  return { ...vless, ...transport, servername: sni, "client-fingerprint": FINGERPRINT, ...pin };
}

/**
 * 代理追加到模板的顶层 proxies；proxy-groups 用 mihomo 原生的 include-all-proxies 引用全部代理。
 */
export function renderMihomo(proxies: readonly SubscriptionProxy[], template: string): string {
  const doc = parse(template) as Record<string, unknown>;
  const existing = Array.isArray(doc.proxies) ? doc.proxies : [];
  const groups = Array.isArray(doc["proxy-groups"]) ? doc["proxy-groups"] : [];
  const reserved = new Set<string>();
  for (const item of [...existing, ...groups]) {
    if (item && typeof item === "object" && typeof (item as Json).name === "string") {
      reserved.add((item as Json).name as string);
    }
  }
  doc.proxies = [...existing, ...uniqueNames(proxies, reserved).map(mihomoProxy)];
  return stringify(doc, { lineWidth: 0 });
}

// ---------------- sing-box ----------------

/** 自签证书以内联 PEM 作为信任根（全版本可用），并按 server_name 校验 */
function singBoxTls(security: TlsClientSecurity, alpn?: string[]) {
  return {
    enabled: true,
    server_name: security.serverName,
    ...(alpn ? { alpn } : {}),
    ...(security.pin ? { certificate: security.pin.pem.trim() } : {}),
  };
}

function singBoxOutbound(p: SubscriptionProxy) {
  const base = { tag: p.name, server: p.host, server_port: p.port };
  if (p.protocol === "hysteria2") {
    const ports = p.hopPorts ? { server_ports: [`${p.hopPorts.start}:${p.hopPorts.end}`] } : {};
    return { type: "hysteria2", ...base, ...ports, password: p.credential, tls: singBoxTls(p.security, ["h3"]) };
  }
  if (p.security.type === "reality") {
    return {
      type: "vless",
      ...base,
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
  // 官方 sing-box 不支持 XHTTP，按能力矩阵过滤后不应进入此分支
  if (p.transport.type === "xhttp") throw new Error("sing-box does not support xhttp");
  const path = p.transport.type === "raw" ? "/" : p.transport.path;
  return {
    type: "vless",
    ...base,
    uuid: p.credential,
    tls: { ...singBoxTls(p.security), utls: { enabled: true, fingerprint: FINGERPRINT } },
    transport: { type: "ws", path, headers: { Host: p.security.serverName } },
  };
}

type Json = Record<string, unknown>;

/**
 * 代理追加到 outbounds 末尾；selector/urltest 的 outbounds 中的 "{all}" 展开为全部代理的 tag。
 */
export function renderSingBox(proxies: readonly SubscriptionProxy[], template: string): string {
  const config = JSON.parse(template) as Json;
  const outbounds = (Array.isArray(config.outbounds) ? config.outbounds : []).filter(
    (o): o is Json => o !== null && typeof o === "object" && !Array.isArray(o),
  );
  const reserved = new Set<string>();
  for (const o of outbounds) {
    if (typeof o.tag === "string") reserved.add(o.tag);
  }
  const list = uniqueNames(proxies, reserved);
  const tags = list.map((p) => p.name);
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

function xrayTls(security: TlsClientSecurity, alpn?: string[]) {
  return {
    serverName: security.serverName,
    fingerprint: FINGERPRINT,
    ...(alpn ? { alpn } : {}),
    ...(security.pin ? { pinnedPeerCertSha256: security.pin.sha256 } : {}),
  };
}

function xrayOutbound(p: SubscriptionProxy) {
  if (p.protocol === "hysteria2") {
    return {
      tag: "proxy",
      protocol: "hysteria",
      settings: { version: 2, address: p.host, port: p.port },
      streamSettings: {
        network: "hysteria",
        security: "tls",
        tlsSettings: xrayTls(p.security, ["h3"]),
        hysteriaSettings: { version: 2, auth: p.credential },
      },
    };
  }
  const settings = {
    vnext: [
      {
        address: p.host,
        port: p.port,
        users: [{ id: p.credential, encryption: "none", ...(p.flow ? { flow: p.flow } : {}) }],
      },
    ],
  };
  if (p.security.type === "reality") {
    return {
      tag: "proxy",
      protocol: "vless",
      settings,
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
  const transport =
    p.transport.type === "ws"
      ? { network: "ws", wsSettings: { path: p.transport.path, host: p.security.serverName } }
      : p.transport.type === "xhttp"
        ? {
            network: "xhttp",
            xhttpSettings: { host: p.security.serverName, path: p.transport.path, mode: p.transport.mode ?? "auto" },
          }
        : { network: "raw" };
  return {
    tag: "proxy",
    protocol: "vless",
    settings,
    streamSettings: { ...transport, security: "tls", tlsSettings: xrayTls(p.security) },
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
    const items = config.outbounds as unknown[];
    if (items.some((o) => o === null || typeof o !== "object" || Array.isArray(o))) return "invalid_template";
    const outbounds = items as Json[];
    if (format === "sing-box") {
      const hasAll = outbounds.some((o) => Array.isArray(o.outbounds) && o.outbounds.includes(SING_BOX_ALL));
      if (!hasAll) return "missing_all_placeholder";
    }
    if (format === "xray" && outbounds.some((o) => o.tag === "proxy")) return "proxy_tag_reserved";
    return null;
  } catch {
    return format === "mihomo" ? "invalid_yaml" : "invalid_json";
  }
}
