import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { NodeTrafficDirection, ResetCycle, RoutingRuleAction, RoutingRuleMatch } from "@airnode/domain";
import type { HopRule, NodeTrafficCalibration, RealitySecurity, TlsSecurity } from "@airnode/protocol";
import type { HopPorts, InboundNetwork } from "../../shared/inbounds.ts";
import type { OutboundStoredConfig, OutboundType } from "../../shared/outbounds.ts";
import type { TuningSwitches } from "../../shared/tuning.ts";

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
  (t) => [index("session_admin_idx").on(t.adminId), index("session_expires_idx").on(t.expiresAt)],
);

/** WebAuthn 挑战：setup/passkey 存待验证挑战，login 仅在验签成功后写入防重放标记；5 分钟过期。 */
export const authChallenge = sqliteTable(
  "auth_challenge",
  {
    id: text("id").primaryKey(),
    purpose: text("purpose", { enum: ["setup", "login", "passkey"] }).notNull(),
    challenge: text("challenge").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("auth_challenge_expires_idx").on(t.expiresAt)],
);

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
  (t) => [
    index("events_type_idx").on(t.type, t.createdAt),
    index("events_node_idx").on(sql`json_extract(${t.payload}, '$.nodeId')`, t.createdAt),
  ],
);

// ---------------- 通知（ADR-0009） ----------------

/** 管理员登记的、接收浏览器推送的浏览器 */
export const pushDevice = sqliteTable("push_device", {
  id: text("id").primaryKey(),
  /** 推送服务分配的地址，本身就是推送凭据的一部分，不对外展示 */
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
});

/**
 * 待投递的通知：每个 (事件, 投递目标) 一行，送达后删除；1 小时仍未送达则放弃。
 * target 为 "email" 或 "push:<推送设备 ID>"。
 */
export const notificationDelivery = sqliteTable(
  "notification_delivery",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    target: text("target").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("notification_delivery_unique").on(t.eventId, t.target),
    index("notification_delivery_created_idx").on(t.createdAt),
    index("notification_delivery_target_idx").on(t.target),
  ],
);

// ---------------- 节点 ----------------

export const node = sqliteTable(
  "node",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Agent 登记时上报的主机名 */
    hostname: text("hostname"),
    /** 控制面凭 cf-connecting-ip 验真的公网 IPv4 地址（ADR-0010） */
    publicIpv4: text("public_ipv4"),
    /** 控制面凭 cf-connecting-ip 验真的公网 IPv6 地址（ADR-0010） */
    publicIpv6: text("public_ipv6"),
    /**
     * 节点在 DNS Zone 中的随机标识：主机名为 <dnsLabel>.<zone>，经 CDN 的为 <dnsLabel>-cdn.<zone>。
     * 随机生成而不用节点名称：证书透明度日志会公开所有签发的域名。
     */
    dnsLabel: text("dns_label").unique(),
    /** 已成功同步直连 DNS 记录的 Zone ID；与当前 Zone 一致时 VLESS-Reality 订阅才切换到直连域名 */
    dnsSyncedZone: text("dns_synced_zone"),
    /** 最近一次证书签发 Workflow 实例（ADR-0002） */
    certificateJobId: text("certificate_job_id"),
    certificateJobAt: integer("certificate_job_at", { mode: "timestamp_ms" }),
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
    /**
     * 节点调优开关（ADR-0006），随期望状态下发。接入时按安装脚本是否带 --no-tune 初始化，
     * 之后只由管理界面修改；M5 之前接入的节点默认全部关闭（保持安装时的样子）。
     */
    tuning: text("tuning", { mode: "json" })
      .$type<TuningSwitches>()
      .notNull()
      .default(sql`'{"network":false,"resources":false,"timeSync":false,"firewall":false}'`),
    /** 每次“重新应用”递增，让 helper 即使开关未变也重新执行 */
    tuningGeneration: integer("tuning_generation").notNull().default(0),
    /** helper 上报的、已生效的端口跳跃转发：订阅只在转发生效后才写入端口跳跃 */
    activeHops: text("active_hops", { mode: "json" })
      .$type<HopRule[]>()
      .notNull()
      .default(sql`'[]'`),
    /** 节点流量上限（字节，ADR-0007），空表示不限（只统计） */
    trafficCapBytes: integer("traffic_cap_bytes"),
    /** 计费方向 */
    trafficDirection: text("traffic_direction", { enum: ["out", "both", "max"] })
      .$type<NodeTrafficDirection>()
      .notNull()
      .default("out"),
    /** 节点的重置周期，与用户的重置周期互不相关 */
    trafficResetCycle: text("traffic_reset_cycle", { mode: "json" })
      .$type<ResetCycle>()
      .notNull()
      .default(sql`'{"type":"monthly","day":1}'`),
    /** every(nDays) 的起算时刻；空表示从节点创建时刻起算 */
    trafficPeriodAnchor: integer("traffic_period_anchor", { mode: "timestamp_ms" }),
    /** 管理员对节点流量的最近一次校准，随期望状态下发；Agent 对同一个 id 只应用一次 */
    trafficCalibration: text("traffic_calibration", { mode: "json" }).$type<NodeTrafficCalibration>(),
    /** 节点默认出站（可空，空表示内置直连 direct） */
    defaultOutboundId: text("default_outbound_id").references((): AnySQLiteColumn => outbound.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
  },
  (t) => [index("node_default_outbound_idx").on(t.defaultOutboundId)],
);

