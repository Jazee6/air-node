import * as v from "valibot";

/** v2 Agent 能力标识：在 hello 中声明，控制面按能力裁剪下发字段 */
export const AGENT_CAPABILITIES = ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/** Agent ↔ 控制面协议版本 */
export const PROTOCOL_VERSION = 1;

/** WebSocket 心跳：Agent 发送 PING，DO 经 setWebSocketAutoResponse 回复 PONG，不唤醒 DO */
export const HEARTBEAT_PING = "ping";
export const HEARTBEAT_PONG = "pong";

/** 连接认证请求头（architecture §6.2） */
export const HEADER_NODE = "x-airnode-node";
export const HEADER_TIMESTAMP = "x-airnode-timestamp";
export const HEADER_SIGNATURE = "x-airnode-signature";

/** 签名内容：nodeId|timestamp|path */
export function signingPayload(nodeId: string, timestamp: number, path: string): string {
  return `${nodeId}|${timestamp}|${path}`;
}

/** Xray 的最低版本 */
export const MIN_XRAY_VERSION = "v26.4.15";

/** 所有消息共用的 JSON 信封：带 `type` 与 `id`。 */
export const Envelope = v.looseObject({
  type: v.pipe(v.string(), v.minLength(1)),
  id: v.pipe(v.string(), v.minLength(1)),
});
export type Envelope = v.InferOutput<typeof Envelope>;

const Id = v.pipe(v.string(), v.minLength(1));
const Revision = v.pipe(v.number(), v.integer(), v.minValue(0));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));

// ---------------- 期望状态 ----------------

export const RealitySecurity = v.object({
  type: v.literal("reality"),
  /** 回落目标，例如 www.example.com:443 */
  target: v.pipe(v.string(), v.minLength(1)),
  serverNames: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1)),
  /** X25519 私钥（base64url，无填充） */
  privateKey: v.pipe(v.string(), v.minLength(1)),
  shortIds: v.array(v.string()),
});
export type RealitySecurity = v.InferOutput<typeof RealitySecurity>;

/**
 * TLS 证书来源（ADR-0002），私钥都只在本节点。
 * - self-signed：Agent 在本节点生成的自签证书，订阅中按指纹固定。
 * - acme：控制面经 ACME DNS-01 签发、按 Agent 生成的 CSR 签出的证书，内容见期望状态的 acmeCertificate。
 */
export const CertificateRef = v.variant("source", [
  v.object({ source: v.literal("self-signed") }),
  v.object({ source: v.literal("acme") }),
]);
export type CertificateRef = v.InferOutput<typeof CertificateRef>;

export const TlsSecurity = v.object({
  type: v.literal("tls"),
  certificate: CertificateRef,
});
export type TlsSecurity = v.InferOutput<typeof TlsSecurity>;

/** HTTP 路径：以 / 开头，不含空白、? 与 # */
const HttpPath = v.pipe(v.string(), v.regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,127}$/));

export const RawTransport = v.object({ type: v.literal("raw") });
export const XhttpTransport = v.object({ type: v.literal("xhttp"), path: HttpPath });
export const WsTransport = v.object({ type: v.literal("ws"), path: HttpPath });
/** 闭区间端口范围 */
export const PortRange = v.pipe(
  v.object({ start: Port, end: Port }),
  v.check((r) => r.start < r.end, "start must be less than end"),
);
export type PortRange = v.InferOutput<typeof PortRange>;

/**
 * hopPorts：UDP 端口跳跃范围。节点上的 helper 把这个范围内的 UDP 流量转发到入站端口（M5）；
 * M4 及之前的 Agent 忽略该字段。
 */
export const HysteriaTransport = v.object({ type: v.literal("hysteria"), hopPorts: v.optional(PortRange) });
export const VlessTransport = v.variant("type", [RawTransport, XhttpTransport, WsTransport]);
export type VlessTransport = v.InferOutput<typeof VlessTransport>;

const InboundBase = {
  /** Xray 入站 tag，等于入站 ID */
  tag: Id,
  port: Port,
};

/** VLESS：Reality 只配 raw（flow 为 xtls-rprx-vision）；XHTTP 与 WS 使用 TLS，flow 为空 */
export const VlessInbound = v.pipe(
  v.object({
    ...InboundBase,
    protocol: v.literal("vless"),
    transport: VlessTransport,
    security: v.variant("type", [RealitySecurity, TlsSecurity]),
    /** VLESS flow，例如 xtls-rprx-vision */
    flow: v.string(),
  }),
  v.check(
    (i) =>
      (i.transport.type === "raw") === (i.security.type === "reality") && (i.transport.type === "raw" || i.flow === ""),
    "unsupported vless transport/security combination",
  ),
);

/** Hysteria2（UDP），总是 TLS；用户凭据即代理凭据 */
export const Hysteria2Inbound = v.object({
  ...InboundBase,
  protocol: v.literal("hysteria2"),
  transport: HysteriaTransport,
  security: TlsSecurity,
  flow: v.literal(""),
});

export const DesiredInbound = v.variant("protocol", [VlessInbound, Hysteria2Inbound]);
export type DesiredInbound = v.InferOutput<typeof DesiredInbound>;

