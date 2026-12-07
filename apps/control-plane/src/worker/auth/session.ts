import { and, eq, gt } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ulid } from "@airnode/domain";
import { getDb, schema } from "../db/index.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import type { AppEnv } from "../types.ts";

export const SESSION_COOKIE = "airnode_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function isSecure(c: Context) {
  return new URL(c.req.url).protocol === "https:";
}

/** 生成新会话的插入语句与 Cookie 令牌；调用方负责把语句放进 batch 并调用 setSessionCookie。 */
export async function newSession(c: Context<AppEnv>, adminId: string) {
  const token = randomToken();
  const id = ulid();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const insert = getDb(c.env.DB)
    .insert(schema.session)
    .values({
      id,
      tokenHash: await sha256Hex(token),
      adminId,
      userAgent: c.req.header("user-agent")?.slice(0, 256) ?? null,
      expiresAt,
    });
  return { id, token, expiresAt, insert };
}

export function setSessionCookie(c: Context, token: string, expiresAt: Date) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Strict",
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(c: Context) {
  deleteCookie(c, SESSION_COOKIE, { path: "/", httpOnly: true, secure: isSecure(c), sameSite: "Strict" });
}

/** 每次请求都查询 D1，不做缓存：吊销会话后立即生效。 */
export async function readSession(c: Context<AppEnv>) {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const row = await getDb(c.env.DB)
    .select({ id: schema.session.id, adminId: schema.session.adminId })
    .from(schema.session)
    .where(and(eq(schema.session.tokenHash, await sha256Hex(token)), gt(schema.session.expiresAt, new Date())))
    .get();
  return row ?? null;
}

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await readSession(c);
  if (!session) {
    clearSessionCookie(c);
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("session", session);
  await next();
};
