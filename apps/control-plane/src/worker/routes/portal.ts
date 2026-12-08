import { currentPeriod } from "@airnode/domain";
import { Hono } from "hono";
import { userByToken, userView } from "../subscription.ts";
import { periodSeries } from "../usage-views.ts";
import type { AppEnv } from "../types.ts";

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
  const trend = await periodSeries(c.env.DB, user.id, naturalStart, view.settings.timezone, now);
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
  });
});
