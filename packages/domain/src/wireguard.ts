import { extractEndpointHost, parseIpv4Bytes, parseIpv6Groups } from "./ip.ts";
import { isLoopbackHost } from "./routing-rules.ts";

export type WireGuardParsedConfig = {
  secretKey: string;
  peerPublicKey: string;
  endpoint: string;
  localAddresses: string[];
  reserved?: [number, number, number];
  mtu: number;
};

export type WireGuardParseError =
  | "empty_config"
  | "missing_secret_key"
  | "invalid_secret_key"
  | "missing_peer_public_key"
  | "invalid_peer_public_key"
  | "missing_endpoint"
  | "invalid_endpoint"
  | "missing_local_addresses"
  | "invalid_local_address"
  | "invalid_mtu"
  | "invalid_reserved";

export type WireGuardParseResult =
  { ok: true; config: WireGuardParsedConfig } | { ok: false; error: WireGuardParseError };

const DEFAULT_MTU = 1280;
const BASE64_32_BYTES = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

export function isValidWireGuardKey(value: string): boolean {
  return BASE64_32_BYTES.test(value.trim());
}

/** 校验 WireGuard endpoint（host:port 或 [ipv6]:port），严格校验 IP 并拒绝本机回环地址 */
export function isValidWireGuardEndpoint(value: string): boolean {
  const host = extractEndpointHost(value);
  if (!host) return false;
  return !isLoopbackHost(host);
}

export function normalizeWireGuardLocalAddress(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const parts = s.split("/");
  if (parts.length > 2) return null;
  const ip = parts[0]!;
  const prefixStr = parts[1];

  const v4 = parseIpv4Bytes(ip);
  if (v4) {
    if (prefixStr === undefined) return `${ip}/32`;
    if (!/^(?:0|[1-9]\d?)$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    return prefix >= 0 && prefix <= 32 ? `${ip}/${prefix}` : null;
  }

  const v6 = parseIpv6Groups(ip);
  if (v6) {
    if (prefixStr === undefined) return `${ip}/128`;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    return prefix >= 0 && prefix <= 128 ? `${ip}/${prefix}` : null;
  }

  return null;
}

function parseReserved(raw: string): [number, number, number] | null {
  const trimmed = raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .trim();
  if (!trimmed) return null;
  // 逗号分隔的 3 个字节，如 "12, 34, 56"
  if (trimmed.includes(",")) {
    const parts = trimmed.split(",").map((p) => p.trim());
    if (parts.length !== 3) return null;
    const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (nums.some((n) => n < 0 || n > 255)) return null;
    return [nums[0]!, nums[1]!, nums[2]!];
  }
  // 4 字符 Base64 编码的 3 字节（如 wgcf client_id）
  if (/^[A-Za-z0-9+/]{4}$/.test(trimmed)) {
    const bin = atob(trimmed);
    if (bin.length !== 3) return null;
    return [bin.charCodeAt(0), bin.charCodeAt(1), bin.charCodeAt(2)];
  }
  return null;
}

/**
 * 解析标准 WireGuard / wgcf-profile.conf INI 文本，提取用于 Xray wireguard 出站的字段。
 */
export function parseWireGuardConfig(text: string): WireGuardParseResult {
  if (!text.trim()) return { ok: false, error: "empty_config" };

  let section = "";
  let secretKey = "";
  let peerPublicKey = "";
  let endpoint = "";
  const localAddresses: string[] = [];
  let mtu = DEFAULT_MTU;
  let reserved: [number, number, number] | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    // 去除 # 或 ; 注释
    const line = rawLine.replace(/[#;].*$/, "").trim();
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();

    if (section === "interface") {
      switch (key) {
        case "privatekey":
          secretKey = value;
          break;
        case "address":
          for (const item of value.split(",")) {
            const norm = normalizeWireGuardLocalAddress(item);
            if (!norm) return { ok: false, error: "invalid_local_address" };
            if (!localAddresses.includes(norm)) localAddresses.push(norm);
          }
          break;
        case "mtu": {
          if (!/^\d+$/.test(value)) return { ok: false, error: "invalid_mtu" };
          const n = Number(value);
          if (n < 576 || n > 65535) return { ok: false, error: "invalid_mtu" };
          mtu = n;
          break;
        }
        case "reserved": {
          const r = parseReserved(value);
          if (!r) return { ok: false, error: "invalid_reserved" };
          reserved = r;
          break;
        }
      }
    } else if (section === "peer") {
      switch (key) {
        case "publickey":
          peerPublicKey = value;
          break;
        case "endpoint":
          endpoint = value;
          break;
        case "reserved": {
          const r = parseReserved(value);
          if (!r) return { ok: false, error: "invalid_reserved" };
          reserved = r;
          break;
        }
      }
    }
  }

  if (!secretKey) return { ok: false, error: "missing_secret_key" };
  if (!isValidWireGuardKey(secretKey)) return { ok: false, error: "invalid_secret_key" };
  if (!peerPublicKey) return { ok: false, error: "missing_peer_public_key" };
  if (!isValidWireGuardKey(peerPublicKey)) return { ok: false, error: "invalid_peer_public_key" };
  if (!endpoint) return { ok: false, error: "missing_endpoint" };
  if (!isValidWireGuardEndpoint(endpoint)) return { ok: false, error: "invalid_endpoint" };
  if (localAddresses.length === 0) return { ok: false, error: "missing_local_addresses" };

  return {
    ok: true,
    config: {
      secretKey,
      peerPublicKey,
      endpoint,
      localAddresses,
      ...(reserved ? { reserved } : {}),
      mtu,
    },
  };
}
