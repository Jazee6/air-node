import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import * as v from "valibot";
import { getDb, schema } from "../db/index.ts";
import { SESSION_COOKIE, clearSessionCookie, newSession, readSession, setSessionCookie } from "../auth/session.ts";
import { consumeChallenge, relyingParty, saveChallenge } from "../auth/webauthn.ts";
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
    // 不限定 allowCredentials：使用可发现凭据，浏览器自行列出 Passkey
    const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred" });
    const challengeId = await saveChallenge(c.env.DB, "login", options.challenge);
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
      const challenge = await consumeChallenge(c.env.DB, "login", body.challengeId);
      if (!challenge) return c.json({ error: "challenge_expired" }, 400);

      const db = getDb(c.env.DB);
      const pk = await db.select().from(schema.passkey).where(eq(schema.passkey.id, body.response.id)).get();
      if (!pk) return c.json({ error: "verification_failed" }, 401);

      const { rpID, origin } = relyingParty(c);
      const result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: challenge,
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
      await db.batch([
        db
          .update(schema.passkey)
          .set({ counter: result.authenticationInfo.newCounter, lastUsedAt: new Date() })
          .where(eq(schema.passkey.id, pk.id)),
        session.insert,
        // 通知中的链接指向管理员实际使用的地址
        writeSettingStatement(c.env.DB, "origin", origin),
      ]);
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
