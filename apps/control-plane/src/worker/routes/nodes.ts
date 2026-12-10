import {
  ASYNC_DIAGNOSTIC_KINDS,
  DIAGNOSTIC_KINDS,
  type AsyncDiagnosticKind,
  type SyncDiagnosticKind,
} from "@airnode/protocol";
import {
  collectReferencedOutboundIds,
  compileNodeRoutingRules,
  dayStarts,
  detectRoutingCycle,
  directedBytes,
  startOfDayAt,
  ulid,
} from "@airnode/domain";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import {
  HOP_PORT_MAX,
  HOP_PORT_MIN,
  type HopPorts,
  InboundInput,
  type InboundKind,
  kindOf,
  networkOf,
  rangesOverlap,
} from "../../shared/inbounds.ts";
import {
  BATCH_DO_PUSH_LIMIT,
  type BatchFailure,
  type BatchResult,
  NodeBatchInput,
  NodeBatchPushInput,
} from "../../shared/batch.ts";
import { CDN_HTTPS_PORTS } from "../../shared/certificates.ts";
import { NOTIFICATION_EVENT_TYPES } from "../../shared/notifications.ts";
import { RoutingPolicyInput } from "../../shared/routing-policy.ts";
import { TuningInput } from "../../shared/tuning.ts";
import { NodeTrafficCalibrationInput, NodeTrafficInput } from "../../shared/node-traffic.ts";
import { agentUpgradable } from "../../shared/settings.ts";
import { latestAgentVersion } from "../agent-release.ts";
import { isStagingDirectory, readCertificateSettings } from "../certificate-settings.ts";
import { certificateJob, nodeHostnames, reconcileCertificates, removeNodeDns } from "../certificates.ts";
import { ENROLLMENT_TOKEN_TTL_MS, RESERVED_PORTS, SPEEDTEST_MIN_REMAINING_BYTES } from "../constants.ts";
import { type Db, getDb, schema } from "../db/index.ts";
import type { InboundSecurity, InboundTransport } from "../db/schema.ts";
import { enrolledNodeIds, nodeConnection, pushDesiredState, pushDesiredStateBounded } from "../desired-state.ts";
import {
  inboundOutboundReferences,
  isForeignKeyError,
  nodeOutboundReferences,
  pushChainSourcesForTarget,
  resolveOutbounds,
} from "../outbounds.ts";
import { generateX25519KeyPair, randomHex, randomToken, sha256Hex } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import type { NodeLiveInfo } from "../node-connection.ts";
import { capEvent, nodePeriod, nodeTrafficColumns, type NodeTrafficView, nodeTrafficViews } from "../node-traffic.ts";
import { publishEvents } from "../notifications.ts";
import { readRoutingPolicy, writeRoutingPolicy } from "../routing-policy.ts";
import { readSettings } from "../settings.ts";
import type { AppEnv } from "../types.ts";
import { chunks } from "../usage.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });
const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));

const NodeInput = v.object({
  name: Name,
  /** 流量倍率：修改只影响此后落库的流量，不追溯重算 */
  trafficMultiplier: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(100))),
});

const CloneInput = v.object({ nodeId: v.pipe(v.string(), v.minLength(1)), port: Port });
const DiagnosticJobParam = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  jobId: v.pipe(v.string(), v.minLength(1)),
});
const DiagnosticInput = v.object({
  kind: v.picklist(DIAGNOSTIC_KINDS),
  outboundTag: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
});

function isAsyncDiagnosticKind(kind: (typeof DIAGNOSTIC_KINDS)[number]): kind is AsyncDiagnosticKind {
  return (ASYNC_DIAGNOSTIC_KINDS as readonly string[]).includes(kind);
}

type NodeRow = typeof schema.node.$inferSelect;
type InboundRow = typeof schema.inbound.$inferSelect;

const OFFLINE: NodeLiveInfo = {
  online: false,
  connectedAt: null,
  disconnectedAt: null,
  desiredRevision: 0,
  appliedRevision: null,
  capabilities: [],
  lastAck: null,
  status: null,
};

async function liveInfo(env: Env, node: NodeRow): Promise<NodeLiveInfo> {
  if (!node.agentPublicKey) return OFFLINE;
  try {
    return await nodeConnection(env, node.id).info();
  } catch (error) {
    console.error("node info failed", node.id, error);
    return OFFLINE;
  }
}

function presentNode(node: NodeRow, live: NodeLiveInfo, traffic: NodeTrafficView) {
  const { agentPublicKey, trafficCalibration: _c, dnsSyncedZone: _z, ...rest } = node;
  return { ...rest, enrolled: agentPublicKey !== null, live, traffic };
}

/** 节点流量趋势的天数 */
const TRAFFIC_DAYS = 30;

const NODE_EVENT_TYPES = NOTIFICATION_EVENT_TYPES;

type Certificate = typeof schema.certificate.$inferSelect;

/** 入站的展示形式：去掉 Reality 私钥，附带类型 */
function presentInbound(inbound: InboundRow) {
  const kind = kindOf(inbound.protocol, inbound.transport.type);
  if (inbound.security.type === "reality") {
    const { privateKey: _secret, ...security } = inbound.security;
    return { ...inbound, kind, security };
  }
  return { ...inbound, kind, security: inbound.security };
}

function presentCertificate(cert: Certificate | undefined) {
  if (!cert) return null;
  return {
    source: cert.source,
    hostname: cert.hostname,
    fingerprintSha256: cert.fingerprintSha256,
    updatedAt: cert.updatedAt,
  };
}

function presentAcmeCertificate(cert: Certificate | undefined) {
  if (!cert) return null;
  return {
    dnsNames: cert.dnsNames ?? [cert.hostname],
    notAfter: cert.notAfter,
    staging: isStagingDirectory(cert.acmeDirectory),
    deployedAt: cert.deployedAt,
    updatedAt: cert.updatedAt,
  };
}

