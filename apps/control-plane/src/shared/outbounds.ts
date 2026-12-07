import { isLoopbackHost } from "@airnode/domain";
import { OutboundVlessSecurity, OutboundVlessTransport } from "@airnode/protocol";
import * as v from "valibot";

export const OUTBOUND_TYPES = [
  "wireguard",
  "socks",
  "http",
  "managed_chain",
  "external_vless",
  "external_hysteria2",
] as const;
export type OutboundType = (typeof OUTBOUND_TYPES)[number];

export const IP_PREFERENCES = ["auto", "ipv4", "ipv6"] as const;
export type IpPreference = (typeof IP_PREFERENCES)[number];

const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/));
const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const Port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));
const NonEmpty = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512));
const OptionalText = v.optional(v.pipe(v.string(), v.trim(), v.maxLength(512)));
const Byte = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(255));
const CertSha256 = v.pipe(v.string(), v.trim(), v.toLowerCase(), v.regex(/^[0-9a-f]{64}$/));
const OptionalCertSha256 = v.optional(v.nullable(CertSha256));

const NonLoopbackHost = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(253),
  v.check((h) => !isLoopbackHost(h), "loopback_address_not_allowed"),
);

// ---------------- 持久化配置类型（存入 outbound.config） ----------------

export type WireGuardConfig = {
  secretKey: string;
  peerPublicKey: string;
  endpoint: string;
  localAddresses: string[];
  reserved?: [number, number, number];
  mtu: number;
};

export type SocksConfig = {
  address: string;
  port: number;
  username?: string;
  password?: string;
};

export type HttpConfig = {
  address: string;
  port: number;
  username?: string;
  password?: string;
  tls?: boolean;
  serverName?: string;
  pinnedPeerCertSha256?: string;
};

export type ManagedChainConfig = {
  ipPreference: IpPreference;
  useCdn: boolean;
};

export type ExternalVlessConfig = {
  address: string;
  port: number;
  uuid: string;
  flow?: string;
  transport: OutboundVlessTransport;
  security: OutboundVlessSecurity;
};

export type ExternalHysteria2Config = {
  address: string;
  port: number;
  auth: string;
  serverName: string;
  fingerprint?: string;
  pinnedPeerCertSha256?: string;
};

export type OutboundStoredConfig =
  WireGuardConfig | SocksConfig | HttpConfig | ManagedChainConfig | ExternalVlessConfig | ExternalHysteria2Config;

// ---------------- 创建 / 更新校验 ----------------

const WireGuardBase = {
  name: Name,
  type: v.literal("wireguard"),
  peerPublicKey: NonEmpty,
  endpoint: NonEmpty,
  localAddresses: v.pipe(v.array(NonEmpty), v.minLength(1), v.maxLength(4)),
  reserved: v.optional(v.nullable(v.pipe(v.array(Byte), v.length(3)))),
  mtu: v.optional(v.pipe(v.number(), v.integer(), v.minValue(576), v.maxValue(65535)), 1280),
};

const SocksFields = {
  name: Name,
  type: v.literal("socks"),
  address: NonLoopbackHost,
  port: Port,
  username: OptionalText,
  password: OptionalText,
};

const HttpFields = {
  name: Name,
  type: v.literal("http"),
  address: NonLoopbackHost,
  port: Port,
  username: OptionalText,
  password: OptionalText,
  tls: v.optional(v.boolean(), false),
  serverName: OptionalText,
  pinnedPeerCertSha256: OptionalCertSha256,
};

const ManagedChainFields = {
  name: Name,
  type: v.literal("managed_chain"),
  targetNodeId: Id,
  targetInboundId: Id,
  ipPreference: v.optional(v.picklist(IP_PREFERENCES), "auto"),
  useCdn: v.optional(v.boolean(), false),
};

const ExternalVlessBase = {
  name: Name,
  type: v.literal("external_vless"),
  address: NonEmpty,
  port: Port,
  flow: OptionalText,
  transport: OutboundVlessTransport,
  security: OutboundVlessSecurity,
};

const ExternalHysteria2Base = {
  name: Name,
  type: v.literal("external_hysteria2"),
  address: NonEmpty,
  port: Port,
  serverName: NonEmpty,
  fingerprint: OptionalText,
  pinnedPeerCertSha256: OptionalCertSha256,
};

/** 新建出站输入（密钥/凭据必填） */
export const OutboundCreateInput = v.variant("type", [
  v.object({ ...WireGuardBase, secretKey: NonEmpty }),
  v.object(SocksFields),
  v.object(HttpFields),
  v.object(ManagedChainFields),
  v.object({ ...ExternalVlessBase, uuid: NonEmpty }),
  v.object({ ...ExternalHysteria2Base, auth: NonEmpty }),
]);
export type OutboundCreateInput = v.InferOutput<typeof OutboundCreateInput>;

/** 编辑出站输入（密钥/密码留空表示保留原值，非空则覆盖） */
export const OutboundUpdateInput = v.variant("type", [
  v.object({ ...WireGuardBase, secretKey: OptionalText }),
  v.object({ ...SocksFields, clearPassword: v.optional(v.boolean()) }),
  v.object({ ...HttpFields, clearPassword: v.optional(v.boolean()) }),
  v.object(ManagedChainFields),
  v.object({ ...ExternalVlessBase, uuid: OptionalText }),
  v.object({ ...ExternalHysteria2Base, auth: OptionalText }),
]);
export type OutboundUpdateInput = v.InferOutput<typeof OutboundUpdateInput>;
