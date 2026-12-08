import {
  type SubscriptionFormat,
  type SubscriptionProxy,
  TEMPLATE_FORMATS,
  type TemplateFormat,
  type UserStatus,
  effectivePeriod,
  filterForFormat,
  placeholderProxy,
  userStatus,
} from "@airnode/domain";
import type { HopRule } from "@airnode/protocol";
import { asc, eq, inArray } from "drizzle-orm";
import type { Locale } from "../shared/settings.ts";
import { getDb, schema } from "./db/index.ts";
import { isStagingDirectory, readCertificateSettings } from "./certificate-settings.ts";
import { nodeHostnames } from "./certificates.ts";
import { leafPem } from "./lib/x509.ts";
import { readSettings } from "./settings.ts";
import { overCapNodeIds } from "./node-traffic.ts";
import { chunks, usageOf } from "./usage.ts";

type UserRow = typeof schema.user.$inferSelect;

/** 订阅令牌 → 用户；未知令牌（含已重置的旧令牌）返回 null */
export async function userByToken(d1: D1Database, token: string): Promise<UserRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await getDb(d1).select().from(schema.user).where(eq(schema.user.subscriptionToken, token)).get();
  return row ?? null;
}

/** 用户的当前状态与周期信息（门户与订阅共用） */
export async function userView(
  d1: D1Database,
  user: UserRow,
  now = Date.now(),
  prefetchedSettings?: Awaited<ReturnType<typeof readSettings>>,
) {
  const settings = prefetchedSettings ?? (await readSettings(d1));
  const usage = await usageOf(d1, [user], settings.timezone, now);
  const usageBytes = usage.get(user.id) ?? 0;
  const expiresAt = user.expiresAt?.getTime() ?? null;
  const status = userStatus({ disabled: user.disabled, expiresAt, quotaBytes: user.quotaBytes, usageBytes }, now);
  const period = effectivePeriod(
    user.resetCycle,
    user.periodAnchor.getTime(),
    now,
    settings.timezone,
    user.usageResetAt?.getTime() ?? null,
  );
  return { status, usageBytes, expiresAt, period, settings };
}

type InboundRow = typeof schema.inbound.$inferSelect;
type CertRow = Pick<
  typeof schema.certificate.$inferSelect,
  "hostname" | "certPem" | "fingerprintSha256" | "dnsNames" | "acmeDirectory" | "deployedAt"
>;

export type NodeCertificates = { selfSigned: CertRow | null; acme: CertRow | null };

type TlsEndpoint = {
  /** 域名端点（ACME / CDN）只生成一条代理；自签证书的纯 IP 端点随节点单栈/双栈生成一或两条 */
  hosts: { host: string; suffix: string }[];
  serverName: string;
  pin: { sha256: string; pem: string } | null;
};

/** 节点在纯 IP 场景下要下发的地址列表：单栈不加后缀，双栈拆为 IPv4（在前）与 IPv6 */
function rawIpHosts(ipv4: string | null, ipv6: string | null): { host: string; suffix: string }[] {
  if (ipv4 && ipv6) {
    return [
      { host: ipv4, suffix: " IPv4" },
      { host: ipv6, suffix: " IPv6" },
    ];
  }
  if (ipv4) return [{ host: ipv4, suffix: "" }];
  if (ipv6) return [{ host: ipv6, suffix: "" }];
  return [];
}

/**
 * TLS 入站在订阅中的地址与证书校验方式（ADR-0002），绝不降级为 insecure：
 * - 经 CDN：CDN 主机名，由 Cloudflare 边缘证书校验；回源要求节点证书由公共 CA 签发且已生效（staging 证书会被拒绝）。
 * - 控制面签发的证书已在节点生效：直连主机名；正式环境按公共 CA 校验，staging 环境按叶子证书指纹固定。
 * - 否则使用自签证书并按指纹固定（按节点单栈/双栈输出原始 IP）；节点还没有任何证书时为 null。
 */
