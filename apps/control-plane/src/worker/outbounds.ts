import {
  chainSourceNodeIds,
  type CycleCheckResult,
  detectRoutingCycle,
  type RoutingGraphNode,
  type RoutingGraphOutbound,
  type RoutingGraphRule,
} from "@airnode/domain";
import type { DesiredOutbound } from "@airnode/protocol";
import { and, eq, inArray } from "drizzle-orm";
import type {
  ExternalHysteria2Config,
  ExternalVlessConfig,
  HttpConfig,
  ManagedChainConfig,
  OutboundCreateInput,
  OutboundStoredConfig,
  OutboundUpdateInput,
  SocksConfig,
  WireGuardConfig,
} from "../shared/outbounds.ts";
import { isStagingDirectory, readCertificateSettings } from "./certificate-settings.ts";
import { nodeHostnames } from "./certificates.ts";
import { type Db, getDb, schema } from "./db/index.ts";
import { enrolledNodeIds, pushDesiredState } from "./desired-state.ts";

export type OutboundRow = typeof schema.outbound.$inferSelect;
export type RoutingRuleRow = typeof schema.routingRule.$inferSelect;
type NodeRow = typeof schema.node.$inferSelect;
type InboundRow = typeof schema.inbound.$inferSelect;
type CertRow = typeof schema.certificate.$inferSelect;

export type ChainStatus = { status: "ready" } | { status: "unreachable"; reason: string };

export type SynthesizedOutbound = { ok: true; outbound: DesiredOutbound } | { ok: false; reason: string };

