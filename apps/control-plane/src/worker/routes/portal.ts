import { currentPeriod } from "@airnode/domain";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getDb, schema } from "../db/index.ts";
import { overCapNodeIds } from "../node-traffic.ts";
import { userByToken, userView } from "../subscription.ts";
import { chunks } from "../usage.ts";
import { periodSeries } from "../usage-views.ts";
import type { AppEnv } from "../types.ts";

export type PortalNodeStatus = "online" | "offline" | "over_cap";

/** 用户门户 API：凭订阅令牌访问，只读 */
export const portalRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex, nofollow");
  const user = await userByToken(c.env.DB, c.req.param("token"));
  if (!user) return c.json({ error: "not_found" }, 404);
  const now = Date.now();
  const view = await userView(c.env.DB, user, now);
  // 只读 D1：门户是公开的，不得触发 request_live_usage（会消耗 DO 请求）
  // 历史趋势从自然周期起点展示，手工重置已用流量后不丢失日流量趋势图
  const naturalStart = currentPeriod(user.resetCycle, user.periodAnchor.getTime(), now, view.settings.timezone).start;
  const db = getDb(c.env.DB);
  const [trend, grantedNodes] = await Promise.all([
    periodSeries(c.env.DB, user.id, naturalStart, view.settings.timezone, now),
    db
      .selectDistinct({
        id: schema.node.id,
        name: schema.node.name,
        trafficMultiplier: schema.node.trafficMultiplier,
        lastSeenAt: schema.node.lastSeenAt,
        createdAt: schema.node.createdAt,
      })
      .from(schema.userNodeGroup)
      .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
      .innerJoin(schema.node, eq(schema.node.id, schema.nodeGroupMember.nodeId))
      .where(and(eq(schema.userNodeGroup.userId, user.id), isNotNull(schema.node.agentPublicKey)))
      .orderBy(asc(schema.node.createdAt)),
  ]);

  let nodes: Array<{ name: string; status: PortalNodeStatus; trafficMultiplier: number }> = [];
  if (grantedNodes.length > 0) {
    const nodeIds = grantedNodes.map((n) => n.id);
    const [overCap, connEvents] = await Promise.all([
      overCapNodeIds(c.env.DB, view.settings.timezone, now, nodeIds),
      // 仅查询用户已授权节点的上下线事件，利用 events_node_idx，避免被其他节点高频事件挤出窗口
      Promise.all(
        chunks(nodeIds, 90).map((part) =>
          db
            .select({ type: schema.events.type, payload: schema.events.payload, createdAt: schema.events.createdAt })
            .from(schema.events)
            .where(
              and(
                inArray(schema.events.type, ["node.offline", "node.online"]),
                sql`json_extract(${schema.events.payload}, '$.nodeId') IN (${sql.join(
                  part.map((id) => sql`${id}`),
                  sql`, `,
                )})`,
              ),
            )
            .orderBy(desc(schema.events.createdAt))
            .limit(Math.max(200, part.length * 4)),
        ),
      ).then((parts) => parts.flat().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())),
    ]);
    const latestConnByNode = new Map<string, { type: string; at: number }>();
    for (const ev of connEvents) {
      const payload = ev.payload as { nodeId?: string } | null;
      const nid = payload?.nodeId;
      if (nid && !latestConnByNode.has(nid)) {
        latestConnByNode.set(nid, { type: ev.type, at: ev.createdAt.getTime() });
      }
    }
    nodes = grantedNodes.map((n) => {
      let status: PortalNodeStatus = "offline";
      if (overCap.has(n.id)) {
        status = "over_cap";
      } else {
        const latest = latestConnByNode.get(n.id);
        const lastSeen = n.lastSeenAt?.getTime() ?? null;
        if (latest?.type === "node.offline" && (lastSeen === null || latest.at >= lastSeen)) {
          status = "offline";
        } else if (lastSeen !== null || latest?.type === "node.online") {
          status = "online";
        }
      }
      return { name: n.name, status, trafficMultiplier: n.trafficMultiplier };
    });
  }

  return c.json({
    name: user.name,
    status: view.status,
    usageBytes: view.usageBytes,
    quotaBytes: user.quotaBytes,
    expiresAt: view.expiresAt,
    period: view.period,
    resetCycle: user.resetCycle,
    timezone: view.settings.timezone,
    trend: trend.map((p) => ({ at: p.at, bytes: p.billedBytes })),
    nodes,
  });
});
