import { Hono } from "hono";
import { adminRoutes } from "./routes/admin.ts";
import { agentRoutes } from "./routes/agent.ts";
import { authRoutes } from "./routes/auth.ts";
import { installRoutes } from "./routes/install.ts";
import { portalRoutes } from "./routes/portal.ts";
import { publicRoutes } from "./routes/public.ts";
import { setupRoutes } from "./routes/setup.ts";
import { subscriptionRoutes } from "./routes/subscription.ts";
import { notFound, serveSpa } from "./spa.ts";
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
  .onError((err, c) => {
    console.error("unhandled error", err);
    const path = new URL(c.req.url).pathname;
    if (path.startsWith("/api/") || path.startsWith("/agent/")) {
      return c.json({ error: "internal_error" }, 500);
    }
    return c.text("Internal Server Error", 500);
  })
  .route("/api", api)
  .route("/agent", agentRoutes)
  .route("/s", subscriptionRoutes)
  .route("/", installRoutes)
  .all("/api/*", (c) => c.json({ error: "not_found" }, 404))
  .all("/agent/*", (c) => c.json({ error: "not_found" }, 404))
  // 页面与静态文件（ADR-0008）
  .get("*", serveSpa)
  .all("*", notFound);

export type AppType = typeof api;