/**
 * Agent 上报的节点流量（ADR-0007），每个 (节点, 周期) 一行：每小时一次，以及跨过预警线或上限时写入。
 * 节点流量 = max(0, offset + 按计费方向折算的 rx/tx)，读取时按节点当前的计费方向计算。
 */
export const nodeTrafficPeriod = sqliteTable(
  "node_traffic_period",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    periodStart: integer("period_start").notNull(),
    rx: integer("rx").notNull(),
    tx: integer("tx").notNull(),
    offset: integer("offset").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.periodStart] })],
);

/** 节点网卡流量的日汇总（实例时区的自然日），用于趋势图 */
export const nodeTrafficDaily = sqliteTable(
  "node_traffic_daily",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    /** 实例时区当日 00:00 的毫秒时间戳 */
    day: integer("day").notNull(),
    rx: integer("rx").notNull(),
    tx: integer("tx").notNull(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.day] })],
);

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
  (t) => [index("enrollment_token_node_idx").on(t.nodeId), index("enrollment_token_expires_idx").on(t.expiresAt)],
);

/** Reality 入站的 security：在期望状态之外，额外保存公钥以生成分享链接 */
export type InboundRealitySecurity = RealitySecurity & { publicKey: string };
export type InboundSecurity = InboundRealitySecurity | TlsSecurity;
/** hysteria 的 hopPorts 随期望状态下发，由节点上的 helper 转发到入站端口 */
export type InboundTransport =
  | { type: "raw" }
  | { type: "xhttp"; path: string }
  | { type: "ws"; path: string }
  | { type: "hysteria"; hopPorts: HopPorts | null };

export const inbound = sqliteTable(
  "inbound",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    protocol: text("protocol", { enum: ["vless", "hysteria2"] }).notNull(),
    /** 监听的传输层协议：同一端口上 TCP 与 UDP 入站可以共存（例如 Reality 与 Hysteria2 都用 443） */
    network: text("network", { enum: ["tcp", "udp"] })
      .$type<InboundNetwork>()
      .notNull()
      .default("tcp"),
    port: integer("port").notNull(),
    transport: text("transport", { mode: "json" }).$type<InboundTransport>().notNull(),
    security: text("security", { mode: "json" }).$type<InboundSecurity>().notNull(),
    flow: text("flow").notNull(),
    /** 经 Cloudflare CDN（用于 VLESS + WS / XHTTP）：订阅中的地址为节点经代理的 CDN 域名 */
    cdn: integer("cdn", { mode: "boolean" }).notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("inbound_node_network_port_unique").on(t.nodeId, t.network, t.port)],
);

