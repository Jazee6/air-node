import { MAX_EFFECTIVE_RULES_PER_NODE, ulid } from "@airnode/domain";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { kindOf } from "../../shared/inbounds.ts";
import { OutboundCreateInput, OutboundUpdateInput } from "../../shared/outbounds.ts";
import {
  NodeDefaultOutboundInput,
  RoutingRuleInput,
  RoutingRulePatchInput,
  RoutingRuleReorderInput,
} from "../../shared/routing-policy.ts";
import { getDb, schema } from "../db/index.ts";
import { enrolledNodeIds, nodeConnection, pushDesiredState } from "../desired-state.ts";
import { vValidator } from "../lib/validator.ts";
import {
  affectedNodesByOutbound,
  buildStoredConfig,
  type ChainStatus,
  checkRoutingDag,
  isForeignKeyError,
  outboundReferences,
  presentOutbound,
  resolveOutbounds,
} from "../outbounds.ts";
import { chunks } from "../usage.ts";
import type { AppEnv } from "../types.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });
const RulesQuery = v.object({ nodeId: v.optional(v.pipe(v.string(), v.minLength(1))) });

/** 将环路径中的节点 ID 附带节点名称返回给前端提示 */
async function enrichCycle(db: ReturnType<typeof getDb>, cycle: string[]) {
  const unique = [...new Set(cycle)];
  const rows =
    unique.length > 0
      ? await db
          .select({ id: schema.node.id, name: schema.node.name })
          .from(schema.node)
          .where(inArray(schema.node.id, unique))
      : [];
  const names = new Map(rows.map((r) => [r.id, r.name]));
  return cycle.map((id) => ({ id, name: names.get(id) ?? id }));
}

