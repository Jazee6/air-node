import { CONTENT_TYPES, FILE_EXTENSIONS, detectFormat, isBrowserRequest, renderSubscription } from "@airnode/domain";
import { Hono } from "hono";
import { readSettings } from "../settings.ts";
import { readTemplates, subscriptionProxies, userByToken, userProxies, userView } from "../subscription.ts";
import type { AppEnv } from "../types.ts";

/** 客户端自动更新订阅的间隔（小时） */
const UPDATE_INTERVAL_HOURS = 12;

/** GET /s/:token —— 订阅（architecture §7.4） */
export const subscriptionRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  const user = await userByToken(c.env.DB, c.req.param("token"));
  if (!user) return c.text("Not Found", 404);
  const query = c.req.query("format");
  const userAgent = c.req.header("user-agent");
  // 浏览器直接打开订阅地址时跳到用户门户
  if (isBrowserRequest(query, userAgent, c.req.header("accept"))) {
    c.header("cache-control", "no-store");
    return c.redirect(`/u/${user.subscriptionToken}`, 302);
  }
  const format = detectFormat(query, userAgent);
  const now = Date.now();
  const settings = await readSettings(c.env.DB);
  const [view, proxies, templates] = await Promise.all([
    userView(c.env.DB, user, now, settings),
    userProxies(c.env.DB, user, now, settings.timezone),
    readTemplates(c.env.DB),
  ]);
  const body = renderSubscription(
    format,
    subscriptionProxies(view.status, proxies, format, view.settings.defaultLocale),
    templates,
  );
  const origin = new URL(c.req.url).origin;
  const userinfo = [
    "upload=0",
    `download=${view.usageBytes}`,
    `total=${user.quotaBytes ?? 0}`,
    `expire=${view.expiresAt === null ? 0 : Math.floor(view.expiresAt / 1000)}`,
  ].join("; ");
  const filename = `AirNode.${FILE_EXTENSIONS[format]}`;
  return c.body(body, 200, {
    "content-type": CONTENT_TYPES[format],
    "subscription-userinfo": userinfo,
    "profile-update-interval": String(UPDATE_INTERVAL_HOURS),
    "profile-web-page-url": `${origin}/u/${user.subscriptionToken}`,
    "content-disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "cache-control": "no-store",
  });
});
