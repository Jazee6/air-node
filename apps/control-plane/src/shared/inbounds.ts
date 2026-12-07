import * as v from "valibot";

/** 管理界面可创建的入站类型（M4a）；XHTTP 与 WS 使用 TLS，Hysteria2 总是 TLS */
export const INBOUND_KINDS = ["vless-reality", "vless-xhttp", "vless-ws", "hysteria2"] as const;
export type InboundKind = (typeof INBOUND_KINDS)[number];

/** 入站监听的传输层协议：同一节点上 TCP 与 UDP 端口互不冲突 */
export type InboundNetwork = "tcp" | "udp";

export function networkOf(kind: InboundKind): InboundNetwork {
  return kind === "hysteria2" ? "udp" : "tcp";
}

export function kindOf(protocol: string, transportType: string): InboundKind {
  if (protocol === "hysteria2") return "hysteria2";
  if (transportType === "xhttp") return "vless-xhttp";
  if (transportType === "ws") return "vless-ws";
  return "vless-reality";
}

/** 需要 TLS 证书的入站 */
export function usesTls(kind: InboundKind): boolean {
  return kind !== "vless-reality";
}

/** 支持经 Cloudflare CDN 的入站（基于 HTTP/TLS 传输） */
export function supportsCdn(kind: InboundKind): boolean {
  return kind === "vless-xhttp" || kind === "vless-ws";
}

const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));
/** Hysteria2 端口跳跃范围下限为 1024，避免劫持主机特权 UDP 端口，且不得覆盖保留端口 10085 */
export const HOP_PORT_MIN = 1024;
export const HOP_PORT_MAX = 65535;
const HOP_RESERVED_PORT = 10085;
const HopPort = v.pipe(v.number(), v.integer(), v.minValue(HOP_PORT_MIN), v.maxValue(HOP_PORT_MAX));
/** host:port */
const Target = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+:\d{1,5}$/), v.maxLength(255));
const ServerName = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+$/), v.maxLength(253));
/** 与 packages/protocol 的 HTTP 路径规则一致 */
export const HTTP_PATH_PATTERN = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,127}$/;
const Path = v.pipe(v.string(), v.trim(), v.regex(HTTP_PATH_PATTERN));

/**
 * Hysteria2 的 UDP 端口跳跃范围（1024–65535，排除保留端口 10085），由节点上的 helper 转发到入站端口，
 * 转发生效后写入订阅。
 */
export const HopPortsInput = v.pipe(
  v.object({ start: HopPort, end: HopPort }),
  v.check((r) => r.start < r.end, "start must be less than end"),
  v.check((r) => r.end < HOP_RESERVED_PORT || r.start > HOP_RESERVED_PORT, "hop ports cannot include port 10085"),
);
export type HopPorts = v.InferOutput<typeof HopPortsInput>;

export const InboundInput = v.variant("kind", [
  v.object({
    kind: v.literal("vless-reality"),
    name: Name,
    port: Port,
    target: Target,
    serverNames: v.pipe(v.array(ServerName), v.minLength(1), v.maxLength(16)),
  }),
  v.object({
    kind: v.literal("vless-xhttp"),
    name: Name,
    port: Port,
    path: Path,
    /** 经 Cloudflare CDN：需要 DNS Zone，端口限 CDN_HTTPS_PORTS */
    cdn: v.optional(v.boolean(), false),
  }),
  v.object({
    kind: v.literal("vless-ws"),
    name: Name,
    port: Port,
    path: Path,
    /** 经 Cloudflare CDN：需要 DNS Zone，端口限 CDN_HTTPS_PORTS */
    cdn: v.optional(v.boolean(), false),
  }),
  v.object({ kind: v.literal("hysteria2"), name: Name, port: Port, hopPorts: v.nullable(HopPortsInput) }),
]);
export type InboundInput = v.InferOutput<typeof InboundInput>;

/** 两个端口区间是否重叠（闭区间） */
export function rangesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start <= b.end && b.start <= a.end;
}