/** 下发到节点的启用用户，按 id 排序 */
export const DesiredUser = v.object({
  id: Id,
  /** 代理凭据（VLESS UUID） */
  credential: v.pipe(v.string(), v.minLength(1)),
  /** 到期时间（毫秒时间戳），Agent 在断连时也按此在本地移除（ADR-0004） */
  expiresAt: v.nullable(v.number()),
  /** 当前重置周期的起点（毫秒时间戳），也是周期标识；变化时 Agent 先落库旧周期的最终累计值 */
  periodStart: v.pipe(v.number(), v.integer()),
  /** 落库阈值（实际流量字节）：未落库增量超过它时立即落库；null 表示只按小时落库 */
  flushThreshold: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))),
  /** 单节点在线 IP 上限（IPv6 按 /64 聚合）；未设置或 null 表示不限（v2 ip-limit-v2，ADR-0013） */
  maxOnlineIps: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)))),
});
export type DesiredUser = v.InferOutput<typeof DesiredUser>;

export const RoutingPolicy = v.object({
  /** 屏蔽内网、回环等私有地址 */
  blockPrivate: v.boolean(),
  /** 屏蔽 BitTorrent（依赖入站嗅探） */
  blockBittorrent: v.boolean(),
});
export type RoutingPolicy = v.InferOutput<typeof RoutingPolicy>;

// ---------------- v2 自定义出站、分层路由与中继凭据 ----------------

const RESERVED_OUTBOUND_TAGS = new Set(["direct", "block", "api", "__airnode_diag"]);
const CustomOutboundTag = v.pipe(
  Id,
  v.check((t) => !RESERVED_OUTBOUND_TAGS.has(t), "reserved outbound tag"),
);
const CertSha256 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const Byte = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(255));

export const OutboundVlessTransport = v.variant("type", [
  v.object({ type: v.literal("raw") }),
  v.object({
    type: v.literal("xhttp"),
    path: HttpPath,
    host: v.optional(v.pipe(v.string(), v.minLength(1))),
    mode: v.optional(v.picklist(["auto", "packet-up"])),
  }),
  v.object({
    type: v.literal("ws"),
    path: HttpPath,
    host: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
]);
export type OutboundVlessTransport = v.InferOutput<typeof OutboundVlessTransport>;

export const OutboundVlessSecurity = v.variant("type", [
  v.object({
    type: v.literal("reality"),
    serverName: v.pipe(v.string(), v.minLength(1)),
    publicKey: v.pipe(v.string(), v.minLength(1)),
    shortId: v.optional(v.string()),
    fingerprint: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
  v.object({
    type: v.literal("tls"),
    serverName: v.pipe(v.string(), v.minLength(1)),
    fingerprint: v.optional(v.pipe(v.string(), v.minLength(1))),
    alpn: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1))),
    pinnedPeerCertSha256: v.optional(CertSha256),
  }),
]);
export type OutboundVlessSecurity = v.InferOutput<typeof OutboundVlessSecurity>;

export const WireGuardOutbound = v.object({
  tag: CustomOutboundTag,
  type: v.literal("wireguard"),
  secretKey: v.pipe(v.string(), v.minLength(1)),
  peerPublicKey: v.pipe(v.string(), v.minLength(1)),
  endpoint: v.pipe(v.string(), v.minLength(1)),
  localAddresses: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(4)),
  reserved: v.optional(v.pipe(v.array(Byte), v.length(3))),
  mtu: v.optional(v.pipe(v.number(), v.integer(), v.minValue(576), v.maxValue(65535))),
});

export const SocksOutbound = v.object({
  tag: CustomOutboundTag,
  type: v.literal("socks"),
  address: v.pipe(v.string(), v.minLength(1)),
  port: Port,
  username: v.optional(v.string()),
  password: v.optional(v.string()),
});

export const HttpOutbound = v.object({
  tag: CustomOutboundTag,
  type: v.literal("http"),
  address: v.pipe(v.string(), v.minLength(1)),
  port: Port,
  username: v.optional(v.string()),
  password: v.optional(v.string()),
  tls: v.optional(v.boolean()),
  serverName: v.optional(v.pipe(v.string(), v.minLength(1))),
  pinnedPeerCertSha256: v.optional(CertSha256),
});

export const VlessOutbound = v.object({
  tag: CustomOutboundTag,
  type: v.literal("vless"),
  address: v.pipe(v.string(), v.minLength(1)),
  port: Port,
  uuid: v.pipe(v.string(), v.minLength(1)),
  flow: v.optional(v.string()),
  transport: OutboundVlessTransport,
  security: OutboundVlessSecurity,
});

export const Hysteria2Outbound = v.object({
  tag: CustomOutboundTag,
  type: v.literal("hysteria2"),
  address: v.pipe(v.string(), v.minLength(1)),
  port: Port,
  auth: v.pipe(v.string(), v.minLength(1)),
  serverName: v.pipe(v.string(), v.minLength(1)),
  fingerprint: v.optional(v.pipe(v.string(), v.minLength(1))),
  pinnedPeerCertSha256: v.optional(CertSha256),
});

