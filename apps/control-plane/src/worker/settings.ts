import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";
import { DEFAULT_ADMIN_PATH } from "../shared/admin-path.ts";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_EVENT_TYPES,
  type NotificationEventType,
  type NotificationSettings,
} from "../shared/notifications.ts";
import {
  DEFAULT_IP_LIMIT_POLICY,
  DEFAULT_SETTINGS,
  type InstanceSettings,
  IpLimitPolicy as IpLimitPolicySchema,
  type IpLimitPolicy,
} from "../shared/settings.ts";
import { getDb, schema } from "./db/index.ts";

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof InstanceSettings)[];

export async function readSettings(d1: D1Database): Promise<InstanceSettings> {
  const rows = await getDb(d1).select().from(schema.setting).where(inArray(schema.setting.key, KEYS));
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { ...DEFAULT_SETTINGS, ...stored } as InstanceSettings;
}

export async function writeSettings(d1: D1Database, settings: InstanceSettings) {
  const db = getDb(d1);
  const [first, ...rest] = KEYS.map((key) =>
    db
      .insert(schema.setting)
      .values({ key, value: settings[key] })
      .onConflictDoUpdate({ target: schema.setting.key, set: { value: settings[key] } }),
  );
  await db.batch([first!, ...rest]);
}

/** 实例设置之外、各自独立读写的设置项 */
export type SettingKey =
  /** 管理路径（ADR-0008） */
  | "adminPath"
  /** 管理员最近一次登录时的来源（scheme://host），用于通知中的链接与 VAPID subject */
  | "origin"
  | "notifications"
  | "notificationStatus"
  | "vapid"
  /** 在线 IP 上限的宽限期与冷却期策略（ADR-0013） */
  | "ipLimitPolicy";

export async function readSetting<T>(d1: D1Database, key: SettingKey): Promise<T | undefined> {
  const row = await getDb(d1).select().from(schema.setting).where(eq(schema.setting.key, key)).get();
  return row?.value as T | undefined;
}

export function writeSettingStatement(d1: D1Database, key: SettingKey, value: unknown) {
  return getDb(d1)
    .insert(schema.setting)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value } });
}

export async function writeSetting(d1: D1Database, key: SettingKey, value: unknown) {
  await writeSettingStatement(d1, key, value);
}

export async function readAdminPath(d1: D1Database): Promise<string> {
  return (await readSetting<string>(d1, "adminPath")) ?? DEFAULT_ADMIN_PATH;
}

const VALID_NOTIFICATION_EVENTS = new Set<string>(NOTIFICATION_EVENT_TYPES);

export async function readNotificationSettings(d1: D1Database): Promise<NotificationSettings> {
  const stored = await readSetting<Partial<NotificationSettings>>(d1, "notifications");
  if (!stored || typeof stored !== "object") return DEFAULT_NOTIFICATION_SETTINGS;
  const rawEmail = stored.email && typeof stored.email === "object" ? stored.email : undefined;
  const rawPush = stored.push && typeof stored.push === "object" ? stored.push : undefined;
  const events = Array.isArray(stored.events)
    ? stored.events.filter((e): e is NotificationEventType => typeof e === "string" && VALID_NOTIFICATION_EVENTS.has(e))
    : DEFAULT_NOTIFICATION_SETTINGS.events;
  return {
    events,
    aggregate: typeof stored.aggregate === "boolean" ? stored.aggregate : DEFAULT_NOTIFICATION_SETTINGS.aggregate,
    email: {
      enabled: typeof rawEmail?.enabled === "boolean" ? rawEmail.enabled : DEFAULT_NOTIFICATION_SETTINGS.email.enabled,
      to: typeof rawEmail?.to === "string" ? rawEmail.to : DEFAULT_NOTIFICATION_SETTINGS.email.to,
      from: typeof rawEmail?.from === "string" ? rawEmail.from : DEFAULT_NOTIFICATION_SETTINGS.email.from,
    },
    push: {
      enabled: typeof rawPush?.enabled === "boolean" ? rawPush.enabled : DEFAULT_NOTIFICATION_SETTINGS.push.enabled,
    },
  };
}

export async function readIpLimitPolicy(d1: D1Database): Promise<IpLimitPolicy> {
  const stored = await readSetting<Partial<IpLimitPolicy>>(d1, "ipLimitPolicy");
  const merged = { ...DEFAULT_IP_LIMIT_POLICY, ...(stored && typeof stored === "object" ? stored : {}) };
  const parsed = v.safeParse(IpLimitPolicySchema, merged);
  return parsed.success ? parsed.output : DEFAULT_IP_LIMIT_POLICY;
}