function tlsEndpoint(
  inbound: InboundRow,
  ips: { ipv4: string | null; ipv6: string | null },
  certs: NodeCertificates,
  cdnHost: string | null,
): TlsEndpoint | null {
  const acme = certs.acme?.deployedAt ? certs.acme : null;
  if (inbound.cdn) {
    if (!acme || !cdnHost || isStagingDirectory(acme.acmeDirectory) || !acme.dnsNames?.includes(cdnHost)) return null;
    return { hosts: [{ host: cdnHost, suffix: "" }], serverName: cdnHost, pin: null };
  }
  if (acme) {
    const pem = leafPem(acme.certPem);
    const pin = isStagingDirectory(acme.acmeDirectory) && pem ? { sha256: acme.fingerprintSha256, pem } : null;
    return { hosts: [{ host: acme.hostname, suffix: "" }], serverName: acme.hostname, pin };
  }
  const self = certs.selfSigned;
  if (!self) return null;
  const hosts = rawIpHosts(ips.ipv4, ips.ipv6);
  if (hosts.length === 0) return null;
  return { hosts, serverName: self.hostname, pin: { sha256: self.fingerprintSha256, pem: self.certPem } };
}

/** 入站 → 订阅中的一条或多条代理（双栈纯 IP 场景拆为 IPv4/IPv6 两条）；无法安全连接时返回空数组 */
export function toProxies(
  inbound: InboundRow,
  node: {
    name: string;
    publicIpv4: string | null;
    publicIpv6: string | null;
    /** 当前 Zone 直连 DNS 已同步时的直连主机名；VLESS-Reality 据此走域名双栈 */
    directHost?: string | null;
    cdnHost?: string | null;
    activeHops?: readonly HopRule[];
  },
  certs: NodeCertificates,
  credential: string,
): SubscriptionProxy[] {
  const baseName = `${node.name} ${inbound.name}`;
  if (inbound.security.type === "reality") {
    const hosts = node.directHost
      ? [{ host: node.directHost, suffix: "" }]
      : rawIpHosts(node.publicIpv4, node.publicIpv6);
    const reality = inbound.security;
    return hosts.map(({ host, suffix }) => ({
      name: `${baseName}${suffix}`,
      host,
      port: inbound.port,
      credential,
      protocol: "vless" as const,
      flow: inbound.flow,
      transport: { type: "raw" as const },
      security: {
        type: "reality" as const,
        serverName: reality.serverNames[0] ?? "",
        publicKey: reality.publicKey,
        shortId: reality.shortIds[0] ?? "",
      },
    }));
  }
  const endpoint = tlsEndpoint(inbound, { ipv4: node.publicIpv4, ipv6: node.publicIpv6 }, certs, node.cdnHost ?? null);
  if (!endpoint) return [];
  const security = { type: "tls" as const, serverName: endpoint.serverName, pin: endpoint.pin };
  switch (inbound.transport.type) {
    case "hysteria": {
      // 端口跳跃只在节点上的转发已生效后写入：否则客户端会跳到不可达的端口
      const hop = inbound.transport.hopPorts;
      const active =
        hop && node.activeHops?.some((r) => r.start === hop.start && r.end === hop.end && r.port === inbound.port);
      return endpoint.hosts.map(({ host, suffix }) => ({
        name: `${baseName}${suffix}`,
        host,
        port: inbound.port,
        credential,
        protocol: "hysteria2" as const,
        security,
        ...(active ? { hopPorts: { start: hop.start, end: hop.end } } : {}),
      }));
    }
    case "xhttp":
    case "ws": {
      // XHTTP 经 Cloudflare CDN 时显式使用 packet-up：上下行拆分为独立 HTTP 请求，规避 CDN 对流式请求体的缓冲限制
      const transport =
        inbound.transport.type === "xhttp"
          ? {
              type: "xhttp" as const,
              path: inbound.transport.path,
              ...(inbound.cdn ? { mode: "packet-up" as const } : {}),
            }
          : { type: "ws" as const, path: inbound.transport.path };
      return endpoint.hosts.map(({ host, suffix }) => ({
        name: `${baseName}${suffix}`,
        host,
        port: inbound.port,
        credential,
        protocol: "vless" as const,
        flow: "",
        transport,
        security,
      }));
    }
    default:
      return [];
  }
}

export type UserProxies = {
  proxies: SubscriptionProxy[];
  /** 因节点超限而隐藏的代理数（ADR-0007） */
  hiddenOverCap: number;
};

