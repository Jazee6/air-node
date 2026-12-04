import { ulid, vlessRealityLink } from "@airnode/domain";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { RoutingPolicyInput } from "../../shared/routing-policy.ts";
import { ENROLLMENT_TOKEN_TTL_MS, RESERVED_PORTS } from "../constants.ts";
import { type Db, getDb, schema } from "../db/index.ts";
import { enrolledNodeIds, nodeConnection, pushDesiredState } from "../desired-state.ts";
import { generateX25519KeyPair, randomHex, randomToken, sha256Hex } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import type { NodeLiveInfo } from "../node-connection.ts";
import { readRoutingPolicy, writeRoutingPolicy } from "../routing-policy.ts";
import type { AppEnv } from "../types.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });
const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));
/** host:port */
const Target = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+:\d{1,5}$/), v.maxLength(255));
const ServerName = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+$/), v.maxLength(253));

const NodeInput = v.object({ name: Name });

const InboundInput = v.object({
  name: Name,
  port: Port,
  target: Target,
  serverNames: v.pipe(v.array(ServerName), v.minLength(1), v.maxLength(16)),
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

function presentInbound(inbound: InboundRow, node: Pick<NodeRow, "name" | "publicIp">) {
  const { privateKey: _secret, ...security } = inbound.security;
  const testLink =
    inbound.testCredential && node.publicIp
      ? vlessRealityLink({
          credential: inbound.testCredential,
          host: node.publicIp,
          port: inbound.port,
          flow: inbound.flow,
          serverName: security.serverNames[0] ?? "",
          publicKey: security.publicKey,
          shortId: security.shortIds[0] ?? "",
          name: `${node.name} ${inbound.name}`,
        })
      : null;
  return { ...inbound, security, testLink };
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

async function portTaken(db: Db, nodeId: string, port: number, exceptId?: string) {
  const row = await db
    .select({ id: schema.inbound.id })
    .from(schema.inbound)
    .where(
      and(
        eq(schema.inbound.nodeId, nodeId),
        eq(schema.inbound.port, port),
        ...(exceptId ? [ne(schema.inbound.id, exceptId)] : []),
      ),
    )
    .get();
  return row !== undefined;
}

export const nodeRoutes = new Hono<AppEnv>()
  // ---- 节点 ----
  .get("/nodes", async (c) => {
    const nodes = await getDb(c.env.DB).select().from(schema.node).orderBy(asc(schema.node.createdAt));
    const live = await Promise.all(nodes.map((n) => liveInfo(c.env, n)));
    return c.json(nodes.map((n, i) => presentNode(n, live[i]!)));
  })
  .post("/nodes", vValidator("json", NodeInput), async (c) => {
    const { name } = c.req.valid("json");
    const db = getDb(c.env.DB);
    const id = ulid();
    await db.insert(schema.node).values({ id, name });
    const enrollment = await newEnrollmentToken(db, id);
    return c.json({ id, enrollment }, 201);
  })
  .get("/nodes/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const node = await db.select().from(schema.node).where(eq(schema.node.id, id)).get();
    if (!node) return c.json({ error: "not_found" }, 404);
    const [inbounds, live] = await Promise.all([
      db
        .select()
        .from(schema.inbound)
        .where(eq(schema.inbound.nodeId, id))
        .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
      liveInfo(c.env, node),
    ]);
    return c.json({ ...presentNode(node, live), inbounds: inbounds.map((i) => presentInbound(i, node)) });
  })
  .patch("/nodes/:id", vValidator("param", IdParam), vValidator("json", NodeInput), async (c) => {
    const { id } = c.req.valid("param");
    const { name } = c.req.valid("json");
    const updated = await getDb(c.env.DB)
      .update(schema.node)
      .set({ name })
      .where(eq(schema.node.id, id))
      .returning({ id: schema.node.id })
      .get();
    if (!updated) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true as const });
  })
  .delete("/nodes/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const deleted = await db
      .delete(schema.node)
      .where(eq(schema.node.id, id))
      .returning({ id: schema.node.id })
      .get();
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await nodeConnection(c.env, id).disconnect(true);
    return c.json({ ok: true as const });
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
  .post(
    "/nodes/:id/inbounds",
    vValidator("param", IdParam),
    vValidator("json", InboundInput),
    async (c) => {
      const { id: nodeId } = c.req.valid("param");
      const body = c.req.valid("json");
      const db = getDb(c.env.DB);
      const node = await db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, nodeId)).get();
      if (!node) return c.json({ error: "not_found" }, 404);
      if (RESERVED_PORTS.includes(body.port)) return c.json({ error: "port_reserved" }, 409);
      if (await portTaken(db, nodeId, body.port)) return c.json({ error: "port_conflict" }, 409);
      const id = ulid();
      await db.insert(schema.inbound).values({
        id,
        nodeId,
        name: body.name,
        protocol: "vless",
        port: body.port,
        transport: { type: "raw" },
        security: await newRealitySecurity(body.target, body.serverNames),
        flow: "xtls-rprx-vision",
        testCredential: crypto.randomUUID(),
      });
      await pushDesiredState(c.env, [nodeId]);
      return c.json({ id }, 201);
    },
  )
  .patch("/inbounds/:id", vValidator("param", IdParam), vValidator("json", InboundInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.inbound).where(eq(schema.inbound.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (RESERVED_PORTS.includes(body.port)) return c.json({ error: "port_reserved" }, 409);
    if (await portTaken(db, existing.nodeId, body.port, id)) return c.json({ error: "port_conflict" }, 409);
    await db
      .update(schema.inbound)
      .set({
        name: body.name,
        port: body.port,
        security: { ...existing.security, target: body.target, serverNames: body.serverNames },
      })
      .where(eq(schema.inbound.id, id));
    await pushDesiredState(c.env, [existing.nodeId]);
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
    return c.json({ ok: true as const });
  })
  /** 克隆到另一个（或同一个）节点：复制配置，重新生成密钥与测试凭据 */
  .post("/inbounds/:id/clone", vValidator("param", IdParam), vValidator("json", CloneInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const [source, target] = await Promise.all([
      db.select().from(schema.inbound).where(eq(schema.inbound.id, id)).get(),
      db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, body.nodeId)).get(),
    ]);
    if (!source || !target) return c.json({ error: "not_found" }, 404);
    if (RESERVED_PORTS.includes(body.port)) return c.json({ error: "port_reserved" }, 409);
    if (await portTaken(db, body.nodeId, body.port)) return c.json({ error: "port_conflict" }, 409);
    const newId = ulid();
    await db.insert(schema.inbound).values({
      id: newId,
      nodeId: body.nodeId,
      name: source.name,
      protocol: source.protocol,
      port: body.port,
      transport: source.transport,
      security: await newRealitySecurity(source.security.target, source.security.serverNames),
      flow: source.flow,
      testCredential: crypto.randomUUID(),
    });
    await pushDesiredState(c.env, [body.nodeId]);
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
