import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
