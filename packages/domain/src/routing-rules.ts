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
 * 节点第 3/4 层生效规则包含任意 ips 条件（IP/CIDR 或 geoip:）时切为 IPIfNonMatch，否则维持 AsIs。
 */
export function computeDomainStrategy(rules: readonly Pick<CompiledRoutingRule, "ips">[]): DomainStrategy {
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
 * 检查主机名或 IP 字面量是否为本机回环/未指定地址，用于拒绝 SOCKS/HTTP 出站指向本机。
 */
export function isLoopbackHost(raw: string): boolean {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  // IPv4 127.0.0.0/8 or 0.0.0.0/8
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    return a === 127 || a === 0;
  }
  // IPv4-mapped IPv6 ::ffff:127.x.x.x or ::ffff:7fxx:xxxx
  if (host.startsWith("::ffff:")) {
    const tail = host.slice(7);
    if (isLoopbackHost(tail)) return true;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const firstOctet = hi >> 8;
      if (firstOctet === 127 || firstOctet === 0) return true;
    }
  }
  return false;
}