/** 下发到节点的自定义出站（受管节点链式由控制面合成为 vless 或 hysteria2） */
export const DesiredOutbound = v.variant("type", [
  WireGuardOutbound,
  SocksOutbound,
  HttpOutbound,
  VlessOutbound,
  Hysteria2Outbound,
]);
export type DesiredOutbound = v.InferOutput<typeof DesiredOutbound>;

/** 下发到节点的分层自定义路由规则（第 3 层节点级规则 + 第 4 层全局规则，按生效顺序排列） */
export const DesiredRoutingRule = v.pipe(
  v.object({
    domains: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(200))),
    ips: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(200))),
    ports: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
    protocols: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(16))),
    inboundTags: v.optional(v.pipe(v.array(Id), v.minLength(1), v.maxLength(64))),
    outboundTag: Id,
  }),
  v.check(
    (r) =>
      (r.domains?.length ?? 0) > 0 ||
      (r.ips?.length ?? 0) > 0 ||
      (r.ports?.length ?? 0) > 0 ||
      (r.protocols?.length ?? 0) > 0 ||
      (r.inboundTags?.length ?? 0) > 0,
    "routing rule must have at least one match condition",
  ),
);
export type DesiredRoutingRule = v.InferOutput<typeof DesiredRoutingRule>;

/** 注入目标落地节点入站的中继凭据（ADR-0012）：不归属用户，不计入任何用户流量 */
export const RelayCredential = v.object({
  id: Id,
  inboundTag: Id,
  credential: v.pipe(v.string(), v.minLength(1)),
});
export type RelayCredential = v.InferOutput<typeof RelayCredential>;

/** 由控制面签发的证书（公开部分）：Agent 用此前为 CSR 生成的私钥与之配对 */
export const AcmeCertificate = v.object({
  /** 完整证书链（PEM）：叶子证书在前，随后是中间证书 */
  pem: v.pipe(v.string(), v.maxLength(32768), v.startsWith("-----BEGIN CERTIFICATE-----")),
});
export type AcmeCertificate = v.InferOutput<typeof AcmeCertificate>;

/** 节点调优的四项（architecture §7.8） */
export const TUNING_ITEMS = ["network", "resources", "timeSync", "firewall"] as const;
export type TuningItem = (typeof TUNING_ITEMS)[number];

/**
 * 节点调优（ADR-0006）：每项开启时由 helper 应用，关闭时还原（时间同步关闭时不做改动）。
 * generation 每次“重新应用”时递增，让 helper 即使开关未变也重新执行。
 */