/** 把非链式出站或已合成目标信息的受管链式出站转为下发给 Agent 的 DesiredOutbound */
export function synthesizeOutbound(
  row: OutboundRow,
  targetCtx?: {
    node: Pick<NodeRow, "id" | "publicIpv4" | "publicIpv6" | "dnsLabel" | "dnsSyncedZone"> | null;
    inbound: InboundRow | null;
    certs: readonly CertRow[];
    zone: { id: string; name: string } | null;
  },
): SynthesizedOutbound {
  switch (row.type) {
    case "wireguard": {
      const cfg = row.config as WireGuardConfig;
      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "wireguard",
          secretKey: cfg.secretKey,
          peerPublicKey: cfg.peerPublicKey,
          endpoint: cfg.endpoint,
          localAddresses: cfg.localAddresses,
          ...(cfg.reserved ? { reserved: cfg.reserved } : {}),
          mtu: cfg.mtu,
        },
      };
    }
    case "socks": {
      const cfg = row.config as SocksConfig;
      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "socks",
          address: cfg.address,
          port: cfg.port,
          ...(cfg.username ? { username: cfg.username } : {}),
          ...(cfg.password ? { password: cfg.password } : {}),
        },
      };
    }
    case "http": {
      const cfg = row.config as HttpConfig;
      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "http",
          address: cfg.address,
          port: cfg.port,
          ...(cfg.username ? { username: cfg.username } : {}),
          ...(cfg.password ? { password: cfg.password } : {}),
          ...(cfg.tls ? { tls: true } : {}),
          ...(cfg.serverName ? { serverName: cfg.serverName } : {}),
          ...(cfg.pinnedPeerCertSha256 ? { pinnedPeerCertSha256: cfg.pinnedPeerCertSha256 } : {}),
        },
      };
    }
    case "external_vless": {
      const cfg = row.config as ExternalVlessConfig;
      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "vless",
          address: cfg.address,
          port: cfg.port,
          uuid: cfg.uuid,
          ...(cfg.flow ? { flow: cfg.flow } : {}),
          transport: cfg.transport,
          security: cfg.security,
        },
      };
    }
    case "external_hysteria2": {
      const cfg = row.config as ExternalHysteria2Config;
      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "hysteria2",
          address: cfg.address,
          port: cfg.port,
          auth: cfg.auth,
          serverName: cfg.serverName,
          ...(cfg.fingerprint ? { fingerprint: cfg.fingerprint } : {}),
          ...(cfg.pinnedPeerCertSha256 ? { pinnedPeerCertSha256: cfg.pinnedPeerCertSha256 } : {}),
        },
      };
    }
    case "managed_chain": {
      if (!row.relayCredential || !targetCtx?.node || !targetCtx.inbound) {
        return { ok: false, reason: "target_missing" };
      }
      const cfg = row.config as ManagedChainConfig;
      const { node, inbound, certs, zone } = targetCtx;
      const hosts = zone && node.dnsLabel ? nodeHostnames(node.dnsLabel, zone.name) : null;
      const directHost = hosts && node.dnsSyncedZone === zone!.id ? hosts.direct : null;
      const acme = certs.find((c) => c.source === "acme" && c.deployedAt != null) ?? null;
      const selfSigned = certs.find((c) => c.source === "self-signed") ?? null;

      const pickIp = (): string | null => {
        if (cfg.ipPreference === "ipv4") return node.publicIpv4;
        if (cfg.ipPreference === "ipv6") return node.publicIpv6;
        return node.publicIpv4 ?? node.publicIpv6;
      };

      if (inbound.security.type === "reality") {
        const address = directHost ?? pickIp();
        if (!address) return { ok: false, reason: "target_no_address" };
        return {
          ok: true,
          outbound: {
            tag: row.id,
            type: "vless",
            address,
            port: inbound.port,
            uuid: row.relayCredential,
            ...(inbound.flow ? { flow: inbound.flow } : {}),
            transport: { type: "raw" },
            security: {
              type: "reality",
              serverName: inbound.security.serverNames[0] ?? "",
              publicKey: inbound.security.publicKey,
              ...(inbound.security.shortIds[0] ? { shortId: inbound.security.shortIds[0] } : {}),
              fingerprint: "chrome",
            },
          },
        };
      }

      // TLS 入站（VLESS XHTTP/WS 或 Hysteria2）：绝不降级 insecure
      let address: string | null = null;
      let serverName: string | null = null;
      let pin: string | undefined;
      let viaCdn = false;

      if (inbound.cdn && cfg.useCdn) {
        const cdnHost = hosts?.cdn ?? null;
        if (!acme || !cdnHost || isStagingDirectory(acme.acmeDirectory) || !acme.dnsNames?.includes(cdnHost)) {
          return { ok: false, reason: "target_cdn_cert_unavailable" };
        }
        address = cdnHost;
        serverName = cdnHost;
        viaCdn = true;
      } else if (acme) {
        address = directHost ?? acme.hostname;
        serverName = acme.hostname;
        if (isStagingDirectory(acme.acmeDirectory)) {
          pin = acme.fingerprintSha256;
        }
      } else if (selfSigned) {
        address = pickIp();
        if (!address) return { ok: false, reason: "target_no_address" };
        serverName = selfSigned.hostname;
        pin = selfSigned.fingerprintSha256;
      } else {
        return { ok: false, reason: "target_cert_unavailable" };
      }

      if (inbound.protocol === "hysteria2") {
        return {
          ok: true,
          outbound: {
            tag: row.id,
            type: "hysteria2",
            address,
            port: inbound.port,
            auth: row.relayCredential,
            serverName,
            fingerprint: "chrome",
            ...(pin ? { pinnedPeerCertSha256: pin } : {}),
          },
        };
      }

      if (inbound.transport.type !== "xhttp" && inbound.transport.type !== "ws") {
        return { ok: false, reason: "target_unsupported_transport" };
      }

      return {
        ok: true,
        outbound: {
          tag: row.id,
          type: "vless",
          address,
          port: inbound.port,
          uuid: row.relayCredential,
          transport:
            inbound.transport.type === "xhttp"
              ? {
                  type: "xhttp",
                  path: inbound.transport.path,
                  host: serverName,
                  mode: viaCdn ? "packet-up" : "auto",
                }
              : { type: "ws", path: inbound.transport.path, host: serverName },
          security: {
            type: "tls",
            serverName,
            fingerprint: "chrome",
            ...(pin ? { pinnedPeerCertSha256: pin } : {}),
          },
        },
      };
    }
  }
}

