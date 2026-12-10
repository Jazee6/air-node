import {
  collectReferencedOutboundIds,
  compileNodeRoutingRules,
  effectivePeriodStart,
  flushThreshold,
  isAvailable,
  MAX_EFFECTIVE_RULES_PER_NODE,
} from "@airnode/domain";
import type {
  CertificateRef,
  DesiredInbound,
  DesiredOutbound,
  DesiredRoutingRule,
  DesiredState,
  DesiredUser,
  PatchOp,
  RelayCredential,
} from "@airnode/protocol";
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { type Db, getDb, schema } from "./db/index.ts";
import { resolveOutbounds } from "./outbounds.ts";
import { readRoutingPolicy } from "./routing-policy.ts";
import { readIpLimitPolicy, readSettings } from "./settings.ts";
import { BATCH_DO_PUSH_LIMIT } from "../shared/batch.ts";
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
      maxOnlineIps: schema.user.maxOnlineIps,
      quotaBytes: schema.user.quotaBytes,
      resetCycle: schema.user.resetCycle,
      periodAnchor: schema.user.periodAnchor,
      usageResetAt: schema.user.usageResetAt,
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
  const [inbounds, routing, granted, node, counts, certs, rules, inboundRelays, ipLimit] = await Promise.all([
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
        defaultOutboundId: schema.node.defaultOutboundId,
      })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get(),
    reachableNodeCounts(db, nodeId, overCap),
    db
      .select({ source: schema.certificate.source, certPem: schema.certificate.certPem })
      .from(schema.certificate)
      .where(eq(schema.certificate.nodeId, nodeId)),
    db
      .select()
      .from(schema.routingRule)
      .where(
        and(
          eq(schema.routingRule.enabled, true),
          or(eq(schema.routingRule.nodeId, nodeId), isNull(schema.routingRule.nodeId)),
        ),
      ),
    db
      .select({
        id: schema.outbound.id,
        targetInboundId: schema.outbound.targetInboundId,
        relayCredential: schema.outbound.relayCredential,
      })
      .from(schema.outbound)
      .where(and(eq(schema.outbound.type, "managed_chain"), eq(schema.outbound.targetNodeId, nodeId)))
      .orderBy(asc(schema.outbound.id)),
    readIpLimitPolicy(d1),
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
      periodStart: effectivePeriodStart(
        u.resetCycle,
        u.periodAnchor.getTime(),
        now,
        settings.timezone,
        u.usageResetAt?.getTime() ?? null,
      ),
      flushThreshold: flushThreshold(u.quotaBytes, usage.get(u.id) ?? 0, counts.get(u.id) ?? 1, multiplier),
      ...(u.maxOnlineIps !== null ? { maxOnlineIps: u.maxOnlineIps } : {}),
    }))
    // 稳定顺序：DO 据此判断内容是否变化并计算增量
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // TLS 入站的证书：有控制面签发的证书（Agent 回复过 CSR，持有私钥）时用它，否则用自签证书。
  // 两者都没有（M3 及之前的 Agent）时不下发 TLS 入站：旧版 Agent 无法渲染，整份期望状态都会应用失败，
  // 之后的用户增删也就无法生效。升级后的 Agent 在 hello 中上报自签证书，随即得到新的 revision。
  // 订阅同样只在有证书时输出这些入站。
  const certificate: CertificateRef | null = acme ? { source: "acme" } : selfSigned ? { source: "self-signed" } : null;
  const activeInbounds = inbounds.filter((i) => certificate || i.security.type !== "tls");
  const activeInboundIds = new Set(activeInbounds.map((i) => i.id));
  const tlsInbounds = inbounds.filter((i) => i.security.type === "tls");

  // 编译第 3/4 层生效路由规则（仅下发本节点实际引用的出站凭据）
  const compiledRules = compileNodeRoutingRules(
    nodeId,
    rules.map((r) => ({
      id: r.id,
      nodeId: r.nodeId,
      enabled: r.enabled,
      priority: r.priority,
      match: r.match,
      action: r.action,
      outboundId: r.outboundId,
      createdAt: r.createdAt.getTime(),
    })),
    activeInboundIds,
  ).slice(0, MAX_EFFECTIVE_RULES_PER_NODE);

  const referencedIds = collectReferencedOutboundIds(node?.defaultOutboundId, compiledRules);
  let desiredOutbounds: DesiredOutbound[] = [];
  const availableCustomTags = new Set<string>();
  if (referencedIds.length > 0) {
    const outboundRows = await db
      .select()
      .from(schema.outbound)
      .where(inArray(schema.outbound.id, referencedIds))
      .orderBy(asc(schema.outbound.id));
    const resolved = await resolveOutbounds(d1, outboundRows);
    for (const row of outboundRows) {
      const synth = resolved.get(row.id);
      if (synth?.ok) {
        desiredOutbounds.push(synth.outbound);
        availableCustomTags.add(row.id);
      }
    }
  }

  // Fail-Closed（ADR-0012）：指向暂不可解析的受管链式出站的规则或默认出站一律改写为 block，绝不静默泄露直连
  const desiredRoutingRules: DesiredRoutingRule[] = compiledRules.map((r) =>
    r.outboundTag === "direct" || r.outboundTag === "block" || availableCustomTags.has(r.outboundTag)
      ? r
      : { ...r, outboundTag: "block" },
  );
  const defaultOutbound = node?.defaultOutboundId
    ? availableCustomTags.has(node.defaultOutboundId)
      ? node.defaultOutboundId
      : "block"
    : undefined;

  // 若过滤后某些出站不再被任何规则或默认出站引用，则裁剪之
  const usedTags = new Set(collectReferencedOutboundIds(defaultOutbound ?? null, desiredRoutingRules));
  desiredOutbounds = desiredOutbounds.filter((o) => usedTags.has(o.tag));

  // 目标落地入站的中继凭据（仅针对当前已下发的入站）
  const relayCredentials: RelayCredential[] = inboundRelays
    .filter((r): r is { id: string; targetInboundId: string; relayCredential: string } =>
      Boolean(r.targetInboundId && r.relayCredential && activeInboundIds.has(r.targetInboundId)),
    )
    .map((r) => ({
      id: r.id,
      inboundTag: r.targetInboundId,
      credential: r.relayCredential,
    }));

  return {
    xrayVersion: settings.xrayVersion,
    routing,
    inbounds: activeInbounds.map((i) => desiredInbound(i, certificate)),
    users,
    ...(acme && tlsInbounds.length > 0 ? { acmeCertificate: { pem: acme.certPem } } : {}),
    tuning: { ...(node?.tuning ?? TUNING_OFF), generation: node?.tuningGeneration ?? 0 },
    ...(node ? { nodeTraffic: desiredNodeTraffic(node, now, settings.timezone) } : {}),
    ...(desiredOutbounds.length > 0 ? { outbounds: desiredOutbounds } : {}),
    ...(desiredRoutingRules.length > 0 ? { routingRules: desiredRoutingRules } : {}),
    ...(defaultOutbound ? { defaultOutbound } : {}),
    ...(relayCredentials.length > 0 ? { relayCredentials } : {}),
    ipLimit,
  };
}

