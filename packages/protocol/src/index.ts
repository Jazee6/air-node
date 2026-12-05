import * as v from "valibot";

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

/** Xray 的最低版本（verification.md §1） */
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
export const HysteriaTransport = v.object({ type: v.literal("hysteria") });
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
});
export type DesiredUser = v.InferOutput<typeof DesiredUser>;

export const RoutingPolicy = v.object({
  /** 屏蔽内网、回环等私有地址 */
  blockPrivate: v.boolean(),
  /** 屏蔽 BitTorrent（依赖入站嗅探） */
  blockBittorrent: v.boolean(),
});
export type RoutingPolicy = v.InferOutput<typeof RoutingPolicy>;

/** 由控制面签发的证书（公开部分）：Agent 用此前为 CSR 生成的私钥与之配对 */
export const AcmeCertificate = v.object({
  /** 完整证书链（PEM）：叶子证书在前，随后是中间证书 */
  pem: v.pipe(v.string(), v.maxLength(32768), v.startsWith("-----BEGIN CERTIFICATE-----")),
});
export type AcmeCertificate = v.InferOutput<typeof AcmeCertificate>;

export const DesiredState = v.pipe(
  v.object({
    xrayVersion: v.pipe(v.string(), v.regex(/^v\d+\.\d+\.\d+$/)),
    routing: RoutingPolicy,
    inbounds: v.array(DesiredInbound),
    users: v.array(DesiredUser),
    /** 有入站引用 acme 证书时必须提供；M4a 及之前的 Agent 不认识（控制面只在 Agent 回复过 CSR 后才签发） */
    acmeCertificate: v.optional(AcmeCertificate),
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
  /** 每个用户的在线 IP 数（只含有在线 IP 的用户）；M2 Agent 不上报 */
  onlineIps: v.optional(v.record(Id, v.pipe(v.number(), v.integer(), v.minValue(0)))),
});
export type StatusMessage = v.InferOutput<typeof StatusMessage>;

const Bytes = v.pipe(v.number(), v.integer(), v.minValue(0));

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

/** A→C：对 csr_request 的回复 */
export const CsrMessage = v.object({
  type: v.literal("csr"),
  id: Id,
  requestId: Id,
  /** PKCS#10 CSR（PEM），SAN 与请求的域名一致 */
  csr: v.pipe(v.string(), v.maxLength(8192), v.startsWith("-----BEGIN CERTIFICATE REQUEST-----")),
});
export type CsrMessage = v.InferOutput<typeof CsrMessage>;

/** Agent 发往控制面的消息 */
export const AgentMessage = v.variant("type", [
  HelloMessage,
  AckMessage,
  StatusMessage,
  UsageFlushMessage,
  LiveUsageMessage,
  CsrMessage,
]);
export type AgentMessage = v.InferOutput<typeof AgentMessage>;

/** 控制面发往 Agent 的消息 */
export const ControlMessage = v.variant("type", [
  DesiredStateMessage,
  PatchMessage,
  UsageFlushAckMessage,
  RequestLiveUsageMessage,
  CsrRequestMessage,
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
});
export type EnrollRequest = v.InferOutput<typeof EnrollRequest>;

export const EnrollResponse = v.object({ nodeId: Id });
export type EnrollResponse = v.InferOutput<typeof EnrollResponse>;
