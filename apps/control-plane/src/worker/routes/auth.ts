import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { and, eq, lt } from "drizzle-orm";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import * as v from "valibot";
import { getDb, schema } from "../db/index.ts";
import { SESSION_COOKIE, clearSessionCookie, newSession, readSession, setSessionCookie } from "../auth/session.ts";
import {
  clearLoginChallengeCookie,
  issueLoginChallenge,
  relyingParty,
  verifyLoginChallenge,
} from "../auth/webauthn.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import { writeSettingStatement } from "../settings.ts";
import type { AppEnv } from "../types.ts";
import { isInitialized } from "./setup.ts";

export const authRoutes = new Hono<AppEnv>()
  /** SPA 启动时调用：实例是否已初始化、当前是否已登录 */
  .get("/state", async (c) => {
    const [initialized, session] = await Promise.all([isInitialized(c.env.DB), readSession(c)]);
    return c.json({ initialized, authenticated: session !== null });
  })
  .post("/login/options", async (c) => {
    const { rpID } = relyingParty(c);
    // 不限定 allowCredentials：使用可发现凭据，浏览器自行列出 Passkey；挑战走签名 Cookie，0 次 D1 写入（ADR-0011）
    const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred" });
    const challengeId = await issueLoginChallenge(c, options.challenge);
    return c.json({ challengeId, options });
  })
  .post(
    "/login/verify",
    vValidator(
      "json",
      v.object({
        challengeId: v.string(),
        response: v.custom<AuthenticationResponseJSON>(
          (x) => typeof x === "object" && x !== null && typeof (x as { id?: unknown }).id === "string",
        ),
      }),
    ),
    async (c) => {
      const body = c.req.valid("json");
      const verified = await verifyLoginChallenge(c, body.challengeId);
      if (!verified) {
        clearLoginChallengeCookie(c);
        return c.json({ error: "challenge_expired" }, 400);
      }

      const db = getDb(c.env.DB);
      const [used, pk] = await Promise.all([
        db
          .select({ id: schema.authChallenge.id })
          .from(schema.authChallenge)
          .where(eq(schema.authChallenge.id, verified.id))
          .get(),
        db.select().from(schema.passkey).where(eq(schema.passkey.id, body.response.id)).get(),
      ]);
      if (used) {
        clearLoginChallengeCookie(c);
        return c.json({ error: "challenge_expired" }, 400);
      }
      if (!pk) return c.json({ error: "verification_failed" }, 401);

      const { rpID, origin } = relyingParty(c);
      const result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: verified.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
        credential: {
          id: pk.id,
          publicKey: isoBase64URL.toBuffer(pk.publicKey),
          counter: pk.counter,
          ...(pk.transports ? { transports: pk.transports as never } : {}),
        },
      }).catch(() => null);
      if (!result?.verified) return c.json({ error: "verification_failed" }, 401);

      const session = await newSession(c, pk.adminId);
      try {
        // 验签通过后才写入防重放标记；同一签名挑战并发或重复提交会命中主键冲突
        await db.batch([
          db
            .delete(schema.authChallenge)
            .where(and(eq(schema.authChallenge.purpose, "login"), lt(schema.authChallenge.expiresAt, new Date()))),
          db.insert(schema.authChallenge).values({
            id: verified.id,
            purpose: "login",
            challenge: "used",
            expiresAt: verified.expiresAt,
          }),
          db
            .update(schema.passkey)
            .set({ counter: result.authenticationInfo.newCounter, lastUsedAt: new Date() })
            .where(eq(schema.passkey.id, pk.id)),
          session.insert,
          // 通知中的链接指向管理员实际使用的地址
          writeSettingStatement(c.env.DB, "origin", origin),
        ]);
      } catch (err) {
        if (String(err).includes("UNIQUE")) {
          clearLoginChallengeCookie(c);
          return c.json({ error: "challenge_expired" }, 400);
        }
        throw err;
      }
      clearLoginChallengeCookie(c);
      setSessionCookie(c, session.token, session.expiresAt);
      return c.json({ ok: true as const });
    },
  )
  .post("/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) {
      await getDb(c.env.DB)
        .delete(schema.session)
        .where(eq(schema.session.tokenHash, await sha256Hex(token)));
    }
    clearSessionCookie(c);
    return c.json({ ok: true as const });
  });
