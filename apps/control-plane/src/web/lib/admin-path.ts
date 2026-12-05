import { DEFAULT_ADMIN_PATH, underAdminPath } from "../../shared/admin-path.ts";

/**
 * 当前页面的管理路径（ADR-0008）：只有经管理路径打开的页面，Worker 才会在 HTML 中写入它。
 * 用户门户与初始化页没有管理路径，此时内部的 /admin 路由一律视为不存在。
 */
export const adminPath: string | null =
  document.querySelector<HTMLMetaElement>('meta[name="airnode-admin-path"]')?.content || null;

/** 内部路由固定为 /admin/*，浏览器地址使用管理路径 */
export const adminRewrite = {
  input: ({ url }: { url: URL }) => {
    if (adminPath && underAdminPath(url.pathname, adminPath)) {
      url.pathname = DEFAULT_ADMIN_PATH + url.pathname.slice(adminPath.length);
    } else if (underAdminPath(url.pathname, DEFAULT_ADMIN_PATH)) {
      url.pathname = "/__not_found";
    }
    return url;
  },
  output: ({ url }: { url: URL }) => {
    if (adminPath && underAdminPath(url.pathname, DEFAULT_ADMIN_PATH)) {
      url.pathname = adminPath + url.pathname.slice(DEFAULT_ADMIN_PATH.length);
    }
    return url;
  },
};
