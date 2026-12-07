import { generateRegistrationOptions, verifyRegistrationResponse } from "@simplewebauthn/server";
import { isoBase64URL, isoUint8Array } from "@simplewebauthn/server/helpers";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { Hono } from "hono";
import * as v from "valibot";
import { ulid } from "@airnode/domain";
import { getDb, schema } from "../db/index.ts";
import { newSession, setSessionCookie } from "../auth/session.ts";
import { ADMIN_ID, RP_NAME, consumeChallenge, relyingParty, saveChallenge } from "../auth/webauthn.ts";
import { DEFAULT_ADMIN_PATH } from "../../shared/admin-path.ts";
import { safeEqual } from "../lib/crypto.ts";
import { readAdminPath, writeSetting, writeSettingStatement } from "../settings.ts";
import { vValidator } from "../lib/validator.ts";
import type { AppEnv } from "../types.ts";

export async function isInitialized(db: D1Database) {
  const row = await getDb(db).select({ id: schema.admin.id }).from(schema.admin).get();
  return row !== undefined;
}

const SetupToken = v.object({ setupToken: v.pipe(v.string(), v.minLength(1)) });

export const setupRoutes = new Hono<AppEnv>()
  /**
   * 找回管理路径（ADR-0008）：凭初始化令牌查看，或重置为默认的 /admin。只在初始化完成后可用。
   */
  .post(
    "/recover",
    vValidator("json", v.object({ ...SetupToken.entries, reset: v.optional(v.boolean(), false) })),
    async (c) => {
      if (!(await isInitialized(c.env.DB))) return c.json({ error: "not_found" }, 404);
      const { setupToken, reset } = c.req.valid("json");
      const expected = c.env.SETUP_TOKEN;
      if (!expected) return c.json({ error: "setup_token_not_configured" }, 503);
      if (!(await safeEqual(setupToken, expected))) return c.json({ error: "invalid_setup_token" }, 403);
      if (reset) await writeSetting(c.env.DB, "adminPath", DEFAULT_ADMIN_PATH);
      return c.json({ adminPath: reset ? DEFAULT_ADMIN_PATH : await readAdminPath(c.env.DB) });
    },
  )
  // 初始化完成后，其余 /api/setup 都返回 404
  .use(async (c, next) => {
    if (await isInitialized(c.env.DB)) return c.json({ error: "not_found" }, 404);
    await next();
  })
  .post("/options", vValidator("json", SetupToken), async (c) => {
    const { setupToken } = c.req.valid("json");
    const expected = c.env.SETUP_TOKEN;
    if (!expected) return c.json({ error: "setup_token_not_configured" }, 503);
    if (!(await safeEqual(setupToken, expected))) return c.json({ error: "invalid_setup_token" }, 403);

    const { rpID } = relyingParty(c);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName: "admin",
      userDisplayName: "AirNode Admin",
      userID: isoUint8Array.fromUTF8String(ADMIN_ID),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const challengeId = await saveChallenge(c.env.DB, "setup", options.challenge);
    return c.json({ challengeId, options });
  })
  .post(
    "/verify",
    vValidator(
      "json",
      v.object({
        ...SetupToken.entries,
        challengeId: v.string(),
        name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
        response: v.custom<RegistrationResponseJSON>((x) => typeof x === "object" && x !== null),
      }),
    ),
    async (c) => {
      const body = c.req.valid("json");
      const expected = c.env.SETUP_TOKEN;
      if (!expected || !(await safeEqual(body.setupToken, expected))) {
        return c.json({ error: "invalid_setup_token" }, 403);
      }
      const challenge = await consumeChallenge(c.env.DB, "setup", body.challengeId);
      if (!challenge) return c.json({ error: "challenge_expired" }, 400);

      const { rpID, origin } = relyingParty(c);
      const result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
      }).catch(() => null);
      if (!result?.verified) return c.json({ error: "verification_failed" }, 400);

      const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
      const db = getDb(c.env.DB);
      const session = await newSession(c, ADMIN_ID);
      try {
        // admin 主键固定，并发初始化时只有一个能成功
        await db.batch([
          db.insert(schema.admin).values({ id: ADMIN_ID }),
          db.insert(schema.passkey).values({
            id: credential.id,
            adminId: ADMIN_ID,
            name: body.name,
            publicKey: isoBase64URL.fromBuffer(credential.publicKey),
            counter: credential.counter,
            transports: credential.transports ?? null,
            deviceType: credentialDeviceType,
            backedUp: credentialBackedUp,
          }),
          session.insert,
          db.insert(schema.events).values({ id: ulid(), type: "admin.initialized", payload: {} }),
          writeSettingStatement(c.env.DB, "origin", origin),
        ]);
      } catch (err) {
        if (String(err).includes("UNIQUE")) return c.json({ error: "not_found" }, 404);
        throw err;
      }
      setSessionCookie(c, session.token, session.expiresAt);
      return c.json({ ok: true as const });
    },
  );