/**
 * 节点的 TLS 证书（ADR-0002），私钥从不离开节点。
 * self-signed：Agent 生成并在 hello 中上报；订阅按指纹固定。
 * acme：控制面经 ACME DNS-01 按 Agent 的 CSR 签发；certPem 为完整证书链，指纹只针对叶子证书。
 */
export const certificate = sqliteTable(
  "certificate",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["acme", "self-signed"] }).notNull(),
    /** 证书 SAN 中的域名，客户端以此作为 SNI */
    hostname: text("hostname").notNull(),
    certPem: text("cert_pem").notNull(),
    /** 叶子证书 DER 的 SHA-256（小写 hex） */
    fingerprintSha256: text("fingerprint_sha256").notNull(),
    notAfter: integer("not_after", { mode: "timestamp_ms" }),
    /** acme：证书包含的全部域名（第一个为直连主机名） */
    dnsNames: text("dns_names", { mode: "json" }).$type<string[]>(),
    /** acme：签发所用的 ACME 目录 URL（区分正式与 staging） */
    acmeDirectory: text("acme_directory"),
    /**
     * acme：节点确认已应用这张证书的时刻。之前订阅仍按自签证书生成（节点还在使用它）；
     * 续期时域名与目录不变则保留，新旧证书都由同一 CA 签发。
     */
    deployedAt: integer("deployed_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("certificate_node_source_unique").on(t.nodeId, t.source)],
);

// ---------------- 自定义出站与分层路由策略（V2-M1） ----------------

/** 全局命名出站库；仅 managed_chain 填写 targetNodeId、targetInboundId 与控制面生成的唯一中继凭据（ADR-0012） */
export const outbound = sqliteTable(
  "outbound",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type", {
      enum: ["wireguard", "socks", "http", "managed_chain", "external_vless", "external_hysteria2"],
    })
      .$type<OutboundType>()
      .notNull(),
    config: text("config", { mode: "json" }).$type<OutboundStoredConfig>().notNull(),
    targetNodeId: text("target_node_id").references(() => node.id, { onDelete: "restrict" }),
    targetInboundId: text("target_inbound_id").references(() => inbound.id, { onDelete: "restrict" }),
    /** 受管节点链式出站的专属中继凭据（UUID 格式，ADR-0012） */
    relayCredential: text("relay_credential"),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    index("outbound_target_node_idx").on(t.targetNodeId),
    index("outbound_target_inbound_idx").on(t.targetInboundId),
  ],
);

/** 分层路由规则：nodeId 为 NULL 表示全局自定义规则（第 4 层），非空表示节点级规则（第 3 层） */
export const routingRule = sqliteTable(
  "routing_rule",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id").references(() => node.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    priority: integer("priority").notNull().default(100),
    match: text("match", { mode: "json" }).$type<RoutingRuleMatch>().notNull(),
    action: text("action", { enum: ["direct", "block", "outbound"] })
      .$type<RoutingRuleAction>()
      .notNull(),
    outboundId: text("outbound_id").references(() => outbound.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("routing_rule_node_priority_idx").on(t.nodeId, t.priority),
    index("routing_rule_outbound_idx").on(t.outboundId),
  ],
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
  /** 单节点在线 IP 上限（IPv6 按 /64 聚合）；空表示不限（ADR-0013） */
  maxOnlineIps: integer("max_online_ips"),
  /** 手工/批量重置本周期已用流量的时刻；有效周期起点取 max(cycleStart, usageResetAt) */
  usageResetAt: integer("usage_reset_at", { mode: "timestamp_ms" }),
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
  (t) => [primaryKey({ columns: [t.userId, t.periodStart, t.nodeId] })],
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
