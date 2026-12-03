import { Hono } from "hono";
import { readSettings } from "../settings.ts";
import type { AppEnv } from "../types.ts";

/** 无需登录的实例信息：SPA 用它决定默认语言 */
export const publicRoutes = new Hono<AppEnv>().get("/settings", async (c) => {
  const { defaultLocale } = await readSettings(c.env.DB);
  return c.json({ defaultLocale });
});