/** 批量解析一组出站，返回每个出站 ID 的合成结果（减少 D1 查询） */
export async function resolveOutbounds(
  d1: D1Database,
  rows: readonly OutboundRow[],
  prefetched?: {
    nodes?: readonly Pick<NodeRow, "id" | "publicIpv4" | "publicIpv6" | "dnsLabel" | "dnsSyncedZone">[];
    inbounds?: readonly InboundRow[];
  },
): Promise<Map<string, SynthesizedOutbound>> {
  const result = new Map<string, SynthesizedOutbound>();
  if (rows.length === 0) return result;

  const chains = rows.filter((r) => r.type === "managed_chain");
  const targetNodeIds = [...new Set(chains.map((r) => r.targetNodeId).filter((x): x is string => Boolean(x)))];
  const targetInboundIds = [...new Set(chains.map((r) => r.targetInboundId).filter((x): x is string => Boolean(x)))];

  const db = getDb(d1);
  const [nodes, inbounds, certs, certSettings] =
    chains.length > 0
      ? await Promise.all([
          prefetched?.nodes
            ? Promise.resolve(prefetched.nodes)
            : targetNodeIds.length > 0
              ? db
                  .select({
                    id: schema.node.id,
                    publicIpv4: schema.node.publicIpv4,
                    publicIpv6: schema.node.publicIpv6,
                    dnsLabel: schema.node.dnsLabel,
                    dnsSyncedZone: schema.node.dnsSyncedZone,
                  })
                  .from(schema.node)
                  .where(inArray(schema.node.id, targetNodeIds))
              : Promise.resolve([]),
          prefetched?.inbounds
            ? Promise.resolve(prefetched.inbounds)
            : targetInboundIds.length > 0
              ? db.select().from(schema.inbound).where(inArray(schema.inbound.id, targetInboundIds))
              : Promise.resolve([]),
          targetNodeIds.length > 0
            ? db.select().from(schema.certificate).where(inArray(schema.certificate.nodeId, targetNodeIds))
            : Promise.resolve([]),
          readCertificateSettings(d1),
        ])
      : [[], [], [], { zone: null }];

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inboundMap = new Map(inbounds.map((i) => [i.id, i]));
  const certsByNode = new Map<string, CertRow[]>();
  for (const c of certs) {
    const list = certsByNode.get(c.nodeId) ?? [];
    list.push(c);
    certsByNode.set(c.nodeId, list);
  }

  for (const row of rows) {
    if (row.type === "managed_chain") {
      result.set(
        row.id,
        synthesizeOutbound(row, {
          node: row.targetNodeId ? (nodeMap.get(row.targetNodeId) ?? null) : null,
          inbound: row.targetInboundId ? (inboundMap.get(row.targetInboundId) ?? null) : null,
          certs: row.targetNodeId ? (certsByNode.get(row.targetNodeId) ?? []) : [],
          zone: certSettings.zone,
        }),
      );
    } else {
      result.set(row.id, synthesizeOutbound(row));
    }
  }
  return result;
}

