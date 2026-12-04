import { Hono } from "hono";
import { userByToken, userView } from "../subscription.ts";
import type { AppEnv } from "../types.ts";

/** 用户门户 API：凭订阅令牌访问，只读 */
export const portalRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  const user = await userByToken(c.env.DB, c.req.param("token"));
  if (!user) return c.json({ error: "not_found" }, 404);
  const view = await userView(c.env.DB, user);
  return c.json({
    name: user.name,
    status: view.status,
    usageBytes: view.usageBytes,
    quotaBytes: user.quotaBytes,
    expiresAt: view.expiresAt,
    period: view.period,
    resetCycle: user.resetCycle,
  });
});
