import { eq } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { getDb, schema } from "../db/index.ts";
import { vValidator } from "../lib/validator.ts";
import type { AppEnv } from "../types.ts";
import { overview, TREND_RANGES, trend, userLive } from "../usage-views.ts";

const TrendQuery = v.object({
  range: v.optional(v.picklist(TREND_RANGES), "30d"),
  userId: v.optional(v.pipe(v.string(), v.minLength(1))),
  nodeId: v.optional(v.pipe(v.string(), v.minLength(1))),
});

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });

/** 流量相关的管理 API（M3） */
export const usageRoutes = new Hono<AppEnv>()
  .get("/overview", async (c) => c.json(await overview(c.env)))
  .get("/usage/trend", vValidator("query", TrendQuery), async (c) => {
    const { range, userId, nodeId } = c.req.valid("query");
    return c.json(await trend(c.env.DB, { ...(userId ? { userId } : {}), ...(nodeId ? { nodeId } : {}) }, range));
  })
  /** 用户在各可达节点上未落库的实时增量与在线 IP 数（按需拉取，可能需要数秒） */
  .get("/users/:id/live", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const user = await getDb(c.env.DB).select().from(schema.user).where(eq(schema.user.id, id)).get();
    if (!user) return c.json({ error: "not_found" }, 404);
    return c.json(await userLive(c.env, user));
  });
