import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ulid } from "@airnode/domain";
import { getDb, schema } from "../db/index.ts";
import { fromBase64Url, randomToken, toBase64Url } from "../lib/crypto.ts";
import type { AppEnv } from "../types.ts";

export const RP_NAME = "AirNode";
export const ADMIN_ID = "admin";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const LOGIN_CHALLENGE_COOKIE = "airnode_login_challenge";
const LOGIN_CHALLENGE_DOMAIN = "airnode-login-challenge-v1";
const encoder = new TextEncoder();

type Purpose = (typeof schema.authChallenge.$inferSelect)["purpose"];

function isSecure(c: Context) {
  return new URL(c.req.url).protocol === "https:";
}

/** rpID 与 origin 取自请求本身，workers.dev、自定义域名与 localhost 都可用。 */
export function relyingParty(c: Context) {
  const url = new URL(c.req.url);
  return { rpID: url.hostname, origin: url.origin };
}

export async function saveChallenge(db: D1Database, purpose: Purpose, challenge: string) {
  const d = getDb(db);
  const id = ulid();
  await d.batch([
    d.delete(schema.authChallenge).where(lt(schema.authChallenge.expiresAt, new Date())),
    d.insert(schema.authChallenge).values({
      id,
      purpose,
      challenge,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    }),
  ]);
  return id;
}

/** 一次性消费挑战：DELETE … RETURNING，重复使用或过期都返回 null。 */
export async function consumeChallenge(db: D1Database, purpose: Purpose, id: string) {
  const row = await getDb(db)
    .delete(schema.authChallenge)
    .where(and(eq(schema.authChallenge.id, id), eq(schema.authChallenge.purpose, purpose)))
    .returning()
    .get();
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  return row.challenge;
}

/**
 * 派生登录挑战的 HMAC 密钥：优先直接用 Worker secret SETUP_TOKEN（0 次 D1 读/写）；
 * 若部署方在初始化后移除了 SETUP_TOKEN，则懒创建一条持久化随机密钥兜底。
 */
async function loginChallengeKey(env: Env): Promise<CryptoKey> {
  let secret = env.SETUP_TOKEN;
  if (!secret) {
    const db = getDb(env.DB);
    const readSecret = async () => {
      const row = await db.select().from(schema.setting).where(eq(schema.setting.key, "loginChallengeSecret")).get();
      return typeof row?.value === "string" ? row.value : null;
    };
    const existing = await readSecret();
    if (existing) {
      secret = existing;
    } else {
      const generated = randomToken(32);
      await db.insert(schema.setting).values({ key: "loginChallengeSecret", value: generated }).onConflictDoNothing();
      secret = (await readSecret()) ?? generated;
    }
  }
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function loginSigningInput(id: string, exp: number, challenge: string) {
  return encoder.encode(`${LOGIN_CHALLENGE_DOMAIN}|${id}|${exp}|${challenge}`);
}

/**
 * 签发无状态登录挑战（ADR-0011）：把挑战与截止时间经 HMAC-SHA256 签名后放入 HttpOnly Cookie，
 * 避免未认证请求写入 D1；仅在 Passkey 验签成功后才写入防重放标记。
 */
export async function issueLoginChallenge(c: Context<AppEnv>, challenge: string): Promise<string> {
  const id = ulid();
  const exp = Date.now() + CHALLENGE_TTL_MS;
  const key = await loginChallengeKey(c.env);
  const sig = toBase64Url(await crypto.subtle.sign("HMAC", key, loginSigningInput(id, exp, challenge)));
  setCookie(c, LOGIN_CHALLENGE_COOKIE, `${id}.${exp}.${challenge}.${sig}`, {
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Strict",
    path: "/api/auth",
    maxAge: Math.floor(CHALLENGE_TTL_MS / 1000),
  });
  return id;
}

export function clearLoginChallengeCookie(c: Context) {
  deleteCookie(c, LOGIN_CHALLENGE_COOKIE, {
    path: "/api/auth",
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Strict",
  });
}

/** 校验无状态登录挑战 Cookie（签名、过期时间与 challengeId 绑定）；不访问 D1。 */
export async function verifyLoginChallenge(
  c: Context<AppEnv>,
  challengeId: string,
): Promise<{ id: string; challenge: string; expiresAt: Date } | null> {
  const raw = getCookie(c, LOGIN_CHALLENGE_COOKIE);
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [id, expStr, challenge, sigStr] = parts as [string, string, string, string];
  if (!id || id !== challengeId || !challenge) return null;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return null;
  const sig = fromBase64Url(sigStr);
  if (!sig || sig.length !== 32) return null;
  const key = await loginChallengeKey(c.env);
  const ok = await crypto.subtle.verify("HMAC", key, sig, loginSigningInput(id, exp, challenge));
  if (!ok) return null;
  return { id, challenge, expiresAt: new Date(exp) };
}