export const outboundRoutes = new Hono<AppEnv>()
  // ---- 出站 ----
  .get("/outbounds", async (c) => {
    const db = getDb(c.env.DB);
    const [rows, nodes, inbounds, rules] = await Promise.all([
      db.select().from(schema.outbound).orderBy(asc(schema.outbound.createdAt)),
      db
        .select({
          id: schema.node.id,
          name: schema.node.name,
          defaultOutboundId: schema.node.defaultOutboundId,
          publicIpv4: schema.node.publicIpv4,
          publicIpv6: schema.node.publicIpv6,
          dnsLabel: schema.node.dnsLabel,
          dnsSyncedZone: schema.node.dnsSyncedZone,
        })
        .from(schema.node),
      db.select().from(schema.inbound),
      db.select({ outboundId: schema.routingRule.outboundId }).from(schema.routingRule),
    ]);
    const resolved = await resolveOutbounds(c.env.DB, rows, { nodes, inbounds });
    const nodeNames = new Map(nodes.map((n) => [n.id, n.name]));
    const inboundNames = new Map(inbounds.map((i) => [i.id, i.name]));
    const refCounts = new Map<string, number>();
    for (const n of nodes) {
      if (n.defaultOutboundId) refCounts.set(n.defaultOutboundId, (refCounts.get(n.defaultOutboundId) ?? 0) + 1);
    }
    for (const r of rules) {
      if (r.outboundId) refCounts.set(r.outboundId, (refCounts.get(r.outboundId) ?? 0) + 1);
    }
    return c.json(
      rows.map((row) => {
        let chainStatus: ChainStatus | null = null;
        if (row.type === "managed_chain") {
          const synth = resolved.get(row.id);
          chainStatus = synth?.ok
            ? { status: "ready" }
            : { status: "unreachable", reason: synth?.reason ?? "target_missing" };
        }
        return presentOutbound(row, {
          targetNodeName: row.targetNodeId ? (nodeNames.get(row.targetNodeId) ?? null) : null,
          targetInboundName: row.targetInboundId ? (inboundNames.get(row.targetInboundId) ?? null) : null,
          chainStatus,
          referenceCount: refCounts.get(row.id) ?? 0,
        });
      }),
    );
  })
  /** 供受管节点链式出站表单选择目标节点与入站 */
  .get("/outbounds/chain-targets", async (c) => {
    const db = getDb(c.env.DB);
    const [nodes, inbounds] = await Promise.all([
      db.select({ id: schema.node.id, name: schema.node.name }).from(schema.node).orderBy(asc(schema.node.createdAt)),
      db
        .select({
          id: schema.inbound.id,
          nodeId: schema.inbound.nodeId,
          name: schema.inbound.name,
          protocol: schema.inbound.protocol,
          port: schema.inbound.port,
          transport: schema.inbound.transport,
          cdn: schema.inbound.cdn,
        })
        .from(schema.inbound)
        .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
    ]);
    const byNode = new Map<string, Array<{ id: string; name: string; kind: string; port: number; cdn: boolean }>>();
    for (const i of inbounds) {
      const list = byNode.get(i.nodeId) ?? [];
      list.push({ id: i.id, name: i.name, kind: kindOf(i.protocol, i.transport.type), port: i.port, cdn: i.cdn });
      byNode.set(i.nodeId, list);
    }
    return c.json(nodes.map((n) => ({ id: n.id, name: n.name, inbounds: byNode.get(n.id) ?? [] })));
  })
  .post("/outbounds", vValidator("json", OutboundCreateInput), async (c) => {
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const id = ulid();
    const now = new Date();
    let targetNodeId: string | null = null;
    let targetInboundId: string | null = null;
    let relayCredential: string | null = null;

    if (body.type === "managed_chain") {
      const targetInbound = await db
        .select({ id: schema.inbound.id, nodeId: schema.inbound.nodeId })
        .from(schema.inbound)
        .where(and(eq(schema.inbound.id, body.targetInboundId), eq(schema.inbound.nodeId, body.targetNodeId)))
        .get();
      if (!targetInbound) return c.json({ error: "target_not_found" }, 404);
      targetNodeId = body.targetNodeId;
      targetInboundId = body.targetInboundId;
      relayCredential = crypto.randomUUID();
    }

    const config = buildStoredConfig(body);
    await db.insert(schema.outbound).values({
      id,
      name: body.name,
      type: body.type,
      config,
      targetNodeId,
      targetInboundId,
      relayCredential,
      createdAt: now,
      updatedAt: now,
    });

    if (targetNodeId) {
      await pushDesiredState(c.env, [targetNodeId]);
    }
    return c.json({ id }, 201);
  })
  .patch("/outbounds/:id", vValidator("param", IdParam), vValidator("json", OutboundUpdateInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.outbound).where(eq(schema.outbound.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (existing.type !== body.type) return c.json({ error: "type_mismatch" }, 400);

    let targetNodeId = existing.targetNodeId;
    let targetInboundId = existing.targetInboundId;
    if (body.type === "managed_chain") {
      const targetInbound = await db
        .select({ id: schema.inbound.id, nodeId: schema.inbound.nodeId })
        .from(schema.inbound)
        .where(and(eq(schema.inbound.id, body.targetInboundId), eq(schema.inbound.nodeId, body.targetNodeId)))
        .get();
      if (!targetInbound) return c.json({ error: "target_not_found" }, 404);
      targetNodeId = body.targetNodeId;
      targetInboundId = body.targetInboundId;

      const dag = await checkRoutingDag(db, {
        outboundOverride: { id, type: "managed_chain", targetNodeId },
      });
      if (dag.hasCycle) {
        return c.json({ error: "routing_cycle", cycle: await enrichCycle(db, dag.cycle) }, 409);
      }
    }

    const config = buildStoredConfig(body, existing.config);
    await db
      .update(schema.outbound)
      .set({
        name: body.name,
        config,
        targetNodeId,
        targetInboundId,
        updatedAt: new Date(),
      })
      .where(eq(schema.outbound.id, id));

    // 先推目标节点（含新旧目标节点），再推所有引用源节点，避免切换瞬间认证失败
    const targetNodes = [existing.targetNodeId, targetNodeId].filter((x): x is string => Boolean(x));
    if (targetNodes.length > 0) {
      await pushDesiredState(c.env, targetNodes);
    }
    const sources = await affectedNodesByOutbound(c.env.DB, id);
    if (sources.length > 0) {
      await pushDesiredState(c.env, sources);
    }
    return c.json({ ok: true as const });
  })
  /** 轮换受管链式出站的中继凭据：先推目标节点并等待 ack 确认生效，再推所有引用源节点；目标离线或失败则回滚拒绝 */
  .post("/outbounds/:id/rotate-credential", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.outbound).where(eq(schema.outbound.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (existing.type !== "managed_chain" || !existing.targetNodeId) {
      return c.json({ error: "not_managed_chain" }, 400);
    }
    const targetConn = nodeConnection(c.env, existing.targetNodeId);
    const targetInfo = await targetConn.info();
    if (!targetInfo.online) {
      return c.json({ error: "target_node_offline" }, 409);
    }
    const nextCredential = crypto.randomUUID();
    await db
      .update(schema.outbound)
      .set({ relayCredential: nextCredential, updatedAt: new Date() })
      .where(eq(schema.outbound.id, id));
    const ack = await targetConn.pushAndWaitAck(existing.targetNodeId);
    if (!ack.ok) {
      // 目标节点未确认生效：回滚中继凭据，避免与源节点凭据失步断链
      await db
        .update(schema.outbound)
        .set({ relayCredential: existing.relayCredential, updatedAt: new Date() })
        .where(eq(schema.outbound.id, id));
      await pushDesiredState(c.env, [existing.targetNodeId]);
      return c.json({ error: ack.error === "node_offline" ? "target_node_offline" : ack.error }, 409);
    }
    const sources = await affectedNodesByOutbound(c.env.DB, id);
    if (sources.length > 0) {
      await pushDesiredState(c.env, sources);
    }
    return c.json({ ok: true as const });
  })
  .delete("/outbounds/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const existing = await db
      .select({ id: schema.outbound.id, type: schema.outbound.type, targetNodeId: schema.outbound.targetNodeId })
      .from(schema.outbound)
      .where(eq(schema.outbound.id, id))
      .get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    const references = await outboundReferences(db, id);
    if (references.nodes.length > 0 || references.rules.length > 0) {
      return c.json({ error: "outbound_in_use", references }, 409);
    }
    try {
      await db.delete(schema.outbound).where(eq(schema.outbound.id, id));
    } catch (error) {
      if (isForeignKeyError(error)) {
        return c.json({ error: "outbound_in_use", references: await outboundReferences(db, id) }, 409);
      }
      throw error;
    }
    if (existing.type === "managed_chain" && existing.targetNodeId) {
      await pushDesiredState(c.env, [existing.targetNodeId]);
    }
    return c.json({ ok: true as const });
  })
  // ---- 分层路由规则（全局与节点级） ----
  .get("/routing-rules", vValidator("query", RulesQuery), async (c) => {
    const { nodeId } = c.req.valid("query");
    const db = getDb(c.env.DB);
    const rows = await db
      .select()
      .from(schema.routingRule)
      .where(nodeId ? eq(schema.routingRule.nodeId, nodeId) : isNull(schema.routingRule.nodeId))
      .orderBy(asc(schema.routingRule.priority), asc(schema.routingRule.createdAt));
    return c.json(rows);
  })
  .post("/routing-rules", vValidator("json", RoutingRuleInput), async (c) => {
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const nodeId = body.nodeId ?? null;
    const outboundId = body.action === "outbound" ? (body.outboundId ?? null) : null;

    if (nodeId) {
      const node = await db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, nodeId)).get();
      if (!node) return c.json({ error: "node_not_found" }, 404);
      if (body.match.inboundIds && body.match.inboundIds.length > 0) {
        const nodeInbounds = await db
          .select({ id: schema.inbound.id })
          .from(schema.inbound)
          .where(eq(schema.inbound.nodeId, nodeId));
        const valid = new Set(nodeInbounds.map((i) => i.id));
        if (body.match.inboundIds.some((iid) => !valid.has(iid))) {
          return c.json({ error: "inbound_not_found" }, 400);
        }
      }
    }
    if (outboundId) {
      const out = await db
        .select({ id: schema.outbound.id })
        .from(schema.outbound)
        .where(eq(schema.outbound.id, outboundId))
        .get();
      if (!out) return c.json({ error: "outbound_not_found" }, 404);
    }

    // 检查单节点生效规则条数上限（architecture §8）
    const existingRules = await db
      .select({ id: schema.routingRule.id, nodeId: schema.routingRule.nodeId, enabled: schema.routingRule.enabled })
      .from(schema.routingRule)
      .where(
        nodeId
          ? or(eq(schema.routingRule.nodeId, nodeId), isNull(schema.routingRule.nodeId))
          : eq(schema.routingRule.enabled, true),
      );
    if (body.enabled) {
      if (nodeId) {
        const count = existingRules.filter((r) => r.enabled).length;
        if (count >= MAX_EFFECTIVE_RULES_PER_NODE) return c.json({ error: "too_many_rules" }, 409);
      } else {
        const globalCount = existingRules.filter((r) => r.nodeId === null && r.enabled).length;
        const maxPerNode = new Map<string, number>();
        for (const r of existingRules) {
          if (r.nodeId && r.enabled) maxPerNode.set(r.nodeId, (maxPerNode.get(r.nodeId) ?? 0) + 1);
        }
        const highestNode = Math.max(0, ...maxPerNode.values());
        if (globalCount + highestNode >= MAX_EFFECTIVE_RULES_PER_NODE) {
          return c.json({ error: "too_many_rules" }, 409);
        }
      }
    }

    const id = ulid();
    const dag = await checkRoutingDag(db, {
      ruleOverride: { id, nodeId, enabled: body.enabled, action: body.action, outboundId },
    });
    if (dag.hasCycle) {
      return c.json({ error: "routing_cycle", cycle: await enrichCycle(db, dag.cycle) }, 409);
    }

    await db.insert(schema.routingRule).values({
      id,
      nodeId,
      name: body.name,
      enabled: body.enabled,
      priority: body.priority,
      match: {
        ...(body.match.domains?.length ? { domains: body.match.domains } : {}),
        ...(body.match.ips?.length ? { ips: body.match.ips } : {}),
        ...(body.match.ports ? { ports: body.match.ports } : {}),
        ...(body.match.protocols?.length ? { protocols: body.match.protocols } : {}),
        ...(nodeId && body.match.inboundIds?.length ? { inboundIds: body.match.inboundIds } : {}),
      },
      action: body.action,
      outboundId,
    });

    await pushDesiredState(c.env, nodeId ? [nodeId] : await enrolledNodeIds(c.env.DB));
    return c.json({ id }, 201);
  })
  .patch("/routing-rules/:id", vValidator("param", IdParam), vValidator("json", RoutingRulePatchInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.routingRule).where(eq(schema.routingRule.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    const nodeId = existing.nodeId;
    if (body.nodeId !== undefined && body.nodeId !== nodeId) {
      return c.json({ error: "node_id_mismatch" }, 400);
    }
    if (!nodeId && (body.match.inboundIds?.length ?? 0) > 0) {
      return c.json({ error: "global_rule_no_inbound_match" }, 400);
    }
    const outboundId = body.action === "outbound" ? (body.outboundId ?? null) : null;

    if (nodeId && body.match.inboundIds && body.match.inboundIds.length > 0) {
      const nodeInbounds = await db
        .select({ id: schema.inbound.id })
        .from(schema.inbound)
        .where(eq(schema.inbound.nodeId, nodeId));
      const valid = new Set(nodeInbounds.map((i) => i.id));
      if (body.match.inboundIds.some((iid) => !valid.has(iid))) {
        return c.json({ error: "inbound_not_found" }, 400);
      }
    }
    if (outboundId) {
      const out = await db
        .select({ id: schema.outbound.id })
        .from(schema.outbound)
        .where(eq(schema.outbound.id, outboundId))
        .get();
      if (!out) return c.json({ error: "outbound_not_found" }, 404);
    }

    // 从禁用切换为启用时，同样检查单节点生效规则条数上限（architecture §8）
    if (body.enabled && !existing.enabled) {
      const existingRules = await db
        .select({ id: schema.routingRule.id, nodeId: schema.routingRule.nodeId, enabled: schema.routingRule.enabled })
        .from(schema.routingRule)
        .where(
          nodeId
            ? or(eq(schema.routingRule.nodeId, nodeId), isNull(schema.routingRule.nodeId))
            : eq(schema.routingRule.enabled, true),
        );
      if (nodeId) {
        const count = existingRules.filter((r) => r.enabled && r.id !== id).length;
        if (count >= MAX_EFFECTIVE_RULES_PER_NODE) return c.json({ error: "too_many_rules" }, 409);
      } else {
        const globalCount = existingRules.filter((r) => r.nodeId === null && r.enabled && r.id !== id).length;
        const maxPerNode = new Map<string, number>();
        for (const r of existingRules) {
          if (r.nodeId && r.enabled) maxPerNode.set(r.nodeId, (maxPerNode.get(r.nodeId) ?? 0) + 1);
        }
        const highestNode = Math.max(0, ...maxPerNode.values());
        if (globalCount + highestNode >= MAX_EFFECTIVE_RULES_PER_NODE) {
          return c.json({ error: "too_many_rules" }, 409);
        }
      }
    }

    const dag = await checkRoutingDag(db, {
      ruleOverride: { id, nodeId, enabled: body.enabled, action: body.action, outboundId },
    });
    if (dag.hasCycle) {
      return c.json({ error: "routing_cycle", cycle: await enrichCycle(db, dag.cycle) }, 409);
    }

    await db
      .update(schema.routingRule)
      .set({
        name: body.name,
        enabled: body.enabled,
        priority: body.priority,
        match: {
          ...(body.match.domains?.length ? { domains: body.match.domains } : {}),
          ...(body.match.ips?.length ? { ips: body.match.ips } : {}),
          ...(body.match.ports ? { ports: body.match.ports } : {}),
          ...(body.match.protocols?.length ? { protocols: body.match.protocols } : {}),
          ...(nodeId && body.match.inboundIds?.length ? { inboundIds: body.match.inboundIds } : {}),
        },
        action: body.action,
        outboundId,
      })
      .where(eq(schema.routingRule.id, id));

    await pushDesiredState(c.env, nodeId ? [nodeId] : await enrolledNodeIds(c.env.DB));
    return c.json({ ok: true as const });
  })
  .delete("/routing-rules/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const deleted = await getDb(c.env.DB)
      .delete(schema.routingRule)
      .where(eq(schema.routingRule.id, id))
      .returning({ nodeId: schema.routingRule.nodeId })
      .get();
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, deleted.nodeId ? [deleted.nodeId] : await enrolledNodeIds(c.env.DB));
    return c.json({ ok: true as const });
  })
  .put("/routing-rules/reorder", vValidator("json", RoutingRuleReorderInput), async (c) => {
    const { nodeId, ids } = c.req.valid("json");
    const db = getDb(c.env.DB);
    const scopeCond = nodeId ? eq(schema.routingRule.nodeId, nodeId) : isNull(schema.routingRule.nodeId);
    const stmts = ids.map((id, idx) =>
      db
        .update(schema.routingRule)
        .set({ priority: (idx + 1) * 10 })
        .where(and(eq(schema.routingRule.id, id), scopeCond)),
    );
    for (const part of chunks(stmts, 100)) {
      await db.batch(part as [(typeof part)[0], ...typeof part]);
    }
    await pushDesiredState(c.env, nodeId ? [nodeId] : await enrolledNodeIds(c.env.DB));
    return c.json({ ok: true as const });
  })
  // ---- 节点默认出站 ----
  .patch(
    "/nodes/:id/default-outbound",
    vValidator("param", IdParam),
    vValidator("json", NodeDefaultOutboundInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const { defaultOutboundId } = c.req.valid("json");
      const db = getDb(c.env.DB);
      const node = await db.select({ id: schema.node.id }).from(schema.node).where(eq(schema.node.id, id)).get();
      if (!node) return c.json({ error: "not_found" }, 404);
      if (defaultOutboundId) {
        const out = await db
          .select({ id: schema.outbound.id })
          .from(schema.outbound)
          .where(eq(schema.outbound.id, defaultOutboundId))
          .get();
        if (!out) return c.json({ error: "outbound_not_found" }, 404);
      }
      const dag = await checkRoutingDag(db, {
        nodeOverride: { id, defaultOutboundId },
      });
      if (dag.hasCycle) {
        return c.json({ error: "routing_cycle", cycle: await enrichCycle(db, dag.cycle) }, 409);
      }
      await db.update(schema.node).set({ defaultOutboundId }).where(eq(schema.node.id, id));
      await pushDesiredState(c.env, [id]);
      return c.json({ ok: true as const, defaultOutboundId });
    },
  );
