import { currentPeriod, flushThreshold, isAvailable } from "@airnode/domain";
import type { CertificateRef, DesiredInbound, DesiredState, DesiredUser } from "@airnode/protocol";
import { and, asc, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { type Db, getDb, schema } from "./db/index.ts";
import { readRoutingPolicy } from "./routing-policy.ts";
import { readSettings } from "./settings.ts";
import { TUNING_OFF } from "../shared/tuning.ts";
import { desiredNodeTraffic, nodeTrafficColumns, overCapNodeIds } from "./node-traffic.ts";
import { chunks, usageOf } from "./usage.ts";

/** 经节点组被授权使用某节点的用户（不考虑用户状态） */
async function grantedUsers(db: Db, nodeId: string) {
  return db
    .selectDistinct({
      id: schema.user.id,
      proxyCredential: schema.user.proxyCredential,
      disabled: schema.user.disabled,
      expiresAt: schema.user.expiresAt,
      quotaBytes: schema.user.quotaBytes,
      resetCycle: schema.user.resetCycle,
      periodAnchor: schema.user.periodAnchor,
    })
    .from(schema.user)
    .innerJoin(schema.userNodeGroup, eq(schema.userNodeGroup.userId, schema.user.id))
    .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
    .where(eq(schema.nodeGroupMember.nodeId, nodeId));
}

/** 授权使用某节点的各用户可达的节点数（落库阈值公式中的 k）；超限的节点不计入 */
async function reachableNodeCounts(db: Db, nodeId: string, overCap: ReadonlySet<string>): Promise<Map<string, number>> {
  const ung = schema.userNodeGroup;
  const m = schema.nodeGroupMember;
  const granted = db
    .selectDistinct({ id: ung.userId })
    .from(ung)
    .innerJoin(m, eq(m.groupId, ung.groupId))
    .where(eq(m.nodeId, nodeId));
  if (overCap.size > 80) {
    const rows = await db
      .selectDistinct({ userId: ung.userId, nodeId: m.nodeId })
      .from(ung)
      .innerJoin(m, eq(m.groupId, ung.groupId))
      .where(inArray(ung.userId, granted));
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (!overCap.has(r.nodeId)) counts.set(r.userId, (counts.get(r.userId) ?? 0) + 1);
    }
    return counts;
  }
  const rows = await db
    .select({ userId: ung.userId, k: sql<number>`count(distinct ${m.nodeId})` })
    .from(ung)
    .innerJoin(m, eq(m.groupId, ung.groupId))
    .where(
      overCap.size > 0
        ? and(inArray(ung.userId, granted), notInArray(m.nodeId, [...overCap]))
        : inArray(ung.userId, granted),
    )
    .groupBy(ung.userId);
  return new Map(rows.map((r) => [r.userId, Number(r.k)]));
}

/** 由 D1 构建某个节点的完整期望状态 */
export async function buildDesiredState(d1: D1Database, nodeId: string, now = Date.now()): Promise<DesiredState> {
  const db = getDb(d1);
  const settings = await readSettings(d1);
  const overCap = await overCapNodeIds(d1, settings.timezone, now);
  const [inbounds, routing, granted, node, counts, certs] = await Promise.all([
    db
      .select()
      .from(schema.inbound)
      .where(eq(schema.inbound.nodeId, nodeId))
      .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
    readRoutingPolicy(d1),
    grantedUsers(db, nodeId),
    db
      .select({
        ...nodeTrafficColumns,
        multiplier: schema.node.trafficMultiplier,
        tuning: schema.node.tuning,
        tuningGeneration: schema.node.tuningGeneration,
      })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get(),
    reachableNodeCounts(db, nodeId, overCap),
    db
      .select({ source: schema.certificate.source, certPem: schema.certificate.certPem })
      .from(schema.certificate)
      .where(eq(schema.certificate.nodeId, nodeId)),
  ]);
  const selfSigned = certs.some((c) => c.source === "self-signed");
  const acme = certs.find((c) => c.source === "acme");
  const usage = await usageOf(d1, granted, settings.timezone, now);
  const multiplier = node?.multiplier ?? 1;
  const users: DesiredUser[] = granted
    .filter((u) =>
      isAvailable(
        {
          disabled: u.disabled,
          expiresAt: u.expiresAt?.getTime() ?? null,
          quotaBytes: u.quotaBytes,
          usageBytes: usage.get(u.id) ?? 0,
        },
        now,
      ),
    )
    .map((u) => ({
      id: u.id,
      credential: u.proxyCredential,
      expiresAt: u.expiresAt?.getTime() ?? null,
      periodStart: currentPeriod(u.resetCycle, u.periodAnchor.getTime(), now, settings.timezone).start,
      flushThreshold: flushThreshold(u.quotaBytes, usage.get(u.id) ?? 0, counts.get(u.id) ?? 1, multiplier),
    }))
    // 稳定顺序：DO 据此判断内容是否变化并计算增量
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // TLS 入站的证书：有控制面签发的证书（Agent 回复过 CSR，持有私钥）时用它，否则用自签证书。
  // 两者都没有（M3 及之前的 Agent）时不下发 TLS 入站：旧版 Agent 无法渲染，整份期望状态都会应用失败，
  // 之后的用户增删也就无法生效。升级后的 Agent 在 hello 中上报自签证书，随即得到新的 revision。
  // 订阅同样只在有证书时输出这些入站。
  const certificate: CertificateRef | null = acme ? { source: "acme" } : selfSigned ? { source: "self-signed" } : null;
  const tlsInbounds = inbounds.filter((i) => i.security.type === "tls");
  return {
    xrayVersion: settings.xrayVersion,
    routing,
    inbounds: inbounds
      .filter((i) => certificate || i.security.type !== "tls")
      .map((i) => desiredInbound(i, certificate)),
    users,
    ...(acme && tlsInbounds.length > 0 ? { acmeCertificate: { pem: acme.certPem } } : {}),
    tuning: { ...(node?.tuning ?? TUNING_OFF), generation: node?.tuningGeneration ?? 0 },
    ...(node ? { nodeTraffic: desiredNodeTraffic(node, now, settings.timezone) } : {}),
  };
}