export const NodeTuning = v.object({
  network: v.boolean(),
  resources: v.boolean(),
  timeSync: v.boolean(),
  firewall: v.boolean(),
  generation: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
export type NodeTuning = v.InferOutput<typeof NodeTuning>;

const Bytes = v.pipe(v.number(), v.integer(), v.minValue(0));
const Timestamp = v.pipe(v.number(), v.integer());

/** 计费方向（ADR-0007）：只算出站、入站与出站合计、取两者中较大的一个 */
export const NODE_TRAFFIC_DIRECTIONS = ["out", "both", "max"] as const;

/** 管理员对本周期节点流量的校准：Agent 对同一个 id 只应用一次，周期不符时忽略 */
export const NodeTrafficCalibration = v.object({
  id: Id,
  periodStart: Timestamp,
  /** 校准时刻的节点流量（字节） */
  bytes: Bytes,
});
export type NodeTrafficCalibration = v.InferOutput<typeof NodeTrafficCalibration>;

/**
 * 节点流量上限（ADR-0007）：Agent 在本地按节点的重置周期与计费方向累计公网出口网卡的流量，
 * 达到上限时停止 Xray，断连时同样执行。
 */
export const NodeTraffic = v.object({
  /** 节点流量上限（字节），null 表示不限（只统计） */
  capBytes: v.nullable(Bytes),
  direction: v.picklist(NODE_TRAFFIC_DIRECTIONS),
  /** 节点当前重置周期的起点（毫秒时间戳），也是周期标识 */
  periodStart: Timestamp,
  /** 下一次重置的时刻；不重置时为 null。Agent 断连时也按此在本地清零 */
  periodEnd: v.nullable(Timestamp),
  calibration: v.optional(NodeTrafficCalibration),
});
export type NodeTraffic = v.InferOutput<typeof NodeTraffic>;

/** 实例级在线 IP 上限宽限期与冷却期策略（v2 ip-limit-v2，ADR-0013） */
export const IpLimitPolicy = v.object({
  /** 连续超限达到此时长（秒）才触发冷却暂停 */
  graceSeconds: v.pipe(v.number(), v.integer(), v.minValue(15), v.maxValue(600)),
  /** 触发后暂停该用户新建连接的时长（秒） */
  cooldownSeconds: v.pipe(v.number(), v.integer(), v.minValue(15), v.maxValue(600)),
});
export type IpLimitPolicy = v.InferOutput<typeof IpLimitPolicy>;

export const DesiredState = v.pipe(
  v.object({
    xrayVersion: v.pipe(v.string(), v.regex(/^v\d+\.\d+\.\d+$/)),
    routing: RoutingPolicy,
    inbounds: v.array(DesiredInbound),
    users: v.array(DesiredUser),
    /** 有入站引用 acme 证书时必须提供；M4a 及之前的 Agent 不认识（控制面只在 Agent 回复过 CSR 后才签发） */
    acmeCertificate: v.optional(AcmeCertificate),
    /** 节点调优；M4 及之前的控制面不下发，Agent 视为全部关闭 */
    tuning: v.optional(NodeTuning),
    /** 节点流量；M5 及之前的控制面不下发，Agent 不统计也不执行上限 */
    nodeTraffic: v.optional(NodeTraffic),
    /** 自定义出站（仅包含本节点实际引用的出站）；v2 outbounds-v2 能力 */
    outbounds: v.optional(v.array(DesiredOutbound)),
    /** 第 3/4 层生效自定义路由规则；v2 outbounds-v2 能力 */
    routingRules: v.optional(v.pipe(v.array(DesiredRoutingRule), v.maxLength(100))),
    /** 节点默认出站 tag（空或 direct 表示内置直连）；v2 outbounds-v2 能力 */
    defaultOutbound: v.optional(Id),
    /** 目标落地入站的中继凭据（ADR-0012）；v2 outbounds-v2 能力 */
    relayCredentials: v.optional(v.array(RelayCredential)),
    /** 在线 IP 上限的宽限期与冷却期（ADR-0013）；v2 ip-limit-v2 能力 */
    ipLimit: v.optional(IpLimitPolicy),
  }),
  v.check(
    (s) =>
      s.acmeCertificate !== undefined ||
      s.inbounds.every((i) => i.security.type !== "tls" || i.security.certificate.source !== "acme"),
    "acme certificate is required by inbounds",
  ),
);
export type DesiredState = v.InferOutput<typeof DesiredState>;

// ---------------- 消息 ----------------

/** Agent 生成的自签证书：只含公开部分 */
export const SelfSignedCertificate = v.object({
  /** 叶子证书（PEM） */
  pem: v.pipe(v.string(), v.minLength(1), v.maxLength(8192), v.startsWith("-----BEGIN CERTIFICATE-----")),
  /** 证书 SAN 中的域名，客户端以此作为 SNI */
  serverName: v.pipe(v.string(), v.regex(/^[a-z0-9.-]{1,253}$/)),
});
export type SelfSignedCertificate = v.InferOutput<typeof SelfSignedCertificate>;

/** A→C：连接建立后的第一条消息 */
export const HelloMessage = v.object({
  type: v.literal("hello"),
  id: Id,
  protocolVersion: v.pipe(v.number(), v.integer()),
  agentVersion: v.string(),
  /** 当前运行的 Xray 版本，尚未安装时为 null */
  xrayVersion: v.nullable(v.string()),
  /** 已应用的期望状态 revision，从未应用过为 0 */
  revision: Revision,
  os: v.string(),
  arch: v.string(),
  hostname: v.string(),
  /**
   * Agent 在本节点生成的自签证书（ADR-0002）。控制面据此计算指纹，订阅中按格式下发
   * 指纹或内联 PEM 做证书固定。M3 及之前的 Agent 不上报。
   */
  selfSignedCertificate: v.optional(SelfSignedCertificate),
  /** v2 Agent 声明的能力集合；v1 Agent 省略该字段 */
  capabilities: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(64))), v.maxLength(32))),
});
export type HelloMessage = v.InferOutput<typeof HelloMessage>;

/** C→A：完整期望状态 */
export const DesiredStateMessage = v.object({
  type: v.literal("desired_state"),
  id: Id,
  revision: Revision,
  state: DesiredState,
});
export type DesiredStateMessage = v.InferOutput<typeof DesiredStateMessage>;

export const PatchOp = v.variant("op", [
  v.object({ op: v.literal("upsert_user"), user: DesiredUser }),
  v.object({ op: v.literal("remove_user"), userId: Id }),
]);
export type PatchOp = v.InferOutput<typeof PatchOp>;

/** C→A：基于 baseRevision 的增量变更；不连续时 Agent 重新发送 hello 请求全量同步 */
export const PatchMessage = v.object({
  type: v.literal("patch"),
  id: Id,
  baseRevision: Revision,
  revision: Revision,
  ops: v.array(PatchOp),
});
export type PatchMessage = v.InferOutput<typeof PatchMessage>;

/** A→C：应用结果 */
export const AckMessage = v.object({
  type: v.literal("ack"),
  id: Id,
  /** 当前已应用的 revision（失败时仍为旧值） */
  revision: Revision,
  ok: v.boolean(),
  errors: v.array(v.object({ item: v.string(), message: v.string() })),
});
export type AckMessage = v.InferOutput<typeof AckMessage>;

export const HELPER_ITEM_STATES = ["on", "off", "unsupported", "failed"] as const;
export type HelperItemState = (typeof HELPER_ITEM_STATES)[number];

/** helper 执行某一项调优的结果：on 已应用、off 未启用（或已还原）、unsupported 本节点不支持、failed 执行失败 */
export const HelperItem = v.object({
  state: v.picklist(HELPER_ITEM_STATES),
  message: v.optional(v.pipe(v.string(), v.maxLength(1024))),
});
export type HelperItem = v.InferOutput<typeof HelperItem>;