/** 裁剪 outbounds-v2 字段，保证未声明 outbounds-v2 的旧版 Agent 收到兼容的期望状态 */
export function stripOutboundsV2(state: DesiredState): DesiredState {
  const { outbounds: _o, routingRules: _r, defaultOutbound: _d, relayCredentials: _rc, ...v1 } = state;
  return v1;
}

/** 裁剪 ip-limit-v2 字段，保证未声明 ip-limit-v2 的旧版 Agent 收到兼容的期望状态 */
export function stripIpLimitV2(state: DesiredState): DesiredState {
  const { ipLimit: _ip, users, ...rest } = state;
  return {
    ...rest,
    users: users.map(({ maxOnlineIps: _m, ...u }) => u),
  };
}

/** 按 Agent 能力裁剪 patch 中的 v2 用户字段 */
export function projectPatchOpsForCapabilities(ops: PatchOp[], capabilities: readonly string[]): PatchOp[] {
  if (capabilities.includes("ip-limit-v2")) return ops;
  return ops.map((op) => {
    if (op.op !== "upsert_user" || op.user.maxOnlineIps === undefined) return op;
    const { maxOnlineIps: _m, ...user } = op.user;
    return { op: "upsert_user", user };
  });
}

/** 期望状态是否包含需要 outbounds-v2 能力才能生效的配置 */
export function hasOutboundsV2Config(state: DesiredState): boolean {
  return Boolean(
    (state.outbounds && state.outbounds.length > 0) ||
    (state.routingRules && state.routingRules.length > 0) ||
    state.defaultOutbound ||
    (state.relayCredentials && state.relayCredentials.length > 0),
  );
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

/**
 * 批量操作专用的分段推送（architecture §5.4）：
 * 先按节点去重并过滤出已接入节点，单次最多扇出 limit（默认 40）个 DO 子请求；
 * 超出上限的节点返回在 pendingPushNodeIds 中，由前端自动分片续推。
 */
export async function pushDesiredStateBounded(
  env: Env,
  nodeIds: Iterable<string>,
  limit = BATCH_DO_PUSH_LIMIT,
): Promise<{ pushed: string[]; failed: Array<{ id: string; reason: string }>; pendingPushNodeIds: string[] }> {
  const unique = [...new Set(nodeIds)];
  if (unique.length === 0) return { pushed: [], failed: [], pendingPushNodeIds: [] };
  const db = getDb(env.DB);
  const enrolled = (
    await Promise.all(
      chunks(unique, 90).map((part) =>
        db
          .select({ id: schema.node.id })
          .from(schema.node)
          .where(and(inArray(schema.node.id, part), isNotNull(schema.node.agentPublicKey))),
      ),
    )
  )
    .flat()
    .map((r) => r.id);
  const enrolledSet = new Set(enrolled);
  const ordered = unique.filter((id) => enrolledSet.has(id));
  const batch = ordered.slice(0, limit);
  const pendingPushNodeIds = ordered.slice(limit);
  const settled = await Promise.allSettled(batch.map((id) => nodeConnection(env, id).push(id)));
  const pushed: string[] = [];
  const failed: Array<{ id: string; reason: string }> = [];
  for (let i = 0; i < batch.length; i++) {
    const r = settled[i]!;
    if (r.status === "fulfilled") pushed.push(batch[i]!);
    else {
      console.error("push desired state failed", batch[i], r.reason);
      failed.push({ id: batch[i]!, reason: "push_failed" });
    }
  }
  return { pushed, failed, pendingPushNodeIds };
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
