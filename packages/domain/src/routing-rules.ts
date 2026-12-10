import { isIpv4MappedIpv6, isValidIpCidr, parseIpv4Bytes, parseIpv6Groups } from "./ip.ts";

export const BUILTIN_OUTBOUND_TAGS = ["direct", "block"] as const;
export type BuiltinOutboundTag = (typeof BUILTIN_OUTBOUND_TAGS)[number];

export const ROUTING_RULE_ACTIONS = ["direct", "block", "outbound"] as const;
export type RoutingRuleAction = (typeof ROUTING_RULE_ACTIONS)[number];

export const ROUTING_PROTOCOLS = ["http", "tls", "quic", "bittorrent"] as const;
export type RoutingProtocol = (typeof ROUTING_PROTOCOLS)[number];

export const MAX_EFFECTIVE_RULES_PER_NODE = 100;
export const MAX_MATCH_ITEMS = 200;

export type RoutingRuleMatch = {
  domains?: string[];
  ips?: string[];
  ports?: string;
  protocols?: string[];
  inboundIds?: string[];
};

export type RoutingRuleRecord = {
  id: string;
  nodeId: string | null;
  enabled: boolean;
  priority: number;
  match: RoutingRuleMatch;
  action: RoutingRuleAction;
  outboundId: string | null;
  createdAt?: number;
};

export type CompiledRoutingRule = {
  domains?: string[];
  ips?: string[];
  ports?: string;
  protocols?: string[];
  inboundTags?: string[];
  outboundTag: string;
};

export type DomainStrategy = "AsIs" | "IPIfNonMatch";

function compareRules(a: RoutingRuleRecord, b: RoutingRuleRecord): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const ca = a.createdAt ?? 0;
  const cb = b.createdAt ?? 0;
  if (ca !== cb) return ca - cb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 编译某个节点的分层路由规则（第 3 层节点级规则 → 第 4 层全局自定义规则）。
 * 若提供了 validInboundIds，会自动过滤失效入站；若规则原本限定了 inboundIds 但全部失效，则跳过该规则，避免退化为全匹配。
 */
export function compileNodeRoutingRules(
  nodeId: string,
  rules: readonly RoutingRuleRecord[],
  validInboundIds?: ReadonlySet<string>,
): CompiledRoutingRule[] {
  const nodeRules = rules.filter((r) => r.enabled && r.nodeId === nodeId).sort(compareRules);
  const globalRules = rules.filter((r) => r.enabled && r.nodeId === null).sort(compareRules);

  const compiled: CompiledRoutingRule[] = [];
  for (const r of [...nodeRules, ...globalRules]) {
    const outboundTag = r.action === "outbound" ? r.outboundId : r.action;
    if (!outboundTag) continue;

    let inboundTags: string[] | undefined;
    if (r.nodeId === nodeId && r.match.inboundIds && r.match.inboundIds.length > 0) {
      const filtered = validInboundIds
        ? r.match.inboundIds.filter((id) => validInboundIds.has(id))
        : [...r.match.inboundIds];
      if (filtered.length === 0) continue;
      inboundTags = filtered;
    }

    const domains = r.match.domains && r.match.domains.length > 0 ? [...r.match.domains] : undefined;
    const ips = r.match.ips && r.match.ips.length > 0 ? [...r.match.ips] : undefined;
    const ports = r.match.ports && r.match.ports.trim().length > 0 ? r.match.ports.trim() : undefined;
    const protocols = r.match.protocols && r.match.protocols.length > 0 ? [...r.match.protocols] : undefined;

    if (!domains && !ips && !ports && !protocols && !inboundTags) continue;

    compiled.push({
      ...(domains ? { domains } : {}),
      ...(ips ? { ips } : {}),
      ...(ports ? { ports } : {}),
      ...(protocols ? { protocols } : {}),
      ...(inboundTags ? { inboundTags } : {}),
      outboundTag,
    });
  }
  return compiled;
}

/**
 * 自动判定 Xray routing.domainStrategy：
 * 1) 节点第 3/4 层生效规则包含任意 ips 条件（IP/CIDR 或 geoip:），或
 * 2) 节点存在自定义出站且开启「屏蔽内网」（自定义出站缺少 freedom 的 finalRules，需解析域名使第 1/2 层 IP 规则生效）
 * 时切为 IPIfNonMatch，否则维持 AsIs。
 */