/** iptables：只有 iptables（iptables-nft，例如 Docker 创建的）规则，AirNode 不改动，需要管理员手动放行 */
export const FIREWALL_BACKENDS = ["ufw", "firewalld", "nftables", "iptables", "none"] as const;

/** 已生效的端口跳跃转发：UDP start–end → port */
export const HopRule = v.object({ start: Port, end: Port, port: Port });
export type HopRule = v.InferOutput<typeof HopRule>;

/** Agent 发布版本号：vMAJOR.MINOR.PATCH */
export const AgentVersion = v.pipe(
  v.string(),
  v.regex(/^v(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/),
);

export const AGENT_UPGRADE_STATES = ["succeeded", "failed", "unsupported"] as const;

/** helper 处理一次 Agent 自升级请求的结果 */
export const AgentUpgrade = v.object({
  /** 触发升级的 upgrade_agent 消息的 id */
  id: Id,
  version: v.pipe(v.string(), v.maxLength(64)),
  state: v.picklist(AGENT_UPGRADE_STATES),
  message: v.optional(v.pipe(v.string(), v.maxLength(1024))),
  at: v.number(),
});
export type AgentUpgrade = v.InferOutput<typeof AgentUpgrade>;

/** helper（root）最近一次执行的结果，由 Agent 随 status 上报（ADR-0006） */
export const HelperStatus = v.object({
  /** 执行完成的时刻（毫秒时间戳） */
  at: v.number(),
  /** 执行时期望状态中的调优 generation */
  generation: v.pipe(v.number(), v.integer(), v.minValue(0)),
  items: v.object({ network: HelperItem, resources: HelperItem, timeSync: HelperItem, firewall: HelperItem }),
  /** 检测到的防火墙后端 */
  firewallBackend: v.picklist(FIREWALL_BACKENDS),
  /** 已生效的端口跳跃转发 */
  hops: v.pipe(v.array(HopRule), v.maxLength(64)),
  /** 端口跳跃转发失败的原因 */
  hopError: v.optional(v.pipe(v.string(), v.maxLength(1024))),
  /** 最近一次 Agent 自升级的结果 */
  upgrade: v.optional(AgentUpgrade),
});
export type HelperStatus = v.InferOutput<typeof HelperStatus>;

/** Agent 统计的节点流量（ADR-0007） */
export const NodeTrafficReport = v.object({
  /** 节点流量账本的纪元：账本新建时随机生成；totalRx/totalTx 只在同一纪元内单调递增 */
  epoch: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  /** 账本当前所在的周期 */
  periodStart: Timestamp,
  /** 本周期网卡入站、出站字节数 */
  rx: Bytes,
  tx: Bytes,
  /** 校准偏移：节点流量 = max(0, offset + 按计费方向折算的 rx/tx) */
  offset: v.pipe(v.number(), v.integer()),
  /** 本纪元内网卡入站、出站的累计字节数（跨周期，用于按天统计） */
  totalRx: Bytes,
  totalTx: Bytes,
  /** 统计的网卡 */
  interface: v.pipe(v.string(), v.maxLength(64)),
  /** Agent 是否因节点超限停止了 Xray */
  overCap: v.boolean(),
});
export type NodeTrafficReport = v.InferOutput<typeof NodeTrafficReport>;

/** 当前节点上正处于在线 IP 上限冷却暂停中的用户摘要（v2 ip-limit-v2，不落 D1） */
export const IpLimitedUser = v.object({
  userId: Id,
  /** 冷却暂停截止时刻（毫秒时间戳） */
  until: Timestamp,
  /** 触发冷却暂停时的去重活跃 IP 数 */
  activeIps: v.pipe(v.number(), v.integer(), v.minValue(0)),
  /** 触发冷却暂停时的在线 IP 上限 */
  limit: v.pipe(v.number(), v.integer(), v.minValue(1)),
});
export type IpLimitedUser = v.InferOutput<typeof IpLimitedUser>;

/** A→C：每 60 秒一次的节点状态；DO 只保留最新一份 */
export const StatusMessage = v.object({
  type: v.literal("status"),
  id: Id,
  /** 采集时刻（毫秒时间戳） */
  at: v.number(),
  /** CPU 使用率，0–100 */
  cpu: v.number(),
  memory: v.object({ total: v.number(), used: v.number() }),
  /** 1、5、15 分钟平均负载 */
  load: v.pipe(v.array(v.number()), v.length(3)),
  /** 网速（字节/秒） */
  net: v.object({ rxBps: v.number(), txBps: v.number() }),
  uptime: v.number(),
  xray: v.object({ running: v.boolean(), version: v.nullable(v.string()) }),
  /** 每个用户的在线 IP 数（只含有在线 IP 的用户）；无在线 IP 时为空对象 {}，未采集或旧版 Agent 省略 */
  onlineIps: v.optional(v.record(Id, v.pipe(v.number(), v.integer(), v.minValue(0)))),
  /** 当前处于在线 IP 上限冷却暂停中的用户摘要（ADR-0013）；v1 Agent 不上报 */
  ipLimitedUsers: v.optional(v.pipe(v.array(IpLimitedUser), v.maxLength(5000))),
  /** helper 最近一次执行的结果；helper 从未运行或 M4 及之前的 Agent 不上报 */
  helper: v.optional(HelperStatus),
  /** 节点流量；控制面未下发 nodeTraffic、无法识别公网网卡或 M5 及之前的 Agent 不上报 */
  nodeTraffic: v.optional(NodeTrafficReport),
  /** 无法统计节点流量的原因（此时不执行节点流量上限） */
  nodeTrafficError: v.optional(v.pipe(v.string(), v.maxLength(1024))),
});
export type StatusMessage = v.InferOutput<typeof StatusMessage>;

/** A→C：Agent 本地触发在线 IP 上限冷却暂停时上报的事件（单用户单节点 10 分钟节流，ADR-0013） */
export const IpLimitEventMessage = v.object({
  type: v.literal("ip_limit_event"),
  id: Id,
  userId: Id,
  activeIps: v.pipe(v.number(), v.integer(), v.minValue(1)),
  limit: v.pipe(v.number(), v.integer(), v.minValue(1)),
  cooldownSeconds: v.pipe(v.number(), v.integer(), v.minValue(1)),
  at: Timestamp,
});
export type IpLimitEventMessage = v.InferOutput<typeof IpLimitEventMessage>;

/** (用户, 周期) 在当前账本纪元下的累计流量 */
export const UsageEntry = v.object({
  userId: Id,
  periodStart: v.pipe(v.number(), v.integer()),
  rawUp: Bytes,
  rawDown: Bytes,
});
export type UsageEntry = v.InferOutput<typeof UsageEntry>;

export const USAGE_FLUSH_REASONS = ["hourly", "threshold", "period_end", "reconnect"] as const;

/** A→C：落库请求，携带累计值（ADR-0005） */
export const UsageFlushMessage = v.object({
  type: v.literal("usage_flush"),
  id: Id,
  /** 账本纪元：新建账本时随机生成；与已落库的不同时，累计值整体视为增量 */
  ledgerEpoch: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  reason: v.picklist(USAGE_FLUSH_REASONS),
  entries: v.pipe(v.array(UsageEntry), v.maxLength(5000)),
});
export type UsageFlushMessage = v.InferOutput<typeof UsageFlushMessage>;

/** C→A：已落库的累计值，Agent 据此更新“已确认基线” */
export const UsageFlushAckMessage = v.object({
  type: v.literal("usage_flush_ack"),
  id: Id,
  ledgerEpoch: v.pipe(v.string(), v.minLength(1)),
  entries: v.array(UsageEntry),
});
export type UsageFlushAckMessage = v.InferOutput<typeof UsageFlushAckMessage>;

/** C→A：管理员查看用户详情时，按需拉取这些用户未落库的实时增量 */
export const RequestLiveUsageMessage = v.object({
  type: v.literal("request_live_usage"),
  id: Id,
  userIds: v.pipe(v.array(Id), v.minLength(1), v.maxLength(1000)),
});
export type RequestLiveUsageMessage = v.InferOutput<typeof RequestLiveUsageMessage>;

/** A→C：对 request_live_usage 的回复；rawUp/rawDown 是尚未被确认（未回执）的原始增量，不是累计值 */
export const LiveUsageMessage = v.object({
  type: v.literal("live_usage"),
  id: Id,
  requestId: Id,
  entries: v.pipe(v.array(UsageEntry), v.maxLength(5000)),
});
export type LiveUsageMessage = v.InferOutput<typeof LiveUsageMessage>;

/** 证书 SAN 中的域名（小写） */
const Hostname = v.pipe(
  v.string(),
  v.maxLength(253),
  v.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/),
);

