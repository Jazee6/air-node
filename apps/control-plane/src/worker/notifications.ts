import { eq, gt, inArray, lt, or } from "drizzle-orm";
import { ulid } from "@airnode/domain";
import {
  NOTIFICATION_EVENT_TYPES,
  type NotificationChannel,
  type NotificationSettings,
  type NotificationStatus,
} from "../shared/notifications.ts";
import type { Locale } from "../shared/settings.ts";
import { getDb, schema } from "./db/index.ts";
import { type DomainEvent, type EventRow, writeEvents } from "./events.ts";
import { generateVapidKeys, sendPush, type VapidKeys } from "./lib/webpush.ts";
import { readAdminPath, readNotificationSettings, readSetting, readSettings, writeSetting } from "./settings.ts";
import { chunks } from "./usage.ts";

/** 投递失败后，Cron 每 5 分钟重试，超过这个时长仍未送达则放弃 */
export const DELIVERY_GIVE_UP_MS = 60 * 60_000;

const NOTIFIABLE = new Set<string>(NOTIFICATION_EVENT_TYPES);

type Waiter = { waitUntil(promise: Promise<unknown>): void };

/**
 * 写入领域事件，并为管理员选中的事件安排通知（ADR-0009）：立即尝试投递，
 * 失败的由 Cron 重试。投递失败不影响事件本身的写入。
 */
export async function publishEvents(env: Env, events: DomainEvent[], ctx?: Waiter) {
  const rows = await writeEvents(env.DB, events);
  const notifiable = rows.filter((r) => NOTIFIABLE.has(r.type));
  if (notifiable.length === 0) return;
  const work = enqueue(env, notifiable)
    .then((ids) => deliver(env, ids))
    .catch((error) => console.error("notification failed", error));
  if (ctx) ctx.waitUntil(work);
  else await work;
}