/** 用户经节点组可用的全部入站，按节点与入站顺序排列；节点尚无公网 IP 时跳过，超限的节点隐藏 */
export async function userProxies(
  d1: D1Database,
  user: UserRow,
  now = Date.now(),
  prefetchedTimezone?: string,
): Promise<UserProxies> {
  const db = getDb(d1);
  const [rows, { zone }] = await Promise.all([
    db
      .selectDistinct({
        inbound: schema.inbound,
        node: {
          id: schema.node.id,
          name: schema.node.name,
          publicIpv4: schema.node.publicIpv4,
          publicIpv6: schema.node.publicIpv6,
          dnsLabel: schema.node.dnsLabel,
          dnsSyncedZone: schema.node.dnsSyncedZone,
          activeHops: schema.node.activeHops,
          createdAt: schema.node.createdAt,
        },
      })
      .from(schema.userNodeGroup)
      .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
      .innerJoin(schema.node, eq(schema.node.id, schema.nodeGroupMember.nodeId))
      .innerJoin(schema.inbound, eq(schema.inbound.nodeId, schema.node.id))
      .where(eq(schema.userNodeGroup.userId, user.id))
      .orderBy(asc(schema.node.createdAt), asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
    readCertificateSettings(d1),
  ]);
  const nodeIds = [...new Set(rows.map((r) => r.node.id))];
  const [certRows, overCap] =
    nodeIds.length === 0
      ? [[], new Set<string>()]
      : await Promise.all([
          Promise.all(
            chunks(nodeIds, 90).map((part) =>
              db.select().from(schema.certificate).where(inArray(schema.certificate.nodeId, part)),
            ),
          ).then((r) => r.flat()),
          (prefetchedTimezone ? Promise.resolve(prefetchedTimezone) : readSettings(d1).then((s) => s.timezone)).then(
            (tz) => overCapNodeIds(d1, tz, now, nodeIds),
          ),
        ]);
  const certsOf = (nodeId: string): NodeCertificates => ({
    selfSigned: certRows.find((c) => c.nodeId === nodeId && c.source === "self-signed") ?? null,
    acme: certRows.find((c) => c.nodeId === nodeId && c.source === "acme") ?? null,
  });
  let hiddenOverCap = 0;
  const proxies = rows.flatMap(({ inbound, node }) => {
    if (!node.publicIpv4 && !node.publicIpv6) return [];
    if (overCap.has(node.id)) {
      hiddenOverCap++;
      return [];
    }
    const hosts = zone && node.dnsLabel ? nodeHostnames(node.dnsLabel, zone.name) : null;
    const directHost = hosts && node.dnsSyncedZone === zone!.id ? hosts.direct : null;
    return toProxies(
      inbound,
      {
        name: node.name,
        publicIpv4: node.publicIpv4,
        publicIpv6: node.publicIpv6,
        directHost,
        cdnHost: hosts?.cdn ?? null,
        activeHops: node.activeHops,
      },
      certsOf(node.id),
      user.proxyCredential,
    );
  });
  return { proxies, hiddenOverCap };
}

const REASONS: Record<Locale, Record<Exclude<UserStatus, "active"> | "no_nodes" | "node_over_cap", string>> = {
  zh: {
    disabled: "⚠️ 用户已禁用",
    expired: "⚠️ 已到期",
    over_quota: "⚠️ 已超额",
    no_nodes: "⚠️ 暂无可用节点",
    node_over_cap: "⚠️ 节点流量已达上限",
  },
  en: {
    disabled: "⚠️ User disabled",
    expired: "⚠️ Expired",
    over_quota: "⚠️ Over quota",
    no_nodes: "⚠️ No nodes available",
    node_over_cap: "⚠️ Node traffic cap reached",
  },
};

/** 订阅中实际输出的代理：不可用用户或没有可用入站时为一个写明原因的占位节点 */
export function subscriptionProxies(
  status: UserStatus,
  { proxies, hiddenOverCap }: UserProxies,
  format: SubscriptionFormat,
  locale: Locale,
): SubscriptionProxy[] {
  if (status !== "active") return [placeholderProxy(REASONS[locale][status])];
  const list = filterForFormat(proxies, format);
  if (list.length > 0) return list;
  // 全部可用节点都超限时写明原因
  return [placeholderProxy(REASONS[locale][hiddenOverCap > 0 ? "node_over_cap" : "no_nodes"])];
}

export async function readTemplates(d1: D1Database): Promise<Partial<Record<TemplateFormat, string>>> {
  const rows = await getDb(d1).select().from(schema.subscriptionTemplate);
  return Object.fromEntries(
    rows.filter((r) => (TEMPLATE_FORMATS as readonly string[]).includes(r.format)).map((r) => [r.format, r.body]),
  );
}
