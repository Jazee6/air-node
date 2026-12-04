import { Hono } from "hono";
import { adminRoutes } from "./routes/admin.ts";
import { agentRoutes } from "./routes/agent.ts";
import { authRoutes } from "./routes/auth.ts";
import { installRoutes } from "./routes/install.ts";
import { portalRoutes } from "./routes/portal.ts";
import { publicRoutes } from "./routes/public.ts";
import { isInitialized, setupRoutes } from "./routes/setup.ts";
import { subscriptionRoutes } from "./routes/subscription.ts";
import type { AppEnv } from "./types.ts";

const api = new Hono<AppEnv>()
  // 非 GET 请求若带 Origin，必须与本站一致（在 SameSite=Strict 之外再加一层 CSRF 防护）
  .use(async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "forbidden" }, 403);
    }
    await next();
  })
  .route("/setup", setupRoutes)
  .route("/auth", authRoutes)
  .route("/admin", adminRoutes)
  .route("/public", publicRoutes)
  .route("/portal", portalRoutes);

export const app = new Hono<AppEnv>()
  .route("/api", api)
  .route("/agent", agentRoutes)
  .route("/s", subscriptionRoutes)
  .route("/", installRoutes)
  // /setup 先进入 Worker：初始化完成后返回真正的 404，否则交回 SPA
  .get("/setup", async (c) => {
    if (await isInitialized(c.env.DB)) return c.text("Not Found", 404);
    return c.env.ASSETS.fetch(new URL("/index.html", c.req.url));
  })
  .all("/api/*", (c) => c.json({ error: "not_found" }, 404))
  .all("/agent/*", (c) => c.json({ error: "not_found" }, 404));

export type AppType = typeof api;
