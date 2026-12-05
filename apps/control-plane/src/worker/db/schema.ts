import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { ResetCycle } from "@airnode/domain";
import type { RealitySecurity } from "@airnode/protocol";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

/** 实例只有一个管理员；主键固定为 ADMIN_ID，由主键约束保证唯一。 */
export const admin = sqliteTable("admin", {
  id: text("id").primaryKey(),
  createdAt: createdAt(),
});

export const passkey = sqliteTable(
  "passkey",
  {
    /** WebAuthn credential ID（base64url） */
    id: text("id").primaryKey(),
    adminId: text("admin_id")
      .notNull()
      .references(() => admin.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** COSE 公钥（base64url） */
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull(),
    transports: text("transports", { mode: "json" }).$type<string[]>(),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    createdAt: createdAt(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("passkey_admin_idx").on(t.adminId)],
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    /** Cookie 中令牌的 SHA-256（hex）；数据库泄露不会泄露可用会话 */
    tokenHash: text("token_hash").notNull().unique(),
    adminId: text("admin_id")
      .notNull()
      .references(() => admin.id, { onDelete: "cascade" }),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("session_admin_idx").on(t.adminId)],
);

/** WebAuthn 挑战：服务端保存，一次性消费，5 分钟过期。 */
export const authChallenge = sqliteTable("auth_challenge", {
  id: text("id").primaryKey(),
  purpose: text("purpose", { enum: ["setup", "login", "passkey"] }).notNull(),
  challenge: text("challenge").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

export const setting = sqliteTable("setting", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
});

/** 领域事件 outbox */
export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("events_type_idx").on(t.type, t.createdAt)],
);

// ---------------- 节点 ----------------

export const node = sqliteTable("node", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Agent 登记时上报的主机名 */
  hostname: text("hostname"),
  /** Agent 最近一次连接时的来源 IP */
  publicIp: text("public_ip"),
  trafficMultiplier: real("traffic_multiplier").notNull().default(1),
  /** Ed25519 公钥（原始 32 字节，base64url）；未接入时为空 */
  agentPublicKey: text("agent_public_key"),
  enrolledAt: integer("enrolled_at", { mode: "timestamp_ms" }),
  /** Agent 最近一次建立连接的时刻 */
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
  agentVersion: text("agent_version"),
  xrayVersion: text("xray_version"),
  os: text("os"),
  arch: text("arch"),
  createdAt: createdAt(),
});

/** 一次性接入令牌：只存哈希，24 小时后作废 */
export const enrollmentToken = sqliteTable(
  "enrollment_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("enrollment_token_node_idx").on(t.nodeId)],
);

/** Reality 入站的 security：在期望状态之外，额外保存公钥以生成分享链接 */
export type InboundSecurity = RealitySecurity & { publicKey: string };
export type InboundTransport = { type: "raw" };

export const inbound = sqliteTable(
  "inbound",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    protocol: text("protocol", { enum: ["vless"] }).notNull(),
    port: integer("port").notNull(),
    transport: text("transport", { mode: "json" }).$type<InboundTransport>().notNull(),
    security: text("security", { mode: "json" }).$type<InboundSecurity>().notNull(),
    flow: text("flow").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("inbound_node_port_unique").on(t.nodeId, t.port)],
);

// ---------------- 用户与节点组 ----------------

/** 用户：没有状态列，状态由规则推导（ADR-0003） */
export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** 订阅令牌：128 位随机数（base64url），是访问订阅与用户门户的唯一凭据 */
  subscriptionToken: text("subscription_token").notNull().unique(),
  /** 代理凭据（VLESS UUID），总是与订阅令牌一起轮换 */
  proxyCredential: text("proxy_credential").notNull().unique(),
  /** 流量配额（字节），空表示不限 */
  quotaBytes: integer("quota_bytes"),
  resetCycle: text("reset_cycle", { mode: "json" }).$type<ResetCycle>().notNull(),
  /** every(nDays) 的起算时刻 */
  periodAnchor: integer("period_anchor", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
  note: text("note").notNull().default(""),
  createdAt: createdAt(),
});

export const nodeGroup = sqliteTable("node_group", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const nodeGroupMember = sqliteTable(
  "node_group_member",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => nodeGroup.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.nodeId] }), index("node_group_member_node_idx").on(t.nodeId)],
);

export const userNodeGroup = sqliteTable(
  "user_node_group",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => nodeGroup.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.groupId] }), index("user_node_group_group_idx").on(t.groupId)],
);

/** 管理员按格式覆盖的订阅模板；没有记录时使用内置模板 */
export const subscriptionTemplate = sqliteTable("subscription_template", {
  format: text("format", { enum: ["mihomo", "sing-box", "xray"] }).primaryKey(),
  body: text("body").notNull(),
});

// ---------------- 流量记账（ADR-0005） ----------------
// 高频写入的表：复合主键 + WITHOUT ROWID（drizzle-kit 不支持，迁移中手工追加），每次写入只计 1 行。
// 不设外键：迟到的落库不能因用户或节点已删除而让整个 batch 失败；节点删除后其历史流量仍计入用户。

/** (用户, 节点, 周期) 的累计记账；用户的已用流量 = Σ billedBytes（同一 periodStart） */
export const usagePeriod = sqliteTable(
  "usage_period",
  {
    userId: text("user_id").notNull(),
    nodeId: text("node_id").notNull(),
    /** 周期起点（毫秒时间戳） */
    periodStart: integer("period_start").notNull(),
    ledgerEpoch: text("ledger_epoch").notNull(),
    /** 该纪元下最近一次落库的累计值 */
    rawUp: integer("raw_up").notNull(),
    rawDown: integer("raw_down").notNull(),
    billedBytes: integer("billed_bytes").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.nodeId, t.periodStart] })],
);

/** 小时汇总（按落库时刻归入小时），保留 90 天 */
export const usageHourly = sqliteTable(
  "usage_hourly",
  {
    /** 小时起点（毫秒时间戳，UTC 整点） */
    hour: integer("hour").notNull(),
    userId: text("user_id").notNull(),
    nodeId: text("node_id").notNull(),
    rawBytes: integer("raw_bytes").notNull(),
    billedBytes: integer("billed_bytes").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.hour, t.userId, t.nodeId] }),
    // 按用户读取趋势（门户、用户详情）：否则会扫描时间范围内所有用户的行
    index("usage_hourly_user_idx").on(t.userId, t.hour),
  ],
);

/** 日汇总（实例时区的自然日），永久保留 */
export const usageDaily = sqliteTable(
  "usage_daily",
  {
    /** 实例时区当日 00:00 的毫秒时间戳 */
    day: integer("day").notNull(),
    userId: text("user_id").notNull(),
    nodeId: text("node_id").notNull(),
    rawBytes: integer("raw_bytes").notNull(),
    billedBytes: integer("billed_bytes").notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.userId, t.nodeId] }), index("usage_daily_user_idx").on(t.userId, t.day)],
);
