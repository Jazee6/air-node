import {
  type SubscriptionFormat,
  type SubscriptionProxy,
  TEMPLATE_FORMATS,
  type TemplateFormat,
  type UserStatus,
  currentPeriod,
  filterForFormat,
  placeholderProxy,
  userStatus,
} from "@airnode/domain";
import { asc, eq } from "drizzle-orm";
import type { Locale } from "../shared/settings.ts";
import { getDb, schema } from "./db/index.ts";
import { readSettings } from "./settings.ts";
import { usageOf } from "./usage.ts";

type UserRow = typeof schema.user.$inferSelect;

/** 订阅令牌 → 用户；未知令牌（含已重置的旧令牌）返回 null */
export async function userByToken(d1: D1Database, token: string): Promise<UserRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await getDb(d1).select().from(schema.user).where(eq(schema.user.subscriptionToken, token)).get();
  return row ?? null;
}

/** 用户的当前状态与周期信息（门户与订阅共用） */
export async function userView(d1: D1Database, user: UserRow, now = Date.now()) {
  const settings = await readSettings(d1);
  const usage = await usageOf(d1, [user], settings.timezone, now);
  const usageBytes = usage.get(user.id) ?? 0;
  const expiresAt = user.expiresAt?.getTime() ?? null;
  const status = userStatus({ disabled: user.disabled, expiresAt, quotaBytes: user.quotaBytes, usageBytes }, now);
  const period = currentPeriod(user.resetCycle, user.periodAnchor.getTime(), now, settings.timezone);
  return { status, usageBytes, expiresAt, period, settings };
}

/** 用户经节点组可用的全部入站，按节点与入站顺序排列；节点尚无公网 IP 时跳过 */
export async function userProxies(d1: D1Database, user: UserRow): Promise<SubscriptionProxy[]> {
  const rows = await getDb(d1)
    .selectDistinct({
      inbound: schema.inbound,
      node: { name: schema.node.name, publicIp: schema.node.publicIp, createdAt: schema.node.createdAt },
    })
    .from(schema.userNodeGroup)
    .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
    .innerJoin(schema.node, eq(schema.node.id, schema.nodeGroupMember.nodeId))
    .innerJoin(schema.inbound, eq(schema.inbound.nodeId, schema.node.id))
    .where(eq(schema.userNodeGroup.userId, user.id))
    .orderBy(asc(schema.node.createdAt), asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt));
  return rows
    .filter((r) => r.node.publicIp)
    .map(({ inbound, node }) => ({
      name: `${node.name} ${inbound.name}`,
      host: node.publicIp!,
      port: inbound.port,
      protocol: "vless" as const,
      credential: user.proxyCredential,
      flow: inbound.flow,
      security: {
        type: "reality" as const,
        serverName: inbound.security.serverNames[0] ?? "",
        publicKey: inbound.security.publicKey,
        shortId: inbound.security.shortIds[0] ?? "",
      },
      requires: ["vless-reality" as const],
    }));
}

const REASONS: Record<Locale, Record<Exclude<UserStatus, "active"> | "no_nodes", string>> = {
  zh: { disabled: "⚠️ 账号已禁用", expired: "⚠️ 已到期", over_quota: "⚠️ 流量已用尽", no_nodes: "⚠️ 暂无可用节点" },
  en: {
    disabled: "⚠️ Account disabled",
    expired: "⚠️ Expired",
    over_quota: "⚠️ Quota exceeded",
    no_nodes: "⚠️ No nodes available",
  },
};

/** 订阅中实际输出的代理：不可用用户或没有可用入站时为一个写明原因的占位节点 */
export function subscriptionProxies(
  status: UserStatus,
  proxies: SubscriptionProxy[],
  format: SubscriptionFormat,
  locale: Locale,
): SubscriptionProxy[] {
  if (status !== "active") return [placeholderProxy(REASONS[locale][status])];
  const list = filterForFormat(proxies, format);
  return list.length > 0 ? list : [placeholderProxy(REASONS[locale].no_nodes)];
}

export async function readTemplates(d1: D1Database): Promise<Partial<Record<TemplateFormat, string>>> {
  const rows = await getDb(d1).select().from(schema.subscriptionTemplate);
  return Object.fromEntries(
    rows.filter((r) => (TEMPLATE_FORMATS as readonly string[]).includes(r.format)).map((r) => [r.format, r.body]),
  );
}