/** 构造持久化存储的出站配置（更新时留空的密钥/密码保留原值） */
export function buildStoredConfig(
  input: OutboundCreateInput | OutboundUpdateInput,
  existing?: OutboundStoredConfig,
): OutboundStoredConfig {
  switch (input.type) {
    case "wireguard": {
      const prev = existing as WireGuardConfig | undefined;
      const secretKey = input.secretKey && input.secretKey.length > 0 ? input.secretKey : (prev?.secretKey ?? "");
      return {
        secretKey,
        peerPublicKey: input.peerPublicKey,
        endpoint: input.endpoint,
        localAddresses: input.localAddresses,
        ...(input.reserved ? { reserved: [input.reserved[0]!, input.reserved[1]!, input.reserved[2]!] } : {}),
        mtu: input.mtu,
      };
    }
    case "socks": {
      const prev = existing as SocksConfig | undefined;
      const clearPw = ("clearPassword" in input && input.clearPassword) || !input.username;
      const password = clearPw
        ? undefined
        : input.password && input.password.length > 0
          ? input.password
          : prev?.password;
      return {
        address: input.address,
        port: input.port,
        ...(input.username ? { username: input.username } : {}),
        ...(password ? { password } : {}),
      };
    }
    case "http": {
      const prev = existing as HttpConfig | undefined;
      const clearPw = ("clearPassword" in input && input.clearPassword) || !input.username;
      const password = clearPw
        ? undefined
        : input.password && input.password.length > 0
          ? input.password
          : prev?.password;
      return {
        address: input.address,
        port: input.port,
        ...(input.username ? { username: input.username } : {}),
        ...(password ? { password } : {}),
        ...(input.tls ? { tls: true } : {}),
        ...(input.serverName ? { serverName: input.serverName } : {}),
        ...(input.pinnedPeerCertSha256 ? { pinnedPeerCertSha256: input.pinnedPeerCertSha256 } : {}),
      };
    }
    case "managed_chain":
      return {
        ipPreference: input.ipPreference,
        useCdn: input.useCdn,
      };
    case "external_vless": {
      const prev = existing as ExternalVlessConfig | undefined;
      const uuid = input.uuid && input.uuid.length > 0 ? input.uuid : (prev?.uuid ?? "");
      return {
        address: input.address,
        port: input.port,
        uuid,
        ...(input.flow ? { flow: input.flow } : {}),
        transport: input.transport,
        security: input.security,
      };
    }
    case "external_hysteria2": {
      const prev = existing as ExternalHysteria2Config | undefined;
      const auth = input.auth && input.auth.length > 0 ? input.auth : (prev?.auth ?? "");
      return {
        address: input.address,
        port: input.port,
        auth,
        serverName: input.serverName,
        ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
        ...(input.pinnedPeerCertSha256 ? { pinnedPeerCertSha256: input.pinnedPeerCertSha256 } : {}),
      };
    }
  }
}

