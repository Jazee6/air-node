import * as v from "valibot";

/** 管理路径的默认值；管理员可在设置页改为自定义的秘密路径（ADR-0008） */
export const DEFAULT_ADMIN_PATH = "/admin";

/** 已被其他功能占用的第一级路径 */
const RESERVED = new Set(["api", "agent", "s", "u", "setup", "assets", "cdn-cgi"]);

const PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 单级路径，只含字母、数字、- 与 _，且不与其他功能冲突 */
export function isValidAdminPath(path: string): boolean {
  return PATTERN.test(path) && !RESERVED.has(path.slice(1).toLowerCase());
}

export const AdminPath = v.pipe(v.string(), v.trim(), v.check(isValidAdminPath, "invalid_admin_path"));

/** pathname 是否位于管理路径之下（含管理路径本身） */
export function underAdminPath(pathname: string, adminPath: string): boolean {
  return pathname === adminPath || pathname.startsWith(adminPath + "/");
}

/** 随机生成一个难以猜测的管理路径 */
export function randomAdminPath(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "/" + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}
