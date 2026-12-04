import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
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
    /** M1 的临时测试凭据，M2 上线用户后移除 */
    testCredential: text("test_credential"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("inbound_node_port_unique").on(t.nodeId, t.port)],
);
