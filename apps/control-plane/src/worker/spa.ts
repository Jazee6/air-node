import type { Context } from "hono";
import { DEFAULT_ADMIN_PATH, isValidAdminPath, underAdminPath } from "../shared/admin-path.ts";
import { readAdminPath } from "./settings.ts";
import type { AppEnv } from "./types.ts";

/** 允许直接由 Static Assets 返回的公开静态文件（避免任意路径穿透，也免查 D1） */
const PUBLIC_STATIC_FILES = new Set([
  "/favicon.svg",
  "/robots.txt",
  "/sw.js",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
]);

/** 未知路径、隐藏的 /admin 都返回同一个 404（ADR-0008） */
export function notFound(c: Context<AppEnv>) {
  return c.text("Not Found", 404);
}

/** 页面不缓存、不被搜索引擎收录、禁止被嵌入 iframe */
const PAGE_HEADERS = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
};

/**
 * 返回 SPA 页面。管理界面的页面额外带上管理路径与 Web Manifest：
 * 管理路径只出现在管理路径之下的页面里，不出现在公开的前端包或公开 API 中。
 */
async function page(c: Context<AppEnv>, adminPath: string | null): Promise<Response> {
  const html = await c.env.ASSETS.fetch(new URL("/", c.req.url));
  const headers = new Headers(html.headers);
  for (const [k, value] of Object.entries(PAGE_HEADERS)) headers.set(k, value);
  const res = new Response(html.body, { status: 200, headers });
  if (adminPath === null) return res;
  const attr = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return new HTMLRewriter()
    .on("head", {
      element(head) {
        head.append(
          `<meta name="airnode-admin-path" content="${attr(adminPath)}"><link rel="manifest" href="${attr(adminPath)}/manifest.webmanifest">`,
          { html: true },
        );
      },
    })
    .transform(res);
}

function manifest(c: Context<AppEnv>, adminPath: string) {
  return c.json(
    {
      name: "AirNode",
      short_name: "AirNode",
      start_url: adminPath,
      scope: "/",
      display: "standalone",
      background_color: "#ffffff",
      theme_color: "#ffffff",
      icons: [
        { src: "/favicon.svg", sizes: "any", type: "image/svg+xml" },
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    },
    200,
    { "content-type": "application/manifest+json", "cache-control": "no-store" },
  );
}

/** 其余 GET 请求：管理界面、用户门户、初始化页与公开静态文件 */
export async function serveSpa(c: Context<AppEnv>): Promise<Response> {
  const rawPath = new URL(c.req.url).pathname;
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return notFound(c);
  }
  // 公开静态文件与不依赖管理路径的页面先匹配，免查 D1
  if (PUBLIC_STATIC_FILES.has(path)) {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    return asset.status === 404 ? notFound(c) : asset;
  }
  if (path === "/setup" || /^\/u\/[^/]+\/?$/.test(path)) return page(c, null);
  // 首段不可能是合法管理路径的请求（如扫描 .php / .env / %69ndex.html）直接 404，既不查 D1 也不穿透 ASSETS
  if (path !== "/") {
    const firstSegment = "/" + path.slice(1).split("/")[0];
    if (!isValidAdminPath(firstSegment)) return notFound(c);
  }
  const adminPath = await readAdminPath(c.env.DB);
  if (path === `${adminPath}/manifest.webmanifest`) return manifest(c, adminPath);
  if (underAdminPath(path, adminPath)) return page(c, adminPath);
  // 只有未自定义管理路径时，根路径才跳转到管理界面
  if (path === "/") return adminPath === DEFAULT_ADMIN_PATH ? c.redirect(DEFAULT_ADMIN_PATH) : notFound(c);
  return notFound(c);
}