/** C→A：证书签发时，请 Agent 生成新私钥（只保存在本节点）与包含这些域名的 CSR */
export const CsrRequestMessage = v.object({
  type: v.literal("csr_request"),
  id: Id,
  hostnames: v.pipe(v.array(Hostname), v.minLength(1), v.maxLength(10)),
});
export type CsrRequestMessage = v.InferOutput<typeof CsrRequestMessage>;

/** C→A：升级 Agent 自身。Agent 写入 helper 的升级请求，helper 用内嵌公钥验证发布清单后替换二进制（ADR-0006） */
export const UpgradeAgentMessage = v.object({
  type: v.literal("upgrade_agent"),
  id: Id,
  version: AgentVersion,
});
export type UpgradeAgentMessage = v.InferOutput<typeof UpgradeAgentMessage>;

/** A→C：对 csr_request 的回复 */
export const CsrMessage = v.object({
  type: v.literal("csr"),
  id: Id,
  requestId: Id,
  /** PKCS#10 CSR（PEM），SAN 与请求的域名一致 */
  csr: v.pipe(v.string(), v.maxLength(8192), v.startsWith("-----BEGIN CERTIFICATE REQUEST-----")),
});
export type CsrMessage = v.InferOutput<typeof CsrMessage>;

/** 同步节点诊断类型（ADR-0014） */
export const SYNC_DIAGNOSTIC_KINDS = ["xray_logs", "agent_logs", "self_check", "outbound_ping"] as const;
export type SyncDiagnosticKind = (typeof SYNC_DIAGNOSTIC_KINDS)[number];

