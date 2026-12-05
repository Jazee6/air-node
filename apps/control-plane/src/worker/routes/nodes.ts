import { ulid } from "@airnode/domain";
import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import {
  type HopPorts,
  InboundInput,
  type InboundKind,
  kindOf,
  networkOf,
  rangesOverlap,
} from "../../shared/inbounds.ts";
import { CDN_HTTPS_PORTS } from "../../shared/certificates.ts";
import { RoutingPolicyInput } from "../../shared/routing-policy.ts";
import { isStagingDirectory, readCertificateSettings } from "../certificate-settings.ts";
import { certificateJob, nodeHostnames, reconcileCertificates, removeNodeDns } from "../certificates.ts";
import { ENROLLMENT_TOKEN_TTL_MS, RESERVED_PORTS } from "../constants.ts";
import { type Db, getDb, schema } from "../db/index.ts";
import type { InboundSecurity, InboundTransport } from "../db/schema.ts";
import { enrolledNodeIds, nodeConnection, pushDesiredState } from "../desired-state.ts";
import { generateX25519KeyPair, randomHex, randomToken, sha256Hex } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import type { NodeLiveInfo } from "../node-connection.ts";
import { readRoutingPolicy, writeRoutingPolicy } from "../routing-policy.ts";
import type { AppEnv } from "../types.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });
const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));

const NodeInput = v.object({
  name: Name,
  /** 流量倍率：修改只影响此后落库的流量，不追溯重算 */
  trafficMultiplier: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(100))),
});

const CloneInput = v.object({ nodeId: v.pipe(v.string(), v.minLength(1)), port: Port });

type NodeRow = typeof schema.node.$inferSelect;
type InboundRow = typeof schema.inbound.$inferSelect;

const OFFLINE: NodeLiveInfo = {
  online: false,
  connectedAt: null,
  disconnectedAt: null,
  desiredRevision: 0,
  appliedRevision: null,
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

function presentNode(node: NodeRow, live: NodeLiveInfo) {
  const { agentPublicKey, ...rest } = node;
  return { ...rest, enrolled: agentPublicKey !== null, live };
}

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
    const nodes = await getDb(c.env.DB).select().from(schema.node).orderBy(asc(schema.node.createdAt));
    const live = await Promise.all(nodes.map((n) => liveInfo(c.env, n)));
    return c.json(nodes.map((n, i) => presentNode(n, live[i]!)));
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
  .get("/nodes/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const node = await db.select().from(schema.node).where(eq(schema.node.id, id)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const [inbounds, live, certs, settings, job] = await Promise.all([
      db
        .select()
        .from(schema.inbound)
        .where(eq(schema.inbound.nodeId, id))
        .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
      liveInfo(c.env, node),
      db.select().from(schema.certificate).where(eq(schema.certificate.nodeId, id)),
      readCertificateSettings(c.env.DB),
      certificateJob(c.env, node.certificateJobId),
    ]);
    const hosts = settings.zone && node.dnsLabel ? nodeHostnames(node.dnsLabel, settings.zone.name) : null;
    return c.json({
      ...presentNode(node, live),
      inbounds: inbounds.map(presentInbound),
      certificate: presentCertificate(certs.find((x) => x.source === "self-signed")),
      acmeCertificate: presentAcmeCertificate(certs.find((x) => x.source === "acme")),
      certificateJob: job && node.certificateJobAt ? { ...job, startedAt: node.certificateJobAt } : null,
      dns: hosts ? { hostname: hosts.direct, cdnHostname: inbounds.some((i) => i.cdn) ? hosts.cdn : null } : null,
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
    const deleted = await db
      .delete(schema.node)
      .where(eq(schema.node.id, id))
      .returning({ id: schema.node.id, dnsLabel: schema.node.dnsLabel })
      .get();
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
    const cdn = body.kind === "vless-ws" && body.cdn;
    const cdnError = await checkCdn(c.env.DB, cdn, body.port);
    if (cdnError) return c.json({ error: cdnError }, 400);
    const id = ulid();
    await db.insert(schema.inbound).values({
      id,
      nodeId,
      name: body.name,
      network: networkOf(body.kind),
      port: body.port,
      cdn,
      ...(await inboundConfig(body)),
    });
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
    const cdn = body.kind === "vless-ws" && body.cdn;
    const cdnError = await checkCdn(c.env.DB, cdn, body.port);
    if (cdnError) return c.json({ error: cdnError }, 400);
    await db
      .update(schema.inbound)
      .set({ name: body.name, port: body.port, cdn, ...(await inboundConfig(body, existing)) })
      .where(eq(schema.inbound.id, id));
    await pushDesiredState(c.env, [existing.nodeId]);
    reconcileLater(c, existing.nodeId);
    return c.json({ ok: true as const });
  })
  .delete("/inbounds/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const deleted = await getDb(c.env.DB)
      .delete(schema.inbound)
      .where(eq(schema.inbound.id, id))
      .returning({ nodeId: schema.inbound.nodeId })
      .get();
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
    if (movedHop && (movedHop.start < 1 || movedHop.end > 65535)) return c.json({ error: "port_conflict" }, 409);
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