export function computeDomainStrategy(
  rules: readonly Pick<CompiledRoutingRule, "ips">[],
  options?: { hasCustomOutbounds?: boolean; blockPrivate?: boolean },
): DomainStrategy {
  if (options?.hasCustomOutbounds && options?.blockPrivate) return "IPIfNonMatch";
  return rules.some((r) => (r.ips?.length ?? 0) > 0) ? "IPIfNonMatch" : "AsIs";
}

/**
 * 收集节点实际引用的自定义出站 ID（不含内置 direct / block），去重并按字典序排列。
 */
export function collectReferencedOutboundIds(
  defaultOutboundId: string | null | undefined,
  rules: readonly Pick<CompiledRoutingRule, "outboundTag">[],
): string[] {
  const ids = new Set<string>();
  const isCustom = (tag: string | null | undefined): tag is string =>
    Boolean(tag && tag !== "direct" && tag !== "block");

  if (isCustom(defaultOutboundId)) ids.add(defaultOutboundId);
  for (const r of rules) {
    if (isCustom(r.outboundTag)) ids.add(r.outboundTag);
  }
  return [...ids].sort();
}

/**
 * 检查主机名或 IP 字面量是否为本机回环/未指定地址，用于拒绝所有自定义出站指向本机。
 * 使用严格的 RFC 4291 IPv6 解析以拦截 0::1、::0001、0:0:0:0:0:ffff:127.0.0.1 等变形写法。
 */
export function isLoopbackHost(raw: string): boolean {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const v4 = parseIpv4Bytes(host);
  if (v4) {
    return v4[0] === 127 || v4[0] === 0;
  }

  const v6 = parseIpv6Groups(host);
  if (v6) {
    const firstSixZero = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0;
    // ::/128 或 ::1/128
    if (firstSixZero && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return true;
    // IPv4 映射 IPv6 (::ffff:127.0.0.0/104, ::ffff:0.0.0.0/104)
    if (isIpv4MappedIpv6(v6)) {
      const firstOctet = v6[6]! >> 8;
      return firstOctet === 127 || firstOctet === 0;
    }
    // IPv4 兼容 IPv6 (::127.0.0.1, ::7f00:1)
    if (firstSixZero) {
      const firstOctet = v6[6]! >> 8;
      if (firstOctet === 127) return true;
    }
  }
  return false;
}

const GEOSITE_PATTERN = /^geosite:[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.-]+)?$/;
const GEOIP_PATTERN = /^geoip:!?[A-Za-z0-9_.-]+$/;
const CONTROL_OR_SPACE = /[\s\x00-\x1f\x7f]/;

/**
 * 校验 Xray 路由规则中的单条 domain 匹配项，防止非法前缀或无效正则导致全节点 xray -test 失败。
 * 支持：geosite:<name>[@attr]、domain:<host>、full:<host>、keyword:<text>、regexp:<expr> 或普通域名/子串。
 */
export function isValidRoutingDomain(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 256 || CONTROL_OR_SPACE.test(s)) return false;
  if (s.startsWith("geosite:")) return GEOSITE_PATTERN.test(s);
  if (s.startsWith("regexp:")) {
    const expr = s.slice(7);
    if (!expr) return false;
    try {
      new RegExp(expr);
      return true;
    } catch {
      return false;
    }
  }
  if (s.startsWith("domain:") || s.startsWith("full:")) {
    const host = s.slice(s.indexOf(":") + 1);
    return (
      host.length > 0 &&
      host.length <= 253 &&
      /^[A-Za-z0-9.-]+$/.test(host) &&
      !host.startsWith(".") &&
      !host.endsWith(".")
    );
  }
  if (s.startsWith("keyword:")) {
    return s.length > 8;
  }
  if (s.includes(":")) return false;
  return /^[A-Za-z0-9._-]+$/.test(s);
}

/**
 * 校验 Xray 路由规则中的单条 ip 匹配项：严格 IPv4/IPv6（含可选 CIDR）或 geoip:<name>。
 */
export function isValidRoutingIp(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 256 || CONTROL_OR_SPACE.test(s)) return false;
  if (s.startsWith("geoip:")) return GEOIP_PATTERN.test(s);
  return isValidIpCidr(s);
}