/** 异步节点诊断类型（ADR-0014） */
export const ASYNC_DIAGNOSTIC_KINDS = ["streaming_unlock", "speedtest"] as const;
export type AsyncDiagnosticKind = (typeof ASYNC_DIAGNOSTIC_KINDS)[number];

/** 全部节点诊断类型 */
export const DIAGNOSTIC_KINDS = [...SYNC_DIAGNOSTIC_KINDS, ...ASYNC_DIAGNOSTIC_KINDS] as const;
export type DiagnosticKind = (typeof DIAGNOSTIC_KINDS)[number];

/** 流媒体与 AI 服务解锁检测预设平台 */
export const STREAMING_PLATFORMS = ["netflix", "disney", "youtube", "openai", "claude", "tiktok", "gemini"] as const;
export type StreamingPlatform = (typeof STREAMING_PLATFORMS)[number];

/** 解锁检测结果级别 */
export const UNLOCK_STATUSES = ["native", "dns", "unavailable", "failed"] as const;
export type UnlockStatus = (typeof UNLOCK_STATUSES)[number];

/** 节点诊断日志尾部上限（32 KiB）与单次诊断结果 JSON 体积上限（64 KiB） */
export const MAX_DIAGNOSTIC_LOG_BYTES = 32 * 1024;
export const MAX_DIAGNOSTIC_RESULT_BYTES = 64 * 1024;

export const LogsDiagnosticData = v.object({
  lines: v.pipe(v.string(), v.maxLength(MAX_DIAGNOSTIC_LOG_BYTES)),
  truncated: v.boolean(),
  bytes: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_DIAGNOSTIC_LOG_BYTES)),
});
export type LogsDiagnosticData = v.InferOutput<typeof LogsDiagnosticData>;

export const SelfCheckInbound = v.object({
  tag: Id,
  protocol: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
  port: Port,
  network: v.picklist(["tcp", "udp"]),
  listening: v.boolean(),
  error: v.optional(v.pipe(v.string(), v.maxLength(256))),
});
export type SelfCheckInbound = v.InferOutput<typeof SelfCheckInbound>;

export const SelfCheckCertInfo = v.object({
  dnsNames: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(253))), v.maxLength(16)),
  fingerprintSha256: CertSha256,
  notAfter: Timestamp,
});
export type SelfCheckCertInfo = v.InferOutput<typeof SelfCheckCertInfo>;

export const SelfCheckDiagnosticData = v.object({
  checkedAt: Timestamp,
  clockOffsetMs: v.optional(v.pipe(v.number(), v.integer())),
  xray: v.object({
    running: v.boolean(),
    version: v.nullable(v.string()),
    configSummary: v.object({
      inboundsCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      outboundsCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      routingRulesCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      usersCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      relayCredentialsCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      defaultOutbound: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
      domainStrategy: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
      blockPrivate: v.boolean(),
      blockBittorrent: v.boolean(),
    }),
  }),
  inbounds: v.pipe(v.array(SelfCheckInbound), v.maxLength(128)),
  certificates: v.object({
    selfSigned: v.optional(SelfCheckCertInfo),
    acme: v.optional(SelfCheckCertInfo),
  }),
  helper: v.optional(HelperStatus),
  nodeTraffic: v.optional(
    v.object({
      overCap: v.boolean(),
      usedBytes: Bytes,
      capBytes: v.nullable(Bytes),
      remainingBytes: v.nullable(Bytes),
      interface: v.pipe(v.string(), v.maxLength(64)),
    }),
  ),
});
export type SelfCheckDiagnosticData = v.InferOutput<typeof SelfCheckDiagnosticData>;

export const OutboundPingDiagnosticData = v.object({
  target: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  reachable: v.boolean(),
  connectMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  ttfbMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  statusCode: v.optional(v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(599))),
  exitIp: v.optional(v.pipe(v.string(), v.maxLength(64))),
  error: v.optional(v.pipe(v.string(), v.maxLength(512))),
});
export type OutboundPingDiagnosticData = v.InferOutput<typeof OutboundPingDiagnosticData>;