/** 经 CDN 的入站：需要 DNS Zone，端口必须是 Cloudflare 代理支持的 HTTPS 端口 */
async function checkCdn(d1: D1Database, cdn: boolean, port: number): Promise<"zone_required" | "cdn_port" | null> {
  if (!cdn) return null;
  if (!(await readCertificateSettings(d1)).zone) return "zone_required";
  return (CDN_HTTPS_PORTS as readonly number[]).includes(port) ? null : "cdn_port";
}

/** 入站变化后：维护 DNS 记录（CDN 主机名）并按需签发证书，不阻塞响应 */
function reconcileLater(c: { env: Env; executionCtx: { waitUntil(p: Promise<unknown>): void } }, nodeId: string) {
  c.executionCtx.waitUntil(reconcileCertificates(c.env, [nodeId]));
}

async function newEnrollmentToken(db: Db, nodeId: string) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + ENROLLMENT_TOKEN_TTL_MS);
  // 同一节点只保留最新的一个未使用令牌
  await db.batch([
    db
      .delete(schema.enrollmentToken)
      .where(and(eq(schema.enrollmentToken.nodeId, nodeId), isNull(schema.enrollmentToken.usedAt))),
    db.insert(schema.enrollmentToken).values({ tokenHash: await sha256Hex(token), nodeId, expiresAt }),
  ]);
  return { token, expiresAt };
}

async function newRealitySecurity(target: string, serverNames: string[]) {
  const keys = await generateX25519KeyPair();
  return {
    type: "reality" as const,
    target,
    serverNames,
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    shortIds: [randomHex(8)],
  };
}

const TLS_SELF_SIGNED = { type: "tls", certificate: { source: "self-signed" } } as const;

/** 由输入构造入站的协议、传输与安全层；existing 为编辑时的原入站（保留 Reality 密钥） */
async function inboundConfig(
  input: InboundInput,
  existing?: InboundRow,
): Promise<{ protocol: "vless" | "hysteria2"; transport: InboundTransport; security: InboundSecurity; flow: string }> {
  switch (input.kind) {
    case "vless-reality": {
      const security =
        existing?.security.type === "reality"
          ? { ...existing.security, target: input.target, serverNames: input.serverNames }
          : await newRealitySecurity(input.target, input.serverNames);
      return { protocol: "vless", transport: { type: "raw" }, security, flow: "xtls-rprx-vision" };
    }
    case "vless-xhttp":
      return { protocol: "vless", transport: { type: "xhttp", path: input.path }, security: TLS_SELF_SIGNED, flow: "" };
    case "vless-ws":
      return { protocol: "vless", transport: { type: "ws", path: input.path }, security: TLS_SELF_SIGNED, flow: "" };
    case "hysteria2":
      return {
        protocol: "hysteria2",
        transport: { type: "hysteria", hopPorts: input.hopPorts },
        security: TLS_SELF_SIGNED,
        flow: "",
      };
  }
}

function hopPortsOf(transport: InboundTransport): HopPorts | null {
  return transport.type === "hysteria" ? transport.hopPorts : null;
}

/**
 * 检查端口：保留端口、同一节点同一传输层协议上的端口冲突，以及 UDP 端口跳跃范围的重叠。
 * 返回错误码，可用时返回 null。
 */
async function checkPorts(
  db: Db,
  nodeId: string,
  kind: InboundKind,
  port: number,
  hopPorts: HopPorts | null,
  exceptId?: string,
): Promise<"port_reserved" | "port_conflict" | null> {
  const network = networkOf(kind);
  if (network === "tcp" && RESERVED_PORTS.includes(port)) return "port_reserved";
  const others = (
    await db
      .select({ id: schema.inbound.id, port: schema.inbound.port, transport: schema.inbound.transport })
      .from(schema.inbound)
      .where(and(eq(schema.inbound.nodeId, nodeId), eq(schema.inbound.network, network)))
  ).filter((o) => o.id !== exceptId);
  const mine = [{ start: port, end: port }, ...(hopPorts ? [hopPorts] : [])];
  for (const other of others) {
    const hop = hopPortsOf(other.transport);
    const theirs = [{ start: other.port, end: other.port }, ...(hop ? [hop] : [])];
    if (mine.some((a) => theirs.some((b) => rangesOverlap(a, b)))) return "port_conflict";
  }
  return null;
}