/** 脱敏回显出站：绝不返回明文私钥、密码或代理凭据 */
export function presentOutbound(
  row: OutboundRow,
  meta: {
    targetNodeName?: string | null;
    targetInboundName?: string | null;
    chainStatus?: ChainStatus | null;
    referenceCount: number;
  },
) {
  let config: Record<string, unknown>;
  switch (row.type) {
    case "wireguard": {
      const c = row.config as WireGuardConfig;
      config = {
        hasSecretKey: Boolean(c.secretKey),
        peerPublicKey: c.peerPublicKey,
        endpoint: c.endpoint,
        localAddresses: c.localAddresses,
        reserved: c.reserved ?? null,
        mtu: c.mtu,
      };
      break;
    }
    case "socks": {
      const c = row.config as SocksConfig;
      config = {
        address: c.address,
        port: c.port,
        username: c.username ?? "",
        hasPassword: Boolean(c.password),
      };
      break;
    }
    case "http": {
      const c = row.config as HttpConfig;
      config = {
        address: c.address,
        port: c.port,
        username: c.username ?? "",
        hasPassword: Boolean(c.password),
        tls: Boolean(c.tls),
        serverName: c.serverName ?? "",
        pinnedPeerCertSha256: c.pinnedPeerCertSha256 ?? null,
      };
      break;
    }
    case "managed_chain": {
      const c = row.config as ManagedChainConfig;
      config = {
        ipPreference: c.ipPreference,
        useCdn: c.useCdn,
        hasRelayCredential: Boolean(row.relayCredential),
      };
      break;
    }
    case "external_vless": {
      const c = row.config as ExternalVlessConfig;
      config = {
        address: c.address,
        port: c.port,
        hasCredential: Boolean(c.uuid),
        flow: c.flow ?? "",
        transport: c.transport,
        security: c.security,
      };
      break;
    }
    case "external_hysteria2": {
      const c = row.config as ExternalHysteria2Config;
      config = {
        address: c.address,
        port: c.port,
        hasCredential: Boolean(c.auth),
        serverName: c.serverName,
        fingerprint: c.fingerprint ?? "",
        pinnedPeerCertSha256: c.pinnedPeerCertSha256 ?? null,
      };
      break;
    }
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config,
    targetNodeId: row.targetNodeId,
    targetInboundId: row.targetInboundId,
    targetNodeName: meta.targetNodeName ?? null,
    targetInboundName: meta.targetInboundName ?? null,
    chainStatus: meta.chainStatus ?? null,
    referenceCount: meta.referenceCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---------------- DAG 环检测与引用完整性 ----------------

type DagPatch = {
  nodeOverride?: RoutingGraphNode;
  outboundOverride?: RoutingGraphOutbound;
  ruleOverride?: RoutingGraphRule & { id?: string };
};

/** 对整张出站与路由拓扑图运行 DAG 环检测（支持传入拟保存的变更） */
export async function checkRoutingDag(db: Db, patch?: DagPatch): Promise<CycleCheckResult> {
  const [nodes, outbounds, rules] = await Promise.all([
    db.select({ id: schema.node.id, defaultOutboundId: schema.node.defaultOutboundId }).from(schema.node),
    db
      .select({ id: schema.outbound.id, type: schema.outbound.type, targetNodeId: schema.outbound.targetNodeId })
      .from(schema.outbound),
    db
      .select({
        id: schema.routingRule.id,
        nodeId: schema.routingRule.nodeId,
        enabled: schema.routingRule.enabled,
        action: schema.routingRule.action,
        outboundId: schema.routingRule.outboundId,
      })
      .from(schema.routingRule),
  ]);

  const nextNodes: RoutingGraphNode[] = patch?.nodeOverride
    ? nodes.map((n) => (n.id === patch.nodeOverride!.id ? patch.nodeOverride! : n))
    : nodes;

  let nextOutbounds: RoutingGraphOutbound[] = outbounds;
  if (patch?.outboundOverride) {
    const exists = outbounds.some((o) => o.id === patch.outboundOverride!.id);
    nextOutbounds = exists
      ? outbounds.map((o) => (o.id === patch.outboundOverride!.id ? patch.outboundOverride! : o))
      : [...outbounds, patch.outboundOverride];
  }

  let nextRules: RoutingGraphRule[] = rules;
  if (patch?.ruleOverride) {
    const rid = patch.ruleOverride.id;
    const exists = rid ? rules.some((r) => r.id === rid) : false;
    nextRules = exists ? rules.map((r) => (r.id === rid ? patch.ruleOverride! : r)) : [...rules, patch.ruleOverride];
  }

  return detectRoutingCycle(nextNodes, nextOutbounds, nextRules);
}

/** 查询引用了某出站的所有节点与路由规则（删除保护用） */
export async function outboundReferences(db: Db, outboundId: string) {
  const [nodes, rules] = await Promise.all([
    db
      .select({ id: schema.node.id, name: schema.node.name })
      .from(schema.node)
      .where(eq(schema.node.defaultOutboundId, outboundId)),
    db
      .select({ id: schema.routingRule.id, name: schema.routingRule.name, nodeId: schema.routingRule.nodeId })
      .from(schema.routingRule)
      .where(eq(schema.routingRule.outboundId, outboundId)),
  ]);
  return { nodes, rules };
}

/** 查询指向某节点或入站的受管链式出站及源节点清单（删除保护用，ADR-0012） */
async function targetReferences(
  db: Db,
  outbounds: { id: string; name: string }[],
): Promise<{ outbounds: { id: string; name: string }[]; sourceNodes: { id: string; name: string }[] }> {
  if (outbounds.length === 0) return { outbounds: [], sourceNodes: [] };
  const ids = outbounds.map((o) => o.id);
  const [defaultNodes, rules] = await Promise.all([
    db
      .select({ id: schema.node.id, name: schema.node.name })
      .from(schema.node)
      .where(inArray(schema.node.defaultOutboundId, ids)),
    db
      .select({ nodeId: schema.routingRule.nodeId })
      .from(schema.routingRule)
      .where(inArray(schema.routingRule.outboundId, ids)),
  ]);
  const sourceIds = new Set<string>(defaultNodes.map((n) => n.id));
  for (const r of rules) {
    if (r.nodeId) sourceIds.add(r.nodeId);
  }
  const sourceNodes =
    sourceIds.size > 0
      ? await db
          .select({ id: schema.node.id, name: schema.node.name })
          .from(schema.node)
          .where(inArray(schema.node.id, [...sourceIds]))
      : [];
  return { outbounds, sourceNodes };
}

export async function nodeOutboundReferences(db: Db, nodeId: string) {
  const outbounds = await db
    .select({ id: schema.outbound.id, name: schema.outbound.name })
    .from(schema.outbound)
    .where(and(eq(schema.outbound.type, "managed_chain"), eq(schema.outbound.targetNodeId, nodeId)));
  return targetReferences(db, outbounds);
}

export async function inboundOutboundReferences(db: Db, inboundId: string) {
  const outbounds = await db
    .select({ id: schema.outbound.id, name: schema.outbound.name })
    .from(schema.outbound)
    .where(and(eq(schema.outbound.type, "managed_chain"), eq(schema.outbound.targetInboundId, inboundId)));
  return targetReferences(db, outbounds);
}

/** 找出引用了某出站的所有受影响节点（若被已启用的全局规则引用则返回全部已接入节点） */
export async function affectedNodesByOutbound(d1: D1Database, outboundId: string): Promise<string[]> {
  const db = getDb(d1);
  const [nodes, rules] = await Promise.all([
    db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.defaultOutboundId, outboundId)),
    db
      .select({ nodeId: schema.routingRule.nodeId, enabled: schema.routingRule.enabled })
      .from(schema.routingRule)
      .where(eq(schema.routingRule.outboundId, outboundId)),
  ]);
  if (rules.some((r) => r.enabled && r.nodeId === null)) {
    return enrolledNodeIds(d1);
  }
  const ids = new Set<string>(nodes.map((n) => n.id));
  for (const r of rules) {
    if (r.enabled && r.nodeId) ids.add(r.nodeId);
  }
  return [...ids];
}

