import { asc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { ulid } from "@airnode/domain";
import {
  NOTIFICATION_EVENT_TYPES,
  type NotificationChannel,
  type NotificationSettings,
  type NotificationStatus,
} from "../shared/notifications.ts";
import { getDb, schema } from "./db/index.ts";
import { type DomainEvent, type EventRow, writeEvents } from "./events.ts";
import { generateVapidKeys, sendPush, type VapidKeys } from "./lib/webpush.ts";
import {
  type EmailMessage,
  type MessageContext,
  type NotificationEventInput,
  type NotificationMessage,
  renderEmailPayload,
  renderMessage,
  renderPushPayload,
  renderTestEmailPayload,
  renderTestPushPayload,
} from "./notification-format.ts";
import { readAdminPath, readNotificationSettings, readSetting, readSettings, writeSetting } from "./settings.ts";
import { chunks } from "./usage.ts";

export { renderMessage, type NotificationMessage };

/** 投递失败后，Cron 每 5 分钟重试，超过这个时长仍未送达则放弃 */
export const DELIVERY_GIVE_UP_MS = 60 * 60_000;

const NOTIFIABLE = new Set<string>(NOTIFICATION_EVENT_TYPES);

/** 新入队即时通知的首次投递宽限期：避免 Cron 与 publishEvents 的异步首次投递重叠导致重复发送 */
const RETRY_GRACE_MS = 30_000;
/** 单次 Cron 最多投递目标/记录数，控制外部子请求数在 Workers 免费套餐 50 次上限以内 */
const RETRY_BATCH_LIMIT = 25;
/** 聚合模式单次 Cron 最多读取的待发记录行数，保护 D1 读量与 Worker 内存 */
export const AGGREGATE_READ_LIMIT = 500;

type Waiter = { waitUntil(promise: Promise<unknown>): void };

/**
 * 写入领域事件，并为管理员选中的事件安排通知（ADR-0009）：
 * - 开启聚合通知（默认）时仅入队 notification_delivery，由每 5 分钟 Cron 按目标动态折叠合并投递；
 * - 关闭聚合时立即尝试逐条投递，失败的由 Cron 重试。
 * 投递失败不影响事件本身的写入。
 */
export async function publishEvents(env: Env, events: DomainEvent[], ctx?: Waiter) {
  const rows = await writeEvents(env.DB, events);
  const notifiable = rows.filter((r) => NOTIFIABLE.has(r.type));
  if (notifiable.length === 0) return;
  const work = (async () => {
    const settings = await readNotificationSettings(env.DB);
    const ids = await enqueue(env, notifiable, settings);
    if (!settings.aggregate && ids.length > 0) {
      await deliverImmediate(env, ids);
    }
  })().catch((error) => console.error("notification failed", error));
  if (ctx) ctx.waitUntil(work);
  else await work;
}

/** 为事件生成待投递记录，返回记录 ID */
async function enqueue(env: Env, rows: EventRow[], settings: NotificationSettings): Promise<string[]> {
  const selected = rows.filter((r) => (settings.events as string[]).includes(r.type));
  if (selected.length === 0) return [];
  const targets = await deliveryTargets(env.DB, settings);
  const deliveries = selected.flatMap((r) => targets.map((target) => ({ id: ulid(), eventId: r.id, target })));
  if (deliveries.length === 0) return [];
  const db = getDb(env.DB);
  // D1 每条语句最多 100 个参数
  await Promise.all(chunks(deliveries, 30).map((part) => db.insert(schema.notificationDelivery).values(part)));
  return deliveries.map((d) => d.id);
}

async function deliveryTargets(d1: D1Database, settings: NotificationSettings): Promise<string[]> {
  const targets: string[] = [];
  if (settings.email.enabled && settings.email.to && settings.email.from) targets.push("email");
  if (settings.push.enabled) {
    const devices = await getDb(d1).select({ id: schema.pushDevice.id }).from(schema.pushDevice);
    targets.push(...devices.map((d) => `push:${d.id}`));
  }
  return targets;
}

/**
 * Cron（每 5 分钟）：先清理超过 1 小时仍未送达的记录，再按当前聚合开关动态投递（ADR-0009）：
 * - 开启聚合时：按 target 分组拉取待发记录，动态折叠为 1 条消息发送；成功整批删除，失败递增 attempts 并在下个窗口与新事件动态再聚合重试；
 * - 关闭聚合时：逐条重试待发与排队记录，动态切换开关无缝衔接且不丢事件。
 */
export async function retryNotifications(env: Env, now = Date.now()) {
  const db = getDb(env.DB);
  const d = schema.notificationDelivery;
  await db.delete(d).where(lt(d.createdAt, new Date(now - DELIVERY_GIVE_UP_MS)));

  const settings = await readNotificationSettings(env.DB);
  if (!settings.aggregate) {
    const pending = await db
      .select({ id: d.id })
      .from(d)
      .where(or(gt(d.attempts, 0), lt(d.createdAt, new Date(now - RETRY_GRACE_MS))))
      .orderBy(asc(d.createdAt), asc(d.id))
      .limit(RETRY_BATCH_LIMIT);
    if (pending.length > 0) {
      await deliverImmediate(
        env,
        pending.map((p) => p.id),
        now,
      );
    }
    return;
  }

  await deliverAggregated(env, settings, now);
}

// ---------------- 投递 ----------------

type SendResult = { ok: true } | { ok: false; error: string; gone?: boolean };

function toEventInput(event: typeof schema.events.$inferSelect): NotificationEventInput {
  return {
    id: event.id,
    type: event.type,
    payload: event.payload,
    createdAt: event.createdAt.getTime(),
  };
}

/** 即时逐条投递指定的待投递记录：送达后删除；失败的记录错误，留给 Cron 重试 */
async function deliverImmediate(env: Env, ids: string[], now = Date.now()) {
  if (ids.length === 0) return;
  const db = getDb(env.DB);
  const d = schema.notificationDelivery;
  const rows = (
    await Promise.all(
      chunks(ids, 90).map((part) =>
        db
          .select({ delivery: d, event: schema.events })
          .from(d)
          .innerJoin(schema.events, eq(d.eventId, schema.events.id))
          .where(inArray(d.id, part)),
      ),
    )
  ).flat();
  if (rows.length === 0) return;

  const [ctx, settings, devices, vapid] = await Promise.all([
    messageContext(
      env.DB,
      rows.map((r) => r.event.payload as { nodeId?: string; userId?: string }),
    ),
    readNotificationSettings(env.DB),
    db.select().from(schema.pushDevice),
    readSetting<VapidKeys>(env.DB, "vapid"),
  ]);
  const deviceById = new Map(devices.map((dev) => [dev.id, dev]));
  const outcome: Record<NotificationChannel, { ok: number; error: string | null }> = {
    email: { ok: 0, error: null },
    push: { ok: 0, error: null },
  };

  for (const { delivery, event } of rows) {
    const input = [toEventInput(event)];
    let result: SendResult;
    let channel: NotificationChannel;
    if (delivery.target === "email") {
      channel = "email";
      if (!settings.email.enabled) {
        await db.delete(d).where(eq(d.id, delivery.id));
        continue;
      }
      result = await sendEmail(env, settings, renderEmailPayload(input, ctx));
    } else {
      channel = "push";
      if (!settings.push.enabled) {
        await db.delete(d).where(eq(d.id, delivery.id));
        continue;
      }
      const device = deviceById.get(delivery.target.slice("push:".length));
      if (!device) {
        await db.delete(d).where(eq(d.id, delivery.id));
        continue;
      }
      result = vapid
        ? await pushTo(device, vapid, ctx.origin, renderPushPayload(input, ctx))
        : { ok: false, error: "vapid_not_configured" };
      if (!result.ok && result.gone) {
        deviceById.delete(device.id);
        await removePushDevice(env.DB, device.id);
        continue;
      }
    }
    if (result.ok) {
      outcome[channel].ok++;
      await db.delete(d).where(eq(d.id, delivery.id));
    } else {
      outcome[channel].error = result.error;
      await db
        .update(d)
        .set({ attempts: delivery.attempts + 1, lastError: result.error })
        .where(eq(d.id, delivery.id));
    }
  }
  await updateStatus(env.DB, outcome, now);
}

/** 聚合投递：按 target 分组拉取待发记录（带单批读量上限），动态折叠为 1 条消息发送 */
async function deliverAggregated(env: Env, settings: NotificationSettings, now = Date.now()) {
  const db = getDb(env.DB);
  const d = schema.notificationDelivery;
  const rows = await db
    .select({ delivery: d, event: schema.events })
    .from(d)
    .innerJoin(schema.events, eq(d.eventId, schema.events.id))
    .orderBy(asc(d.createdAt), asc(d.id))
    .limit(AGGREGATE_READ_LIMIT);
  if (rows.length === 0) return;

  // 按 target 分组，单次 Cron 最多处理 RETRY_BATCH_LIMIT 个目标，溢出留待下一周期
  const byTarget = new Map<string, typeof rows>();
  for (const row of rows) {
    let list = byTarget.get(row.delivery.target);
    if (!list) {
      if (byTarget.size >= RETRY_BATCH_LIMIT) continue;
      list = [];
      byTarget.set(row.delivery.target, list);
    }
    list.push(row);
  }
  const selectedRows = [...byTarget.values()].flat();

  const [ctx, devices, vapid] = await Promise.all([
    messageContext(
      env.DB,
      selectedRows.map((r) => r.event.payload as { nodeId?: string; userId?: string }),
    ),
    db.select().from(schema.pushDevice),
    readSetting<VapidKeys>(env.DB, "vapid"),
  ]);
  const deviceById = new Map(devices.map((dev) => [dev.id, dev]));
  const outcome: Record<NotificationChannel, { ok: number; error: string | null }> = {
    email: { ok: 0, error: null },
    push: { ok: 0, error: null },
  };

  for (const [target, group] of byTarget) {
    const inputs = group.map((r) => toEventInput(r.event));
    const deliveryIds = group.map((r) => r.delivery.id);
    let result: SendResult;
    let channel: NotificationChannel;

    if (target === "email") {
      channel = "email";
      if (!settings.email.enabled) {
        await deleteDeliveries(db, deliveryIds);
        continue;
      }
      result = await sendEmail(env, settings, renderEmailPayload(inputs, ctx));
    } else {
      channel = "push";
      if (!settings.push.enabled) {
        await deleteDeliveries(db, deliveryIds);
        continue;
      }
      const deviceId = target.slice("push:".length);
      const device = deviceById.get(deviceId);
      if (!device) {
        await deleteDeliveries(db, deliveryIds);
        continue;
      }
      result = vapid
        ? await pushTo(device, vapid, ctx.origin, renderPushPayload(inputs, ctx))
        : { ok: false, error: "vapid_not_configured" };
      if (!result.ok && result.gone) {
        deviceById.delete(device.id);
        await removePushDevice(env.DB, device.id);
        continue;
      }
    }

    if (result.ok) {
      outcome[channel].ok++;
      await deleteDeliveries(db, deliveryIds);
    } else {
      outcome[channel].error = result.error;
      await markDeliveriesFailed(db, deliveryIds, result.error);
    }
  }

  await updateStatus(env.DB, outcome, now);
}

async function deleteDeliveries(db: ReturnType<typeof getDb>, ids: readonly string[]) {
  const d = schema.notificationDelivery;
  for (const part of chunks(ids, 90)) {
    await db.delete(d).where(inArray(d.id, part));
  }
}

async function markDeliveriesFailed(db: ReturnType<typeof getDb>, ids: readonly string[], error: string) {
  const d = schema.notificationDelivery;
  for (const part of chunks(ids, 90)) {
    await db
      .update(d)
      .set({ attempts: sql`${d.attempts} + 1`, lastError: error })
      .where(inArray(d.id, part));
  }
}

/** 记录各渠道最近一次投递失败；某渠道全部送达时清除 */
async function updateStatus(
  d1: D1Database,
  outcome: Record<NotificationChannel, { ok: number; error: string | null }>,
  now = Date.now(),
) {
  const before = await readNotificationStatus(d1);
  const next = { ...before };
  for (const channel of ["email", "push"] as const) {
    const o = outcome[channel];
    if (o.error) next[channel] = { error: o.error, at: now };
    else if (o.ok > 0) next[channel] = null;
  }
  if (JSON.stringify(next) !== JSON.stringify(before)) await writeSetting(d1, "notificationStatus", next);
}

export async function readNotificationStatus(d1: D1Database): Promise<NotificationStatus> {
  return (await readSetting<NotificationStatus>(d1, "notificationStatus")) ?? { email: null, push: null };
}

export async function removePushDevice(d1: D1Database, id: string) {
  const db = getDb(d1);
  await db.batch([
    db.delete(schema.pushDevice).where(eq(schema.pushDevice.id, id)),
    db.delete(schema.notificationDelivery).where(eq(schema.notificationDelivery.target, `push:${id}`)),
  ]);
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const { code, message } = error as { code?: unknown; message?: unknown };
    const text = [code, message].filter((x) => typeof x === "string" && x !== "").join(": ");
    if (text) return text.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

async function sendEmail(env: Env, settings: NotificationSettings, email: EmailMessage): Promise<SendResult> {
  const { to, from } = settings.email;
  if (!to || !from) return { ok: false, error: "email_not_configured" };
  try {
    await env.EMAIL.send({
      to,
      from: { email: from, name: "AirNode" },
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

type PushDeviceRow = typeof schema.pushDevice.$inferSelect;

async function pushTo(
  device: PushDeviceRow,
  vapid: VapidKeys,
  origin: string | null,
  message: NotificationMessage,
): Promise<SendResult> {
  try {
    const result = await sendPush(device, JSON.stringify(message), vapid, origin ?? "https://airnode.invalid");
    return result.ok ? { ok: true } : { ok: false, error: `${result.status} ${result.error}`, gone: result.gone };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** 浏览器推送的 VAPID 密钥：首次需要时生成，并发生成时以先写入的为准 */
export async function ensureVapidKeys(d1: D1Database): Promise<VapidKeys> {
  const existing = await readSetting<VapidKeys>(d1, "vapid");
  if (existing) return existing;
  const keys = await generateVapidKeys();
  await getDb(d1).insert(schema.setting).values({ key: "vapid", value: keys }).onConflictDoNothing();
  return (await readSetting<VapidKeys>(d1, "vapid"))!;
}

// ---------------- 测试通知 ----------------

/** 立即向一个渠道发送测试通知（始终绕过聚合与事件选择），并据结果更新渠道状态 */
export async function sendTestNotification(
  env: Env,
  channel: NotificationChannel,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await readNotificationSettings(env.DB);
  const ctx = await messageContext(env.DB, []);
  const now = Date.now();
  let result: SendResult;
  if (channel === "email") {
    result = await sendEmail(env, settings, renderTestEmailPayload(ctx, now));
  } else {
    const [devices, vapid] = await Promise.all([
      getDb(env.DB).select().from(schema.pushDevice),
      readSetting<VapidKeys>(env.DB, "vapid"),
    ]);
    if (devices.length === 0 || !vapid) {
      result = { ok: false, error: "no_push_devices" };
    } else {
      const message = renderTestPushPayload(ctx, now);
      const results = await Promise.all(devices.map((dev) => pushTo(dev, vapid, ctx.origin, message)));
      await Promise.all(
        devices.map((dev, i) =>
          results[i]!.ok === false && results[i]!.gone ? removePushDevice(env.DB, dev.id) : null,
        ),
      );
      result = results.find((r) => !r.ok && !r.gone) ?? (results.some((r) => r.ok) ? { ok: true } : results[0]!);
    }
  }
  await updateStatus(
    env.DB,
    {
      email:
        channel === "email"
          ? { ok: result.ok ? 1 : 0, error: result.ok ? null : result.error }
          : { ok: 0, error: null },
      push:
        channel === "push" ? { ok: result.ok ? 1 : 0, error: result.ok ? null : result.error } : { ok: 0, error: null },
    },
    now,
  );
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

// ---------------- 通知上下文 ----------------

async function messageContext(
  d1: D1Database,
  payloads: { nodeId?: string; userId?: string }[],
): Promise<MessageContext> {
  const nodeIds = [...new Set(payloads.map((p) => p.nodeId).filter((id): id is string => typeof id === "string"))];
  const userIds = [...new Set(payloads.map((p) => p.userId).filter((id): id is string => typeof id === "string"))];
  const [settings, origin, adminPath, nodes, users] = await Promise.all([
    readSettings(d1),
    readSetting<string>(d1, "origin"),
    readAdminPath(d1),
    nodeIds.length === 0
      ? []
      : Promise.all(
          chunks(nodeIds, 90).map((part) =>
            getDb(d1)
              .select({ id: schema.node.id, name: schema.node.name })
              .from(schema.node)
              .where(inArray(schema.node.id, part)),
          ),
        ).then((r) => r.flat()),
    userIds.length === 0
      ? []
      : Promise.all(
          chunks(userIds, 90).map((part) =>
            getDb(d1)
              .select({ id: schema.user.id, name: schema.user.name })
              .from(schema.user)
              .where(inArray(schema.user.id, part)),
          ),
        ).then((r) => r.flat()),
  ]);
  return {
    locale: settings.defaultLocale,
    timezone: settings.timezone,
    origin: origin ?? null,
    adminPath,
    nodeNames: new Map(nodes.map((n) => [n.id, n.name])),
    userNames: new Map(users.map((u) => [u.id, u.name])),
  };
}
