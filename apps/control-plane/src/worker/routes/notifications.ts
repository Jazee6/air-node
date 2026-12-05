import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { ulid } from "@airnode/domain";
import { NOTIFICATION_CHANNELS, NotificationSettings } from "../../shared/notifications.ts";
import { getDb, schema } from "../db/index.ts";
import { vValidator } from "../lib/validator.ts";
import { ensureVapidKeys, readNotificationStatus, removePushDevice, sendTestNotification } from "../notifications.ts";
import { readNotificationSettings, readSetting, writeSetting } from "../settings.ts";
import type { VapidKeys } from "../lib/webpush.ts";
import type { AppEnv } from "../types.ts";

async function notificationView(d1: D1Database) {
  const [settings, status, vapid, devices] = await Promise.all([
    readNotificationSettings(d1),
    readNotificationStatus(d1),
    readSetting<VapidKeys>(d1, "vapid"),
    getDb(d1)
      .select({
        id: schema.pushDevice.id,
        endpoint: schema.pushDevice.endpoint,
        userAgent: schema.pushDevice.userAgent,
        createdAt: schema.pushDevice.createdAt,
      })
      .from(schema.pushDevice)
      .orderBy(desc(schema.pushDevice.createdAt)),
  ]);
  return { settings, status, vapidPublicKey: vapid?.publicKey ?? null, devices };
}

const PushSubscriptionBody = v.object({
  endpoint: v.pipe(v.string(), v.url(), v.startsWith("https://"), v.maxLength(2048)),
  keys: v.object({
    p256dh: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/), v.maxLength(128)),
    auth: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/), v.maxLength(64)),
  }),
});

/** 通知设置、推送设备与测试通知（ADR-0009） */
export const notificationRoutes = new Hono<AppEnv>()
  .get("/settings/notifications", async (c) => c.json(await notificationView(c.env.DB)))
  .put("/settings/notifications", vValidator("json", NotificationSettings), async (c) => {
    await writeSetting(c.env.DB, "notifications", c.req.valid("json"));
    return c.json(await notificationView(c.env.DB));
  })
  /** 在当前浏览器启用推送前取得 VAPID 公钥（首次调用时生成） */
  .post("/notifications/vapid", async (c) => c.json({ publicKey: (await ensureVapidKeys(c.env.DB)).publicKey }))
  .post("/notifications/push-devices", vValidator("json", PushSubscriptionBody), async (c) => {
    const { endpoint, keys } = c.req.valid("json");
    const userAgent = c.req.header("user-agent")?.slice(0, 256) ?? null;
    const row = await getDb(c.env.DB)
      .insert(schema.pushDevice)
      .values({ id: ulid(), endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent })
      .onConflictDoUpdate({
        target: schema.pushDevice.endpoint,
        set: { p256dh: keys.p256dh, auth: keys.auth, userAgent },
      })
      .returning({ id: schema.pushDevice.id })
      .get();
    return c.json({ id: row!.id });
  })
  .delete("/notifications/push-devices/:id", vValidator("param", v.object({ id: v.string() })), async (c) => {
    const { id } = c.req.valid("param");
    const found = await getDb(c.env.DB)
      .select({ id: schema.pushDevice.id })
      .from(schema.pushDevice)
      .where(eq(schema.pushDevice.id, id))
      .get();
    if (!found) return c.json({ error: "not_found" }, 404);
    await removePushDevice(c.env.DB, id);
    return c.json({ ok: true as const });
  })
  .post(
    "/notifications/test",
    vValidator("json", v.object({ channel: v.picklist(NOTIFICATION_CHANNELS) })),
    async (c) => {
      const result = await sendTestNotification(c.env, c.req.valid("json").channel);
      if (!result.ok) return c.json({ error: "send_failed", detail: result.error }, 502);
      return c.json({ ok: true as const });
    },
  );