/**
 * 入站 → 下发给 Agent 的形式：去掉只属于控制面的字段（Reality 公钥、CDN）；
 * TLS 入站的证书来源由节点当前可用的证书决定。
 */
function desiredInbound(i: typeof schema.inbound.$inferSelect, certificate: CertificateRef | null): DesiredInbound {
  const base = { tag: i.id, port: i.port };
  const tls = { type: "tls" as const, certificate: certificate ?? { source: "self-signed" as const } };
  if (i.protocol === "hysteria2") {
    if (i.security.type !== "tls") throw new Error(`inbound ${i.id}: hysteria2 requires tls`);
    const hopPorts = i.transport.type === "hysteria" ? i.transport.hopPorts : null;
    return {
      ...base,
      protocol: "hysteria2",
      transport: { type: "hysteria", ...(hopPorts ? { hopPorts } : {}) },
      security: tls,
      flow: "",
    };
  }
  if (i.security.type === "reality") {
    return {
      ...base,
      protocol: "vless",
      transport: { type: "raw" },
      security: {
        type: "reality",
        target: i.security.target,
        serverNames: i.security.serverNames,
        privateKey: i.security.privateKey,
        shortIds: i.security.shortIds,
      },
      flow: i.flow,
    };
  }
  if (i.transport.type !== "xhttp" && i.transport.type !== "ws") {
    throw new Error(`inbound ${i.id}: unsupported vless transport ${i.transport.type} with tls`);
  }
  return {
    ...base,
    protocol: "vless",
    transport: { type: i.transport.type, path: i.transport.path },
    security: tls,
    flow: "",
  };
}

export function nodeConnection(env: Env, nodeId: string) {
  return env.NODE_CONNECTION.get(env.NODE_CONNECTION.idFromName(nodeId));
}

/** 期望状态变化后通知节点的 DO；DO 只在内容变化时递增 revision */
export async function pushDesiredState(env: Env, nodeIds: Iterable<string>) {
  const results = await Promise.allSettled([...new Set(nodeIds)].map((id) => nodeConnection(env, id).push(id)));
  for (const r of results) if (r.status === "rejected") console.error("push desired state failed", r.reason);
}

/** 所有已接入的节点 */
export async function enrolledNodeIds(d1: D1Database): Promise<string[]> {
  const rows = await getDb(d1)
    .select({ id: schema.node.id })
    .from(schema.node)
    .where(isNotNull(schema.node.agentPublicKey));
  return rows.map((r) => r.id);
}

/** 用户经节点组可达的节点（不考虑用户状态）；用于在变更前后计算受影响节点 */
export async function reachableNodeIds(d1: D1Database, userIds: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Set();
  const db = getDb(d1);
  const rows = (
    await Promise.all(
      chunks(unique, 90).map((part) =>
        db
          .selectDistinct({ nodeId: schema.nodeGroupMember.nodeId })
          .from(schema.userNodeGroup)
          .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
          .where(inArray(schema.userNodeGroup.userId, part)),
      ),
    )
  ).flat();
  return new Set(rows.map((r) => r.nodeId));
}

/** 节点组包含的节点 */
export async function groupNodeIds(d1: D1Database, groupId: string): Promise<string[]> {
  const rows = await getDb(d1)
    .select({ nodeId: schema.nodeGroupMember.nodeId })
    .from(schema.nodeGroupMember)
    .where(eq(schema.nodeGroupMember.groupId, groupId));
  return rows.map((r) => r.nodeId);
}