export const StreamingUnlockItem = v.object({
  platform: v.picklist(STREAMING_PLATFORMS),
  status: v.picklist(UNLOCK_STATUSES),
  region: v.optional(v.pipe(v.string(), v.maxLength(32))),
  detail: v.optional(v.pipe(v.string(), v.maxLength(256))),
  latencyMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
export type StreamingUnlockItem = v.InferOutput<typeof StreamingUnlockItem>;

export const StreamingUnlockDiagnosticData = v.object({
  exitIp: v.optional(v.pipe(v.string(), v.maxLength(64))),
  items: v.pipe(v.array(StreamingUnlockItem), v.maxLength(16)),
});
export type StreamingUnlockDiagnosticData = v.InferOutput<typeof StreamingUnlockDiagnosticData>;

export const SpeedtestDiagnosticData = v.object({
  provider: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  exitIp: v.optional(v.pipe(v.string(), v.maxLength(64))),
  downloadBytes: Bytes,
  downloadMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  downloadBps: v.pipe(v.number(), v.minValue(0)),
  uploadBytes: Bytes,
  uploadMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  uploadBps: v.pipe(v.number(), v.minValue(0)),
  totalBytes: Bytes,
  error: v.optional(v.pipe(v.string(), v.maxLength(512))),
});
export type SpeedtestDiagnosticData = v.InferOutput<typeof SpeedtestDiagnosticData>;

export const DiagnosticData = v.union([
  LogsDiagnosticData,
  SelfCheckDiagnosticData,
  OutboundPingDiagnosticData,
  StreamingUnlockDiagnosticData,
  SpeedtestDiagnosticData,
]);
export type DiagnosticData = v.InferOutput<typeof DiagnosticData>;

/** C→A：同步节点诊断请求（≤ 8s，ADR-0014） */
export const RunDiagnosticMessage = v.object({
  type: v.literal("run_diagnostic"),
  id: Id,
  kind: v.picklist(SYNC_DIAGNOSTIC_KINDS),
  outboundTag: v.optional(Id),
  /** 控制面发送时刻（毫秒时间戳），用于 self_check 计算时钟偏差 */
  sentAt: v.optional(Timestamp),
});
export type RunDiagnosticMessage = v.InferOutput<typeof RunDiagnosticMessage>;

/** C→A：异步节点诊断请求（流媒体解锁 / 受控测速，ADR-0014） */
export const StartDiagnosticMessage = v.object({
  type: v.literal("start_diagnostic"),
  id: Id,
  jobId: Id,
  kind: v.picklist(ASYNC_DIAGNOSTIC_KINDS),
  outboundTag: v.optional(Id),
});
export type StartDiagnosticMessage = v.InferOutput<typeof StartDiagnosticMessage>;

/** A→C：确认接收异步诊断任务，或因并发/节点超限拒绝 */
export const DiagnosticAcceptedMessage = v.object({
  type: v.literal("diagnostic_accepted"),
  id: Id,
  jobId: Id,
  ok: v.boolean(),
  error: v.optional(v.pipe(v.string(), v.maxLength(1024))),
});
export type DiagnosticAcceptedMessage = v.InferOutput<typeof DiagnosticAcceptedMessage>;

function diagnosticDataMatchesKind(kind: DiagnosticKind, data: DiagnosticData): boolean {
  switch (kind) {
    case "xray_logs":
    case "agent_logs":
      return "lines" in data;
    case "self_check":
      return "checkedAt" in data;
    case "outbound_ping":
      return "target" in data;
    case "streaming_unlock":
      return "items" in data;
    case "speedtest":
      return "provider" in data;
  }
}

/** A→C：同步与异步节点诊断结果，受 ≤ 64 KiB 体积上限约束 */
export const DiagnosticResultMessage = v.pipe(
  v.object({
    type: v.literal("diagnostic_result"),
    id: Id,
    requestId: v.optional(Id),
    jobId: v.optional(Id),
    ok: v.boolean(),
    kind: v.picklist(DIAGNOSTIC_KINDS),
    outboundTag: v.optional(Id),
    durationMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
    data: v.optional(DiagnosticData),
    error: v.optional(v.pipe(v.string(), v.maxLength(1024))),
  }),
  v.check(
    (m) => (m.requestId !== undefined) !== (m.jobId !== undefined),
    "exactly one of requestId or jobId is required",
  ),
  v.check(
    (m) => m.data === undefined || diagnosticDataMatchesKind(m.kind, m.data),
    "diagnostic data does not match kind",
  ),
  v.check(
    (m) => new TextEncoder().encode(JSON.stringify(m)).byteLength <= MAX_DIAGNOSTIC_RESULT_BYTES,
    "diagnostic result exceeds 64 KiB limit",
  ),
);
export type DiagnosticResultMessage = v.InferOutput<typeof DiagnosticResultMessage>;

/** Agent 发往控制面的消息 */
export const AgentMessage = v.variant("type", [
  HelloMessage,
  AckMessage,
  StatusMessage,
  UsageFlushMessage,
  LiveUsageMessage,
  CsrMessage,
  IpLimitEventMessage,
  DiagnosticAcceptedMessage,
  DiagnosticResultMessage,
]);
export type AgentMessage = v.InferOutput<typeof AgentMessage>;

/** 控制面发往 Agent 的消息 */
export const ControlMessage = v.variant("type", [
  DesiredStateMessage,
  PatchMessage,
  UsageFlushAckMessage,
  RequestLiveUsageMessage,
  CsrRequestMessage,
  UpgradeAgentMessage,
  RunDiagnosticMessage,
  StartDiagnosticMessage,
]);
export type ControlMessage = v.InferOutput<typeof ControlMessage>;

// ---------------- 接入 ----------------

export const EnrollRequest = v.object({
  token: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  /** Ed25519 公钥，原始 32 字节的 base64url（无填充） */
  publicKey: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/)),
  hostname: v.pipe(v.string(), v.maxLength(253)),
  os: v.pipe(v.string(), v.maxLength(64)),
  arch: v.pipe(v.string(), v.maxLength(32)),
  /** 安装时是否执行节点调优（安装脚本的 --no-tune 为 false）；缺省视为 false */
  tuning: v.optional(v.boolean()),
});
export type EnrollRequest = v.InferOutput<typeof EnrollRequest>;

export const EnrollResponse = v.object({ nodeId: Id });
export type EnrollResponse = v.InferOutput<typeof EnrollResponse>;