/** 目标节点地址/域名/证书/入站变化后，自动重新推送所有引用它的链式源节点（按索引精确筛选，不扫全表） */
export async function pushChainSourcesForTarget(env: Env, targetNodeId: string): Promise<void> {
  const db = getDb(env.DB);
  const chains = await db
    .select({ id: schema.outbound.id, type: schema.outbound.type, targetNodeId: schema.outbound.targetNodeId })
    .from(schema.outbound)
    .where(and(eq(schema.outbound.type, "managed_chain"), eq(schema.outbound.targetNodeId, targetNodeId)));
  if (chains.length === 0) return;

  const chainIds = chains.map((c) => c.id);
  const [nodes, rules] = await Promise.all([
    db
      .select({ id: schema.node.id, defaultOutboundId: schema.node.defaultOutboundId })
      .from(schema.node)
      .where(inArray(schema.node.defaultOutboundId, chainIds)),
    db
      .select({
        nodeId: schema.routingRule.nodeId,
        enabled: schema.routingRule.enabled,
        action: schema.routingRule.action,
        outboundId: schema.routingRule.outboundId,
      })
      .from(schema.routingRule)
      .where(inArray(schema.routingRule.outboundId, chainIds)),
  ]);

  const sources = chainSourceNodeIds(targetNodeId, nodes, chains, rules);
  if (sources.length > 0) {
    await pushDesiredState(env, sources);
  }
}

/** 识别 SQLite 外键 RESTRICT 约束冲突，用于把并发删除竞态转为 409 而非 500 */
export function isForeignKeyError(error: unknown): boolean {
  const text = String(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : error);
  return text.includes("FOREIGN KEY constraint failed") || text.includes("SQLITE_CONSTRAINT_FOREIGNKEY");
}