export const nodeRoutes = new Hono<AppEnv>()
  // ---- 节点 ----
  .get("/nodes", async (c) => {
    const db = getDb(c.env.DB);
    const [nodes, settings, enabledRules, chainTargets] = await Promise.all([
      db.select().from(schema.node).orderBy(asc(schema.node.createdAt)),
      readSettings(c.env.DB),
      db
        .select({ nodeId: schema.routingRule.nodeId })
        .from(schema.routingRule)
        .where(eq(schema.routingRule.enabled, true)),
      db
        .select({ targetNodeId: schema.outbound.targetNodeId })
        .from(schema.outbound)
        .where(eq(schema.outbound.type, "managed_chain")),
    ]);
    const [live, traffic] = await Promise.all([
      Promise.all(nodes.map((n) => liveInfo(c.env, n))),
      nodeTrafficViews(c.env.DB, nodes, settings.timezone),
    ]);
    const hasGlobalRule = enabledRules.some((r) => r.nodeId === null);
    const nodesWithRule = new Set(enabledRules.map((r) => r.nodeId).filter((x): x is string => Boolean(x)));
    const relayTargets = new Set(chainTargets.map((r) => r.targetNodeId).filter((x): x is string => Boolean(x)));
    return c.json(
      nodes.map((n, i) => {
        const nodeLive = live[i]!;
        const usesV2 =
          Boolean(n.defaultOutboundId) || hasGlobalRule || nodesWithRule.has(n.id) || relayTargets.has(n.id);
        const v2OutboundsUnsupported =
          usesV2 && n.agentPublicKey !== null && !nodeLive.capabilities.includes("outbounds-v2");
        return {
          ...presentNode(n, nodeLive, traffic.get(n.id)!),
          v2OutboundsUnsupported,
        };
      }),
    );
  })
  .post("/nodes", vValidator("json", NodeInput), async (c) => {
    const { name, trafficMultiplier } = c.req.valid("json");
    const db = getDb(c.env.DB);
    const id = ulid();
    await db
      .insert(schema.node)
      .values({ id, name, dnsLabel: randomHex(4), ...(trafficMultiplier === undefined ? {} : { trafficMultiplier }) });
    const enrollment = await newEnrollmentToken(db, id);
    return c.json({ id, enrollment }, 201);
  })
  /** 批量节点操作（architecture §5.4，单次上限 50）：逐项校验 + 分批写库 + 受控 DO 推送 */
  .post("/nodes/batch", vValidator("json", NodeBatchInput), async (c) => {
    const { ids: rawIds, action } = c.req.valid("json");
    const ids = [...new Set(rawIds)];
    const db = getDb(c.env.DB);
    const foundRows = (
      await Promise.all(
        chunks(ids, 90).map((part) => db.select().from(schema.node).where(inArray(schema.node.id, part))),
      )
    ).flat();
    const nodeById = new Map(foundRows.map((n) => [n.id, n]));
    const failed: BatchFailure[] = [];
    const presentNodes: NodeRow[] = [];
    for (const id of ids) {
      const n = nodeById.get(id);
      if (!n) failed.push({ id, reason: "not_found" });
      else presentNodes.push(n);
    }
    if (presentNodes.length === 0) {
      return c.json<BatchResult>({ succeeded: [], failed });
    }

    switch (action.type) {
      case "upgrade_agent": {
        const latest = await latestAgentVersion();
        if (!latest) return c.json({ error: "release_unavailable" }, 502);
        const eligible: NodeRow[] = [];
        for (const n of presentNodes) {
          if (!n.enrolledAt) {
            failed.push({ id: n.id, reason: "node_offline" });
            continue;
          }
          if (!agentUpgradable(n.agentVersion, latest)) {
            failed.push({ id: n.id, reason: "up_to_date" });
            continue;
          }
          eligible.push(n);
        }
        // 单次请求遵守 Workers ≤ 40 DO 子请求上限
        const toUpgrade = eligible.slice(0, BATCH_DO_PUSH_LIMIT);
        for (const overflow of eligible.slice(BATCH_DO_PUSH_LIMIT)) {
          failed.push({ id: overflow.id, reason: "batch_do_limit" });
        }
        const results = await Promise.allSettled(
          toUpgrade.map(async (n) => ({ id: n.id, res: await nodeConnection(c.env, n.id).upgradeAgent(latest) })),
        );
        const succeeded: string[] = [];
        for (let i = 0; i < toUpgrade.length; i++) {
          const r = results[i]!;
          const nid = toUpgrade[i]!.id;
          if (r.status === "rejected") {
            console.error("batch upgrade agent failed", nid, r.reason);
            failed.push({ id: nid, reason: "upgrade_failed" });
          } else if ("error" in r.value.res) {
            failed.push({ id: nid, reason: r.value.res.error });
          } else {
            succeeded.push(nid);
          }
        }
        return c.json<BatchResult>({ succeeded, failed });
      }
      case "reapply_tuning": {
        const validIds: string[] = [];
        for (const n of presentNodes) {
          if (!n.agentPublicKey) {
            failed.push({ id: n.id, reason: "node_offline" });
            continue;
          }
          validIds.push(n.id);
        }
        if (validIds.length === 0) return c.json<BatchResult>({ succeeded: [], failed });
        for (const part of chunks(validIds, 90)) {
          await db
            .update(schema.node)
            .set({ tuningGeneration: sql`${schema.node.tuningGeneration} + 1` })
            .where(inArray(schema.node.id, part));
        }
        const pushResult = await pushDesiredStateBounded(c.env, validIds);
        return c.json<BatchResult>({
          succeeded: validIds,
          failed,
          ...(pushResult.pendingPushNodeIds.length > 0 ? { pendingPushNodeIds: pushResult.pendingPushNodeIds } : {}),
        });
      }
      case "add_groups":
      case "remove_groups": {
        const uniqueGroups = [...new Set(action.groupIds)];
        const existingGroups = (
          await Promise.all(
            chunks(uniqueGroups, 90).map((part) =>
              db.select({ id: schema.nodeGroup.id }).from(schema.nodeGroup).where(inArray(schema.nodeGroup.id, part)),
            ),
          )
        )
          .flat()
          .map((g) => g.id);
        if (existingGroups.length === 0) return c.json({ error: "group_not_found" }, 400);
        const validIds = presentNodes.map((n) => n.id);
        const stmts: Parameters<Db["batch"]>[0][number][] = [];
        if (action.type === "add_groups") {
          const pairs = validIds.flatMap((nodeId) => existingGroups.map((groupId) => ({ groupId, nodeId })));
          for (const part of chunks(pairs, 45)) {
            stmts.push(db.insert(schema.nodeGroupMember).values(part).onConflictDoNothing());
          }
        } else {
          for (const nPart of chunks(validIds, 50)) {
            for (const gPart of chunks(existingGroups, 40)) {
              stmts.push(
                db
                  .delete(schema.nodeGroupMember)
                  .where(
                    and(inArray(schema.nodeGroupMember.nodeId, nPart), inArray(schema.nodeGroupMember.groupId, gPart)),
                  ),
              );
            }
          }
        }
        for (const part of chunks(stmts, 100)) {
          const [first, ...rest] = part;
          await db.batch([first!, ...rest]);
        }
        const pushResult = await pushDesiredStateBounded(c.env, validIds);
        return c.json<BatchResult>({
          succeeded: validIds,
          failed,
          ...(pushResult.pendingPushNodeIds.length > 0 ? { pendingPushNodeIds: pushResult.pendingPushNodeIds } : {}),
        });
      }
      case "set_default_outbound": {
        const { defaultOutboundId } = action;
        if (defaultOutboundId !== null) {
          const out = await db
            .select({ id: schema.outbound.id })
            .from(schema.outbound)
            .where(eq(schema.outbound.id, defaultOutboundId))
            .get();
          if (!out) return c.json({ error: "outbound_not_found" }, 404);
        }
        // 逐节点独立做 DAG 环检测：成环项跳过并报告，其余合法项正常生效
        const [allNodes, allOutbounds, allRules] = await Promise.all([
          db.select({ id: schema.node.id, defaultOutboundId: schema.node.defaultOutboundId }).from(schema.node),
          db
            .select({ id: schema.outbound.id, type: schema.outbound.type, targetNodeId: schema.outbound.targetNodeId })
            .from(schema.outbound),
          db
            .select({
              nodeId: schema.routingRule.nodeId,
              enabled: schema.routingRule.enabled,
              action: schema.routingRule.action,
              outboundId: schema.routingRule.outboundId,
            })
            .from(schema.routingRule),
        ]);
        const workingNodes = allNodes.map((n) => ({ ...n }));
        const workingById = new Map(workingNodes.map((n) => [n.id, n]));
        const validIds: string[] = [];
        for (const n of presentNodes) {
          const entry = workingById.get(n.id);
          if (!entry) {
            failed.push({ id: n.id, reason: "not_found" });
            continue;
          }
          const prevOutbound = entry.defaultOutboundId;
          entry.defaultOutboundId = defaultOutboundId;
          const dag = detectRoutingCycle(workingNodes, allOutbounds, allRules);
          if (dag.hasCycle) {
            entry.defaultOutboundId = prevOutbound;
            failed.push({ id: n.id, reason: "routing_cycle" });
          } else {
            validIds.push(n.id);
          }
        }
        if (validIds.length > 0) {
          for (const part of chunks(validIds, 90)) {
            await db.update(schema.node).set({ defaultOutboundId }).where(inArray(schema.node.id, part));
          }
        }
        const pushResult = await pushDesiredStateBounded(c.env, validIds);
        return c.json<BatchResult>({
          succeeded: validIds,
          failed,
          ...(pushResult.pendingPushNodeIds.length > 0 ? { pendingPushNodeIds: pushResult.pendingPushNodeIds } : {}),
        });
      }
    }
  })
  /** 分段推送剩余受影响节点的期望状态（单次上限 40 个 DO） */
  .post("/nodes/batch-push", vValidator("json", NodeBatchPushInput), async (c) => {
    const { nodeIds } = c.req.valid("json");
    const res = await pushDesiredStateBounded(c.env, nodeIds, BATCH_DO_PUSH_LIMIT);
    return c.json<BatchResult>({
      succeeded: res.pushed,
      failed: res.failed,
      ...(res.pendingPushNodeIds.length > 0 ? { pendingPushNodeIds: res.pendingPushNodeIds } : {}),
    });
  })
  .get("/nodes/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const node = await db.select().from(schema.node).where(eq(schema.node.id, id)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const [inbounds, live, certs, settings, job, instance, allRules, relayChains, limitedGrantedUser] =
      await Promise.all([
        db
          .select()
          .from(schema.inbound)
          .where(eq(schema.inbound.nodeId, id))
          .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
        liveInfo(c.env, node),
        db.select().from(schema.certificate).where(eq(schema.certificate.nodeId, id)),
        readCertificateSettings(c.env.DB),
        certificateJob(c.env, node.certificateJobId),
        readSettings(c.env.DB),
        db
          .select()
          .from(schema.routingRule)
          .where(or(eq(schema.routingRule.nodeId, id), isNull(schema.routingRule.nodeId)))
          .orderBy(asc(schema.routingRule.priority), asc(schema.routingRule.createdAt)),
        db
          .select({ id: schema.outbound.id })
          .from(schema.outbound)
          .where(and(eq(schema.outbound.type, "managed_chain"), eq(schema.outbound.targetNodeId, id))),
        db
          .select({ id: schema.user.id })
          .from(schema.user)
          .innerJoin(schema.userNodeGroup, eq(schema.userNodeGroup.userId, schema.user.id))
          .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
          .where(and(eq(schema.nodeGroupMember.nodeId, id), isNotNull(schema.user.maxOnlineIps)))
          .limit(1)
          .get(),
      ]);
    const traffic = (await nodeTrafficViews(c.env.DB, [node], instance.timezone)).get(node.id)!;
    const hosts = settings.zone && node.dnsLabel ? nodeHostnames(node.dnsLabel, settings.zone.name) : null;

    const nodeRules = allRules.filter((r) => r.nodeId === id);
    const compiled = compileNodeRoutingRules(
      id,
      allRules.map((r) => ({
        id: r.id,
        nodeId: r.nodeId,
        enabled: r.enabled,
        priority: r.priority,
        match: r.match,
        action: r.action,
        outboundId: r.outboundId,
        createdAt: r.createdAt.getTime(),
      })),
    );
    const refIds = collectReferencedOutboundIds(node.defaultOutboundId, compiled);
    const chainWarnings: Array<{ outboundId: string; outboundName: string; reason: string }> = [];
    let boundOutbounds: Array<{ id: string; name: string; type: string }> = [];
    if (refIds.length > 0) {
      const refOutbounds = await db.select().from(schema.outbound).where(inArray(schema.outbound.id, refIds));
      boundOutbounds = refOutbounds.map((o) => ({ id: o.id, name: o.name, type: o.type }));
      const chainOutbounds = refOutbounds.filter((o) => o.type === "managed_chain");
      if (chainOutbounds.length > 0) {
        const resolved = await resolveOutbounds(c.env.DB, chainOutbounds);
        for (const out of chainOutbounds) {
          const synth = resolved.get(out.id);
          if (synth && !synth.ok) {
            chainWarnings.push({ outboundId: out.id, outboundName: out.name, reason: synth.reason });
          }
        }
      }
    }
    const usesV2 = Boolean(node.defaultOutboundId) || compiled.length > 0 || relayChains.length > 0;
    const v2OutboundsUnsupported =
      usesV2 && node.agentPublicKey !== null && !live.capabilities.includes("outbounds-v2");
    const v2IpLimitUnsupported =
      Boolean(limitedGrantedUser) && node.agentPublicKey !== null && !live.capabilities.includes("ip-limit-v2");
    const diagnosticsSupported = live.capabilities.includes("diagnostics-v2");

    // 当前处于在线 IP 上限冷却暂停中的用户摘要（读 DO status，不落 D1；仅非空时查用户名）
    const now = Date.now();
    const rawLimited = live.online ? (live.status?.ipLimitedUsers ?? []).filter((u) => u.until > now) : [];
    const limitedUserNames =
      rawLimited.length > 0
        ? new Map(
            (
              await Promise.all(
                chunks([...new Set(rawLimited.map((u) => u.userId))], 90).map((part) =>
                  db
                    .select({ id: schema.user.id, name: schema.user.name })
                    .from(schema.user)
                    .where(inArray(schema.user.id, part)),
                ),
              )
            )
              .flat()
              .map((u) => [u.id, u.name]),
          )
        : new Map<string, string>();
    const ipLimitedUsers = rawLimited.map((u) => ({
      ...u,
      userName: limitedUserNames.get(u.userId) ?? u.userId,
    }));

    return c.json({
      ...presentNode(node, live, traffic),
      inbounds: inbounds.map(presentInbound),
      routingRules: nodeRules,
      boundOutbounds,
      chainWarnings,
      v2OutboundsUnsupported,
      v2IpLimitUnsupported,
      diagnosticsSupported,
      ipLimitedUsers,
      certificate: presentCertificate(certs.find((x) => x.source === "self-signed")),
      acmeCertificate: presentAcmeCertificate(certs.find((x) => x.source === "acme")),
      certificateJob: job && node.certificateJobAt ? { ...job, startedAt: node.certificateJobAt } : null,
      dns: hosts ? { hostname: hosts.direct, cdnHostname: inbounds.some((i) => i.cdn) ? hosts.cdn : null } : null,
      xrayTargetVersion: instance.xrayVersion,
    });
  })
  .patch("/nodes/:id", vValidator("param", IdParam), vValidator("json", NodeInput), async (c) => {
    const { id } = c.req.valid("param");
    const { name, trafficMultiplier } = c.req.valid("json");
    const updated = await getDb(c.env.DB)
      .update(schema.node)
      .set({ name, ...(trafficMultiplier === undefined ? {} : { trafficMultiplier }) })
      .where(eq(schema.node.id, id))
      .returning({ id: schema.node.id })
      .get();
    if (!updated) return c.json({ error: "not_found" }, 404);
    // 倍率影响落库阈值
    if (trafficMultiplier !== undefined) await pushDesiredState(c.env, [id]);
    return c.json({ ok: true as const });
  })
  .delete("/nodes/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const refs = await nodeOutboundReferences(db, id);
    if (refs.outbounds.length > 0) {
      return c.json({ error: "node_referenced_by_outbound", references: refs }, 409);
    }
    let deleted: { id: string; dnsLabel: string | null } | undefined;
    try {
      deleted = await db
        .delete(schema.node)
        .where(eq(schema.node.id, id))
        .returning({ id: schema.node.id, dnsLabel: schema.node.dnsLabel })
        .get();
    } catch (error) {
      if (isForeignKeyError(error)) {
        return c.json({ error: "node_referenced_by_outbound", references: await nodeOutboundReferences(db, id) }, 409);
      }
      throw error;
    }
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await nodeConnection(c.env, id).disconnect(true);
    // 尽力删除节点的 DNS 记录
    const { zone } = await readCertificateSettings(c.env.DB);
    if (zone && deleted.dnsLabel && c.env.DNS_API_TOKEN) {
      c.executionCtx.waitUntil(
        removeNodeDns(c.env.DNS_API_TOKEN, zone, deleted.dnsLabel).catch((e) => console.error("remove dns failed", e)),
      );
    }
    return c.json({ ok: true as const });
  })
  /** 立即（重新）签发节点证书，忽略失败后的等待时间 */
  .post("/nodes/:id/certificate", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const node = await getDb(c.env.DB)
      .select({ id: schema.node.id })
      .from(schema.node)
      .where(eq(schema.node.id, id))
      .get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const [result] = await reconcileCertificates(c.env, [id], { force: true });
    if (result?.status !== "fulfilled") return c.json({ error: "certificate_failed" }, 502);
    return c.json({ result: result.value });
  })
  /** 修改节点调优开关：开启的项由 helper 应用，关闭的项还原（时间同步关闭时不做改动） */
  .patch("/nodes/:id/tuning", vValidator("param", IdParam), vValidator("json", TuningInput), async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = getDb(c.env.DB);
    const node = await db.select({ tuning: schema.node.tuning }).from(schema.node).where(eq(schema.node.id, id)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const tuning = { ...node.tuning, ...input };
    await db.update(schema.node).set({ tuning }).where(eq(schema.node.id, id));
    await pushDesiredState(c.env, [id]);
    return c.json({ tuning });
  })
  /** 重新应用节点调优：递增 generation，helper 即使开关未变也重新执行一次 */
  .post("/nodes/:id/tuning/reapply", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const updated = await getDb(c.env.DB)
      .update(schema.node)
      .set({ tuningGeneration: sql`${schema.node.tuningGeneration} + 1` })
      .where(eq(schema.node.id, id))
      .returning({ generation: schema.node.tuningGeneration })
      .get();
    if (!updated) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, [id]);
    return c.json(updated);
  })
  /**
   * 修改节点流量上限、计费方向与重置周期（ADR-0007）。修改重置周期时从此刻重新起算（每 N 天）；
   * 上限或计费方向改变节点超限状态时记录事件。
   */
  .patch("/nodes/:id/traffic", vValidator("param", IdParam), vValidator("json", NodeTrafficInput), async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = getDb(c.env.DB);
    const [node, settings] = await Promise.all([
      db.select(nodeTrafficColumns).from(schema.node).where(eq(schema.node.id, id)).get(),
      readSettings(c.env.DB),
    ]);
    if (!node) return c.json({ error: "not_found" }, 404);
    const now = Date.now();
    const cycleChanged = JSON.stringify(node.trafficResetCycle) !== JSON.stringify(input.resetCycle);
    const next = {
      ...node,
      trafficCapBytes: input.capBytes,
      trafficDirection: input.direction,
      trafficResetCycle: input.resetCycle,
      ...(cycleChanged ? { trafficPeriodAnchor: new Date(now) } : {}),
    };
    const [before, after] = await Promise.all([
      nodeTrafficViews(c.env.DB, [node], settings.timezone, now),
      nodeTrafficViews(c.env.DB, [next], settings.timezone, now),
    ]);
    await db
      .update(schema.node)
      .set({
        trafficCapBytes: next.trafficCapBytes,
        trafficDirection: next.trafficDirection,
        trafficResetCycle: next.trafficResetCycle,
        trafficPeriodAnchor: next.trafficPeriodAnchor,
      })
      .where(eq(schema.node.id, id));
    // 周期改变时，Agent 重新上报前本周期没有数据：不据此记录事件
    const event = cycleChanged ? null : capEvent(id, before.get(id)!.overCap, after.get(id)!.overCap);
    await Promise.all([pushDesiredState(c.env, [id]), event ? publishEvents(c.env, [event], c.executionCtx) : null]);
    return c.json({ traffic: after.get(id)! });
  })
  /**
   * 校准本周期的节点流量：下发给 Agent（同一个校准只应用一次），并立即更新控制面的记录，
   * 订阅与界面无需等待下一次上报。事件由 Agent 下一次上报时记录。
   */
  .post(
    "/nodes/:id/traffic/calibration",
    vValidator("param", IdParam),
    vValidator("json", NodeTrafficCalibrationInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const { bytes } = c.req.valid("json");
      const db = getDb(c.env.DB);
      const [node, settings] = await Promise.all([
        db.select(nodeTrafficColumns).from(schema.node).where(eq(schema.node.id, id)).get(),
        readSettings(c.env.DB),
      ]);
      if (!node) return c.json({ error: "not_found" }, 404);
      const now = Date.now();
      const period = nodePeriod(node, now, settings.timezone);
      const p = schema.nodeTrafficPeriod;
      const row = await db
        .select()
        .from(p)
        .where(and(eq(p.nodeId, id), eq(p.periodStart, period.start)))
        .get();
      const rx = row?.rx ?? 0;
      const tx = row?.tx ?? 0;
      const counter = {
        rx,
        tx,
        offset: bytes - directedBytes(rx, tx, node.trafficDirection),
        updatedAt: new Date(now),
      };
      await db.batch([
        db
          .update(schema.node)
          .set({ trafficCalibration: { id: ulid(now), periodStart: period.start, bytes } })
          .where(eq(schema.node.id, id)),
        db
          .insert(p)
          .values({ nodeId: id, periodStart: period.start, ...counter })
          .onConflictDoUpdate({ target: [p.nodeId, p.periodStart], set: counter }),
      ]);
      await pushDesiredState(c.env, [id]);
      const views = await nodeTrafficViews(c.env.DB, [node], settings.timezone, now);
      return c.json({ traffic: views.get(id)! });
    },
  )
  /** 节点最近 30 天每天的网卡流量（实例时区的自然日；当前小时的数据可能尚未落库） */
  .get("/nodes/:id/traffic/daily", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const { timezone } = await readSettings(c.env.DB);
    const now = Date.now();
    const since = startOfDayAt(now - (TRAFFIC_DAYS - 1) * 86_400_000, timezone);
    const d = schema.nodeTrafficDaily;
    const rows = await getDb(c.env.DB)
      .select({ day: d.day, rx: d.rx, tx: d.tx })
      .from(d)
      .where(and(eq(d.nodeId, id), gte(d.day, since)));
    const byDay = new Map(rows.map((r) => [r.day, r]));
    // 每天一个点（实例时区的 00:00），没有数据的日子为 0
    const points = dayStarts(since, now, timezone).map((at) => ({
      at,
      rx: byDay.get(at)?.rx ?? 0,
      tx: byDay.get(at)?.tx ?? 0,
    }));
    return c.json({ timezone, points });
  })
  /** 最新发布的 Agent 版本（读取发布清单，缓存 10 分钟）；不可用时为 null */
  .get("/agent-release", async (c) => c.json({ version: await latestAgentVersion() }))
  /** 升级节点上的 Agent 到最新发布版本（ADR-0006：helper 验签后替换二进制） */
  .post("/nodes/:id/agent-upgrade", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const node = await getDb(c.env.DB)
      .select({ enrolled: schema.node.enrolledAt, agentVersion: schema.node.agentVersion })
      .from(schema.node)
      .where(eq(schema.node.id, id))
      .get();
    if (!node) return c.json({ error: "not_found" }, 404);
    if (!node.enrolled) return c.json({ error: "node_offline" }, 409);
    const latest = await latestAgentVersion();
    if (!latest) return c.json({ error: "release_unavailable" }, 502);
    if (!agentUpgradable(node.agentVersion, latest)) return c.json({ error: "up_to_date" }, 409);
    const res = await nodeConnection(c.env, id).upgradeAgent(latest);
    if ("error" in res) return c.json({ error: res.error }, 409);
    return c.json({ id: res.id, version: latest });
  })
  /** 节点诊断：同步（日志尾部、运行自检、出站连通性）与异步（流媒体解锁、受控测速），0 次 D1 写入（ADR-0014） */
  .post("/nodes/:id/diagnostics", vValidator("param", IdParam), vValidator("json", DiagnosticInput), async (c) => {
    const { id } = c.req.valid("param");
    const { kind, outboundTag } = c.req.valid("json");
    const db = getDb(c.env.DB);
    const node = await db
      .select({ ...nodeTrafficColumns, agentPublicKey: schema.node.agentPublicKey })
      .from(schema.node)
      .where(eq(schema.node.id, id))
      .get();
    if (!node) return c.json({ error: "not_found" }, 404);
    if (!node.agentPublicKey) return c.json({ error: "node_offline" }, 409);

    const stub = nodeConnection(c.env, id);
    if (!isAsyncDiagnosticKind(kind)) {
      const res = await stub.runDiagnostic(kind as SyncDiagnosticKind, outboundTag);
      if ("error" in res) {
        const status = res.error === "diagnostic_timeout" ? 504 : res.error === "outbound_not_found" ? 400 : 409;
        return c.json({ error: res.error }, status);
      }
      return c.json({ mode: "sync" as const, result: res.result });
    }

    if (kind === "speedtest") {
      const settings = await readSettings(c.env.DB);
      const traffic = (await nodeTrafficViews(c.env.DB, [node], settings.timezone)).get(id);
      if (traffic?.overCap) return c.json({ error: "node_over_cap" }, 409);
      if (traffic?.capBytes !== null && traffic !== undefined) {
        const remaining = traffic.capBytes - traffic.bytes;
        if (remaining < SPEEDTEST_MIN_REMAINING_BYTES) {
          return c.json({ error: "node_traffic_insufficient" }, 409);
        }
      }
    }

    const res = await stub.startDiagnostic(kind, outboundTag);
    if ("error" in res) {
      const status = res.error === "diagnostic_timeout" ? 504 : res.error === "outbound_not_found" ? 400 : 409;
      return c.json({ error: res.error, ...(res.activeJobId ? { activeJobId: res.activeJobId } : {}) }, status);
    }
    return c.json({ mode: "async" as const, job: res.job }, 202);
  })
  /** 读取该节点当前（或最近 10 分钟内）的异步诊断状态，0 次 D1 写入 */
  .get("/nodes/:id/diagnostics/current", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const node = await getDb(c.env.DB)
      .select({ id: schema.node.id, agentPublicKey: schema.node.agentPublicKey })
      .from(schema.node)
      .where(eq(schema.node.id, id))
      .get();
    if (!node) return c.json({ error: "not_found" }, 404);
    if (!node.agentPublicKey) return c.json({ job: null });
    const job = await nodeConnection(c.env, id).getDiagnostic();
    return c.json({ job });
  })
  /** 轮询指定 jobId 的异步诊断结果，0 次 D1 写入 */
  .get("/nodes/:id/diagnostics/:jobId", vValidator("param", DiagnosticJobParam), async (c) => {
    const { id, jobId } = c.req.valid("param");
    const node = await getDb(c.env.DB)
      .select({ id: schema.node.id, agentPublicKey: schema.node.agentPublicKey })
      .from(schema.node)
      .where(eq(schema.node.id, id))
      .get();
    if (!node) return c.json({ error: "not_found" }, 404);
    if (!node.agentPublicKey) return c.json({ error: "not_found" }, 404);
    const job = await nodeConnection(c.env, id).getDiagnostic(jobId);
    if (!job) return c.json({ error: "not_found" }, 404);
    return c.json({ job });
  })
  /** 节点最近的事件：上下线、节点超限、超限解除与流量预警 */
  .get("/nodes/:id/events", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const rows = await getDb(c.env.DB)
      .select({ id: schema.events.id, type: schema.events.type, createdAt: schema.events.createdAt })
      .from(schema.events)
      .where(
        and(
          inArray(schema.events.type, [...NODE_EVENT_TYPES]),
          sql`json_extract(${schema.events.payload}, '$.nodeId') = ${id}`,
        ),
      )
      .orderBy(desc(schema.events.createdAt))
      .limit(20);
    return c.json(rows);
  })
  /** 重新生成接入令牌：用于令牌过期，或节点重装后重新接入 */
  .post("/nodes/:id/enrollment-token", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const node = await db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, id)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    return c.json(await newEnrollmentToken(db, id));
  })
  // ---- 入站 ----
  .post("/nodes/:id/inbounds", vValidator("param", IdParam), vValidator("json", InboundInput), async (c) => {
    const { id: nodeId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const node = await db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, nodeId)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const hop = body.kind === "hysteria2" ? body.hopPorts : null;
    const portError = await checkPorts(db, nodeId, body.kind, body.port, hop);
    if (portError) return c.json({ error: portError }, 409);
    const cdn = (body.kind === "vless-ws" || body.kind === "vless-xhttp") && body.cdn;
    const cdnError = await checkCdn(c.env.DB, cdn, body.port);
    if (cdnError) return c.json({ error: cdnError }, 400);
    const id = ulid();
    try {
      await db.insert(schema.inbound).values({
        id,
        nodeId,
        name: body.name,
        network: networkOf(body.kind),
        port: body.port,
        cdn,
        ...(await inboundConfig(body)),
      });
    } catch (err) {
      if (String(err).includes("UNIQUE")) return c.json({ error: "port_conflict" }, 409);
      throw err;
    }
    await pushDesiredState(c.env, [nodeId]);
    reconcileLater(c, nodeId);
    return c.json({ id }, 201);
  })
  /** 编辑入站：类型不可更改 */
  .patch("/inbounds/:id", vValidator("param", IdParam), vValidator("json", InboundInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.inbound).where(eq(schema.inbound.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (kindOf(existing.protocol, existing.transport.type) !== body.kind)
      return c.json({ error: "kind_mismatch" }, 400);
    const hop = body.kind === "hysteria2" ? body.hopPorts : null;
    const portError = await checkPorts(db, existing.nodeId, body.kind, body.port, hop, id);
    if (portError) return c.json({ error: portError }, 409);
    const cdn = (body.kind === "vless-ws" || body.kind === "vless-xhttp") && body.cdn;
    const cdnError = await checkCdn(c.env.DB, cdn, body.port);
    if (cdnError) return c.json({ error: cdnError }, 400);
    try {
      await db
        .update(schema.inbound)
        .set({ name: body.name, port: body.port, cdn, ...(await inboundConfig(body, existing)) })
        .where(eq(schema.inbound.id, id));
    } catch (err) {
      if (String(err).includes("UNIQUE")) return c.json({ error: "port_conflict" }, 409);
      throw err;
    }
    await pushDesiredState(c.env, [existing.nodeId]);
    await pushChainSourcesForTarget(c.env, existing.nodeId);
    reconcileLater(c, existing.nodeId);
    return c.json({ ok: true as const });
  })
  .delete("/inbounds/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const refs = await inboundOutboundReferences(db, id);
    if (refs.outbounds.length > 0) {
      return c.json({ error: "inbound_referenced_by_outbound", references: refs }, 409);
    }
    let deleted: { nodeId: string } | undefined;
    try {
      deleted = await db
        .delete(schema.inbound)
        .where(eq(schema.inbound.id, id))
        .returning({ nodeId: schema.inbound.nodeId })
        .get();
    } catch (error) {
      if (isForeignKeyError(error)) {
        return c.json(
          { error: "inbound_referenced_by_outbound", references: await inboundOutboundReferences(db, id) },
          409,
        );
      }
      throw error;
    }
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, [deleted.nodeId]);
    reconcileLater(c, deleted.nodeId);
    return c.json({ ok: true as const });
  })
  /** 克隆到另一个（或同一个）节点：复制配置，Reality 重新生成密钥；TLS 入站使用目标节点自己的证书 */
  .post("/inbounds/:id/clone", vValidator("param", IdParam), vValidator("json", CloneInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const [source, target] = await Promise.all([
      db.select().from(schema.inbound).where(eq(schema.inbound.id, id)).get(),
      db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, body.nodeId)).get(),
    ]);
    if (!source || !target) return c.json({ error: "not_found" }, 404);
    const kind = kindOf(source.protocol, source.transport.type);
    // 端口跳跃范围随端口整体平移
    const hop = hopPortsOf(source.transport);
    const shift = body.port - source.port;
    const movedHop = hop ? { start: hop.start + shift, end: hop.end + shift } : null;
    if (
      movedHop &&
      (movedHop.start < HOP_PORT_MIN ||
        movedHop.end > HOP_PORT_MAX ||
        (movedHop.start <= 10085 && 10085 <= movedHop.end))
    ) {
      return c.json({ error: "port_conflict" }, 409);
    }
    const portError = await checkPorts(db, body.nodeId, kind, body.port, movedHop);
    if (portError) return c.json({ error: portError }, 409);
    const cdnError = await checkCdn(c.env.DB, source.cdn, body.port);
    if (cdnError) return c.json({ error: cdnError }, 400);
    const transport: InboundTransport =
      source.transport.type === "hysteria" ? { type: "hysteria", hopPorts: movedHop } : source.transport;
    const security =
      source.security.type === "reality"
        ? await newRealitySecurity(source.security.target, source.security.serverNames)
        : source.security;
    const newId = ulid();
    try {
      await db.insert(schema.inbound).values({
        id: newId,
        nodeId: body.nodeId,
        name: source.name,
        protocol: source.protocol,
        network: source.network,
        port: body.port,
        transport,
        security,
        flow: source.flow,
        cdn: source.cdn,
      });
    } catch (err) {
      if (String(err).includes("UNIQUE")) return c.json({ error: "port_conflict" }, 409);
      throw err;
    }
    await pushDesiredState(c.env, [body.nodeId]);
    reconcileLater(c, body.nodeId);
    return c.json({ id: newId }, 201);
  })
  // ---- 路由策略 ----
  .get("/routing-policy", async (c) => c.json(await readRoutingPolicy(c.env.DB)))
  .put("/routing-policy", vValidator("json", RoutingPolicyInput), async (c) => {
    const policy = c.req.valid("json");
    await writeRoutingPolicy(c.env.DB, policy);
    await pushDesiredState(c.env, await enrolledNodeIds(c.env.DB));
    return c.json(policy);
  });
