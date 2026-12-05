import {
  type SubscriptionFormat,
  type SubscriptionProxy,
  TEMPLATE_FORMATS,
  type TemplateFormat,
  type UserStatus,
  currentPeriod,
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
import { usageOf } from "./usage.ts";

type UserRow = typeof schema.user.$inferSelect;

/** 订阅令牌 → 用户；未知令牌（含已重置的旧令牌）返回 null */
export async function userByToken(d1: D1Database, token: string): Promise<UserRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await getDb(d1).select().from(schema.user).where(eq(schema.user.subscriptionToken, token)).get();
  return row ?? null;
}

/** 用户的当前状态与周期信息（门户与订阅共用） */
export async function userView(d1: D1Database, user: UserRow, now = Date.now()) {
  const settings = await readSettings(d1);
  const usage = await usageOf(d1, [user], settings.timezone, now);
  const usageBytes = usage.get(user.id) ?? 0;
  const expiresAt = user.expiresAt?.getTime() ?? null;
  const status = userStatus({ disabled: user.disabled, expiresAt, quotaBytes: user.quotaBytes, usageBytes }, now);
  const period = currentPeriod(user.resetCycle, user.periodAnchor.getTime(), now, settings.timezone);
  return { status, usageBytes, expiresAt, period, settings };
}

type InboundRow = typeof schema.inbound.$inferSelect;
type CertRow = Pick<
  typeof schema.certificate.$inferSelect,
  "hostname" | "certPem" | "fingerprintSha256" | "dnsNames" | "acmeDirectory" | "deployedAt"
>;

export type NodeCertificates = { selfSigned: CertRow | null; acme: CertRow | null };

type TlsEndpoint = { host: string; serverName: string; pin: { sha256: string; pem: string } | null };

/**
 * TLS 入站在订阅中的地址与证书校验方式（ADR-0002），绝不降级为 insecure：
 * - 经 CDN：CDN 主机名，由 Cloudflare 边缘证书校验；回源要求节点证书由公共 CA 签发且已生效（staging 证书会被拒绝）。
 * - 控制面签发的证书已在节点生效：直连主机名；正式环境按公共 CA 校验，staging 环境按叶子证书指纹固定。
 * - 否则使用自签证书并按指纹固定；节点还没有任何证书时为 null。
 */
function tlsEndpoint(
  inbound: InboundRow,
  nodeIp: string,
  certs: NodeCertificates,
  cdnHost: string | null,
): TlsEndpoint | null {
  const acme = certs.acme?.deployedAt ? certs.acme : null;
  if (inbound.cdn) {
    if (!acme || !cdnHost || isStagingDirectory(acme.acmeDirectory) || !acme.dnsNames?.includes(cdnHost)) return null;
    return { host: cdnHost, serverName: cdnHost, pin: null };
  }
  if (acme) {
    const pem = leafPem(acme.certPem);
    const pin = isStagingDirectory(acme.acmeDirectory) && pem ? { sha256: acme.fingerprintSha256, pem } : null;
    return { host: acme.hostname, serverName: acme.hostname, pin };
  }
  const self = certs.selfSigned;
  if (!self) return null;
  return { host: nodeIp, serverName: self.hostname, pin: { sha256: self.fingerprintSha256, pem: self.certPem } };
}

/** 入站 → 订阅中的代理；无法安全连接时返回 null */
export function toProxy(
  inbound: InboundRow,
  node: { name: string; publicIp: string; cdnHost?: string | null; activeHops?: readonly HopRule[] },
  certs: NodeCertificates,
  credential: string,
): SubscriptionProxy | null {
  const base = { name: `${node.name} ${inbound.name}`, host: node.publicIp, port: inbound.port, credential };
  if (inbound.security.type === "reality") {
    return {
      ...base,
      protocol: "vless",
      flow: inbound.flow,
      transport: { type: "raw" },
      security: {
        type: "reality",
        serverName: inbound.security.serverNames[0] ?? "",
        publicKey: inbound.security.publicKey,
        shortId: inbound.security.shortIds[0] ?? "",
      },
    };
  }
  const endpoint = tlsEndpoint(inbound, node.publicIp, certs, node.cdnHost ?? null);
  if (!endpoint) return null;
  const security = { type: "tls" as const, serverName: endpoint.serverName, pin: endpoint.pin };
  switch (inbound.transport.type) {
    case "hysteria": {
      // 端口跳跃只在节点上的转发已生效后写入：否则客户端会跳到不可达的端口
      const hop = inbound.transport.hopPorts;
      const active =
        hop && node.activeHops?.some((r) => r.start === hop.start && r.end === hop.end && r.port === inbound.port);
      return {
        ...base,
        host: endpoint.host,
        protocol: "hysteria2",
        security,
        ...(active ? { hopPorts: { start: hop.start, end: hop.end } } : {}),
      };
    }
    case "xhttp":
    case "ws":
      return {
        ...base,
        host: endpoint.host,
        protocol: "vless",
        flow: "",
        transport: { type: inbound.transport.type, path: inbound.transport.path },
        security,
      };
    default:
      return null;
  }
}

export type UserProxies = {
  proxies: SubscriptionProxy[];
  /** 因节点超限而隐藏的代理数（ADR-0007） */
  hiddenOverCap: number;
};

/** 用户经节点组可用的全部入站，按节点与入站顺序排列；节点尚无公网 IP 时跳过，超限的节点隐藏 */
export async function userProxies(d1: D1Database, user: UserRow, now = Date.now()): Promise<UserProxies> {
  const db = getDb(d1);
  const [rows, { zone }] = await Promise.all([
    db
      .selectDistinct({
        inbound: schema.inbound,
        node: {
          id: schema.node.id,
          name: schema.node.name,
          publicIp: schema.node.publicIp,
          dnsLabel: schema.node.dnsLabel,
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
          db.select().from(schema.certificate).where(inArray(schema.certificate.nodeId, nodeIds)),
          readSettings(d1).then((s) => overCapNodeIds(d1, s.timezone, now, nodeIds)),
        ]);
  const certsOf = (nodeId: string): NodeCertificates => ({
    selfSigned: certRows.find((c) => c.nodeId === nodeId && c.source === "self-signed") ?? null,
    acme: certRows.find((c) => c.nodeId === nodeId && c.source === "acme") ?? null,
  });
  let hiddenOverCap = 0;
  const proxies = rows.flatMap(({ inbound, node }) => {
    if (!node.publicIp) return [];
    if (overCap.has(node.id)) {
      hiddenOverCap++;
      return [];
    }
    const cdnHost = zone && node.dnsLabel ? nodeHostnames(node.dnsLabel, zone.name).cdn : null;
    const proxy = toProxy(
      inbound,
      { name: node.name, publicIp: node.publicIp, cdnHost, activeHops: node.activeHops },
      certsOf(node.id),
      user.proxyCredential,
    );
    return proxy ? [proxy] : [];
  });
  return { proxies, hiddenOverCap };
}

const REASONS: Record<Locale, Record<Exclude<UserStatus, "active"> | "no_nodes" | "node_over_cap", string>> = {
  zh: {
    disabled: "⚠️ 账号已禁用",
    expired: "⚠️ 已到期",
    over_quota: "⚠️ 流量已用尽",
    no_nodes: "⚠️ 暂无可用节点",
    node_over_cap: "⚠️ 节点流量已达上限",
  },
  en: {
    disabled: "⚠️ Account disabled",
    expired: "⚠️ Expired",
    over_quota: "⚠️ Quota exceeded",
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
