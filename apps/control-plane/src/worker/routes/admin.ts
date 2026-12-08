import { generateRegistrationOptions, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { isoBase64URL, isoUint8Array } from "@simplewebauthn/server/helpers";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { AdminPath } from "../../shared/admin-path.ts";
import { InstanceSettings, IpLimitPolicy } from "../../shared/settings.ts";
import { clearSessionCookie, requireAdmin } from "../auth/session.ts";
import { RP_NAME, consumeChallenge, relyingParty, saveChallenge } from "../auth/webauthn.ts";
import { getDb, schema } from "../db/index.ts";
import { vValidator } from "../lib/validator.ts";
import { readAdminPath, readIpLimitPolicy, readSettings, writeSetting, writeSettings } from "../settings.ts";
import { enrolledNodeIds, pushDesiredState } from "../desired-state.ts";
import { certificateRoutes } from "./certificates.ts";
import { nodeRoutes } from "./nodes.ts";
import { notificationRoutes } from "./notifications.ts";
import { outboundRoutes } from "./outbounds.ts";
import { templateRoutes } from "./templates.ts";
import { usageRoutes } from "./usage.ts";
import { userRoutes } from "./users.ts";
import type { AppEnv } from "../types.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });

export const adminRoutes = new Hono<AppEnv>()
  .use(requireAdmin)
  // ---- 会话 ----
  .get("/sessions", async (c) => {
    const current = c.get("session");
    const rows = await getDb(c.env.DB)
      .select({
        id: schema.session.id,
        userAgent: schema.session.userAgent,
        createdAt: schema.session.createdAt,
        expiresAt: schema.session.expiresAt,
      })
      .from(schema.session)
      .where(and(eq(schema.session.adminId, current.adminId), gt(schema.session.expiresAt, new Date())))
      .orderBy(desc(schema.session.createdAt));
    return c.json(rows.map((r) => ({ ...r, current: r.id === current.id })));
  })
  .delete("/sessions/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const current = c.get("session");
    const deleted = await getDb(c.env.DB)
      .delete(schema.session)
      .where(and(eq(schema.session.id, id), eq(schema.session.adminId, current.adminId)))
      .returning({ id: schema.session.id })
      .get();
    if (!deleted) return c.json({ error: "not_found" }, 404);
    if (id === current.id) clearSessionCookie(c);
    return c.json({ ok: true as const });
  })
  // ---- Passkey ----
  .get("/passkeys", async (c) => {
    const rows = await getDb(c.env.DB)
      .select({
        id: schema.passkey.id,
        name: schema.passkey.name,
        createdAt: schema.passkey.createdAt,
        lastUsedAt: schema.passkey.lastUsedAt,
      })
      .from(schema.passkey)
      .where(eq(schema.passkey.adminId, c.get("session").adminId))
      .orderBy(schema.passkey.createdAt);
    return c.json(rows);
  })
  .post("/passkeys/options", async (c) => {
    const { adminId } = c.get("session");
    const existing = await getDb(c.env.DB)
      .select({ id: schema.passkey.id, transports: schema.passkey.transports })
      .from(schema.passkey)
      .where(eq(schema.passkey.adminId, adminId));
    const { rpID } = relyingParty(c);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName: "admin",
      userDisplayName: "AirNode Admin",
      userID: isoUint8Array.fromUTF8String(adminId),
      attestationType: "none",
      excludeCredentials: existing.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const challengeId = await saveChallenge(c.env.DB, "passkey", options.challenge);
    return c.json({ challengeId, options });
  })
  .post(
    "/passkeys/verify",
    vValidator(
      "json",
      v.object({
        challengeId: v.string(),
        name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
        response: v.custom<RegistrationResponseJSON>((x) => typeof x === "object" && x !== null),
      }),
    ),
    async (c) => {
      const body = c.req.valid("json");
      const challenge = await consumeChallenge(c.env.DB, "passkey", body.challengeId);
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
      try {
        await getDb(c.env.DB)
          .insert(schema.passkey)
          .values({
            id: credential.id,
            adminId: c.get("session").adminId,
            name: body.name,
            publicKey: isoBase64URL.fromBuffer(credential.publicKey),
            counter: credential.counter,
            transports: credential.transports ?? null,
            deviceType: credentialDeviceType,
            backedUp: credentialBackedUp,
          });
      } catch (err) {
        if (String(err).includes("UNIQUE")) return c.json({ error: "duplicate_passkey" }, 409);
        throw err;
      }
      return c.json({ ok: true as const });
    },
  )
  .delete("/passkeys/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const { adminId } = c.get("session");
    const db = getDb(c.env.DB);
    // 原子校验至少保留一把 Passkey，避免并发删除最后两把时双双通过导致锁死
    const deleted = await db
      .delete(schema.passkey)
      .where(
        and(
          eq(schema.passkey.id, id),
          eq(schema.passkey.adminId, adminId),
          sql`(SELECT count(*) FROM ${schema.passkey} WHERE ${schema.passkey.adminId} = ${adminId}) > 1`,
        ),
      )
      .returning({ id: schema.passkey.id })
      .get();
    if (!deleted) {
      const exists = await db
        .select({ id: schema.passkey.id })
        .from(schema.passkey)
        .where(and(eq(schema.passkey.id, id), eq(schema.passkey.adminId, adminId)))
        .get();
      return exists ? c.json({ error: "last_passkey" }, 409) : c.json({ error: "not_found" }, 404);
    }
    return c.json({ ok: true as const });
  })
  // ---- 设置 ----
  .get("/settings", async (c) => c.json(await readSettings(c.env.DB)))
  .put("/settings", vValidator("json", InstanceSettings), async (c) => {
    const settings = c.req.valid("json");
    const before = await readSettings(c.env.DB);
    await writeSettings(c.env.DB, settings);
    // Xray 目标版本在期望状态中：变化时向所有节点下发
    if (before.xrayVersion !== settings.xrayVersion) {
      await pushDesiredState(c.env, await enrolledNodeIds(c.env.DB));
    }
    return c.json(settings);
  })
  // 管理路径（ADR-0008）：只有已登录的管理员能读到
  .get("/settings/admin-path", async (c) => c.json({ adminPath: await readAdminPath(c.env.DB) }))
  .put("/settings/admin-path", vValidator("json", v.object({ adminPath: AdminPath })), async (c) => {
    const { adminPath } = c.req.valid("json");
    await writeSetting(c.env.DB, "adminPath", adminPath);
    return c.json({ adminPath });
  })
  // 在线 IP 上限策略（ADR-0013）：宽限期与冷却期
  .get("/settings/ip-limit", async (c) => c.json(await readIpLimitPolicy(c.env.DB)))
  .put("/settings/ip-limit", vValidator("json", IpLimitPolicy), async (c) => {
    const policy = c.req.valid("json");
    const before = await readIpLimitPolicy(c.env.DB);
    await writeSetting(c.env.DB, "ipLimitPolicy", policy);
    if (before.graceSeconds !== policy.graceSeconds || before.cooldownSeconds !== policy.cooldownSeconds) {
      await pushDesiredState(c.env, await enrolledNodeIds(c.env.DB));
    }
    return c.json(policy);
  })
  .route("/", notificationRoutes)
  .route("/", certificateRoutes)
  .route("/", nodeRoutes)
  .route("/", outboundRoutes)
  .route("/", userRoutes)
  .route("/", templateRoutes)
  .route("/", usageRoutes);