/** 为事件生成待投递记录，返回记录 ID */
async function enqueue(env: Env, rows: EventRow[]): Promise<string[]> {
  const settings = await readNotificationSettings(env.DB);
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

/** 新入队通知的首次投递宽限期：避免 Cron 与 publishEvents 的异步首次投递重叠导致重复发送 */
const RETRY_GRACE_MS = 30_000;
/** 单次 Cron 最多重试条数，控制外部子请求数在 Workers 免费套餐 50 次上限以内 */
const RETRY_BATCH_LIMIT = 25;

/** Cron：放弃超过 1 小时仍未送达的通知，重试其余的 */
export async function retryNotifications(env: Env, now = Date.now()) {
  const db = getDb(env.DB);
  const d = schema.notificationDelivery;
  await db.delete(d).where(lt(d.createdAt, new Date(now - DELIVERY_GIVE_UP_MS)));
  const pending = await db
    .select({ id: d.id })
    .from(d)
    .where(or(gt(d.attempts, 0), lt(d.createdAt, new Date(now - RETRY_GRACE_MS))))
    .limit(RETRY_BATCH_LIMIT);
  if (pending.length > 0)
    await deliver(
      env,
      pending.map((p) => p.id),
    );
}

// ---------------- 投递 ----------------

export type NotificationMessage = { title: string; body: string; url: string | null };

type SendResult = { ok: true } | { ok: false; error: string; gone?: boolean };

/** 投递指定的待投递记录：送达后删除；失败的记录错误，留给 Cron 重试 */
async function deliver(env: Env, ids: string[]) {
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

  const ctx = await messageContext(
    env.DB,
    rows.map((r) => r.event.payload as { nodeId?: string; userId?: string }),
  );
  const settings = await readNotificationSettings(env.DB);
  const devices = await db.select().from(schema.pushDevice);
  const deviceById = new Map(devices.map((dev) => [dev.id, dev]));
  const vapid = await readSetting<VapidKeys>(env.DB, "vapid");
  const outcome: Record<NotificationChannel, { ok: number; error: string | null }> = {
    email: { ok: 0, error: null },
    push: { ok: 0, error: null },
  };

  for (const { delivery, event } of rows) {
    const message = renderMessage(event.type, event.payload, event.createdAt.getTime(), ctx);
    let result: SendResult;
    let channel: NotificationChannel;
    if (delivery.target === "email") {
      channel = "email";
      result = await sendEmail(env, settings, message);
    } else {
      channel = "push";
      const device = deviceById.get(delivery.target.slice("push:".length));
      result =
        device && vapid
          ? await pushTo(device, vapid, ctx.origin, message)
          : { ok: false, error: "device_removed", gone: true };
      if (!result.ok && result.gone) {
        // 推送服务已注销该订阅，或设备已被移除：不再重试，并同步从内存 Map 移除避免同批重复尝试
        if (device) {
          deviceById.delete(device.id);
          await removePushDevice(env.DB, device.id);
        } else {
          await db.delete(d).where(eq(d.id, delivery.id));
        }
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
  await updateStatus(env.DB, outcome);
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

async function sendEmail(env: Env, settings: NotificationSettings, message: NotificationMessage): Promise<SendResult> {
  const { to, from } = settings.email;
  if (!to || !from) return { ok: false, error: "email_not_configured" };
  const text = message.url ? `${message.body}\n\n${message.url}` : message.body;
  const html =
    `<p>${escapeHtml(message.body).replaceAll("\n", "<br>")}</p>` +
    (message.url ? `<p><a href="${escapeHtml(message.url)}">${escapeHtml(message.url)}</a></p>` : "");
  try {
    await env.EMAIL.send({ to, from: { email: from, name: "AirNode" }, subject: message.title, text, html });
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

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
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

/** 立即向一个渠道发送测试通知（不经过事件选择），并据结果更新渠道状态 */
export async function sendTestNotification(
  env: Env,
  channel: NotificationChannel,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await readNotificationSettings(env.DB);
  const ctx = await messageContext(env.DB, []);
  const message = renderTestMessage(ctx);
  let result: SendResult;
  if (channel === "email") {
    result = await sendEmail(env, settings, message);
  } else {
    const [devices, vapid] = await Promise.all([
      getDb(env.DB).select().from(schema.pushDevice),
      readSetting<VapidKeys>(env.DB, "vapid"),
    ]);
    if (devices.length === 0 || !vapid) {
      result = { ok: false, error: "no_push_devices" };
    } else {
      const results = await Promise.all(devices.map((dev) => pushTo(dev, vapid, ctx.origin, message)));
      await Promise.all(
        devices.map((dev, i) =>
          results[i]!.ok === false && results[i]!.gone ? removePushDevice(env.DB, dev.id) : null,
        ),
      );
      result = results.find((r) => !r.ok && !r.gone) ?? (results.some((r) => r.ok) ? { ok: true } : results[0]!);
    }
  }
  await updateStatus(env.DB, {
    email:
      channel === "email" ? { ok: result.ok ? 1 : 0, error: result.ok ? null : result.error } : { ok: 0, error: null },
    push:
      channel === "push" ? { ok: result.ok ? 1 : 0, error: result.ok ? null : result.error } : { ok: 0, error: null },
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

// ---------------- 通知内容 ----------------

type MessageContext = {
  locale: Locale;
  timezone: string;
  origin: string | null;
  adminPath: string;
  nodeNames: Map<string, string>;
  userNames: Map<string, string>;
};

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

const TITLES: Record<Locale, Record<string, (node: string) => string>> = {
  zh: {
    "node.offline": (n) => `节点 ${n} 已离线`,
    "node.online": (n) => `节点 ${n} 已恢复在线`,
    "node.over_cap": (n) => `节点 ${n} 已超限，停止服务`,
    "node.cap_restored": (n) => `节点 ${n} 已解除超限`,
    "node.traffic_warning": (n) => `节点 ${n} 的节点流量已达上限的 90%`,
    "certificate.failed": (n) => `节点 ${n} 的证书签发失败`,
  },
  en: {
    "node.offline": (n) => `Node ${n} is offline`,
    "node.online": (n) => `Node ${n} is back online`,
    "node.over_cap": (n) => `Node ${n} reached its traffic cap and stopped serving`,
    "node.cap_restored": (n) => `Node ${n} is no longer over its traffic cap`,
    "node.traffic_warning": (n) => `Node ${n} has used 90% of its traffic cap`,
    "certificate.failed": (n) => `Certificate issuance failed for node ${n}`,
  },
};

function formatTime(at: number, ctx: MessageContext): string {
  return new Intl.DateTimeFormat(ctx.locale === "zh" ? "zh-CN" : "en-US", {
    timeZone: ctx.timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(at);
}

function adminUrl(ctx: MessageContext, path: string): string | null {
  return ctx.origin ? `${ctx.origin}${ctx.adminPath}${path}` : null;
}

export function renderMessage(type: string, payload: unknown, at: number, ctx: MessageContext): NotificationMessage {
  const p = (payload ?? {}) as {
    nodeId?: string;
    userId?: string;
    error?: string;
    activeIps?: number;
    limit?: number;
    cooldownSeconds?: number;
  };
  const node = p.nodeId ? (ctx.nodeNames.get(p.nodeId) ?? p.nodeId) : "";
  if (type === "user.ip_limit_exceeded") {
    const user = p.userId ? (ctx.userNames.get(p.userId) ?? p.userId) : "";
    const title =
      ctx.locale === "zh"
        ? `用户 ${user} 在节点 ${node} 触发在线 IP 上限`
        : `User ${user} exceeded online IP limit on node ${node}`;
    const detail =
      ctx.locale === "zh"
        ? `在线 IP ${p.activeIps ?? 0} / 上限 ${p.limit ?? 0}，暂停 ${p.cooldownSeconds ?? 60} 秒`
        : `${p.activeIps ?? 0} online IPs / limit ${p.limit ?? 0}, paused for ${p.cooldownSeconds ?? 60}s`;
    return {
      title,
      body: [formatTime(at, ctx), detail].join("\n"),
      url: adminUrl(ctx, p.userId ? `/users/${p.userId}` : p.nodeId ? `/nodes/${p.nodeId}` : ""),
    };
  }
  const title = TITLES[ctx.locale][type]?.(node) ?? type;
  const lines = [formatTime(at, ctx)];
  if (p.error) lines.push(p.error);
  return { title, body: lines.join("\n"), url: adminUrl(ctx, p.nodeId ? `/nodes/${p.nodeId}` : "") };
}

function renderTestMessage(ctx: MessageContext): NotificationMessage {
  return {
    title: ctx.locale === "zh" ? "AirNode 测试通知" : "AirNode test notification",
    body: formatTime(Date.now(), ctx),
    url: adminUrl(ctx, "/settings/notifications"),
  };
}
