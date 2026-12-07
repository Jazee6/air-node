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

function isValidWireGuardKey(value: string): boolean {
  return BASE64_32_BYTES.test(value);
}

function isValidEndpoint(value: string): boolean {
  // [ipv6]:port or host:port
  const v6 = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(value);
  if (v6) {
    const port = Number(v6[2]);
    return port >= 1 && port <= 65535 && v6[1]!.includes(":");
  }
  const idx = value.lastIndexOf(":");
  if (idx <= 0 || idx === value.length - 1) return false;
  const host = value.slice(0, idx);
  const portStr = value.slice(idx + 1);
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return false;
  if (host.includes(":") || /\s/.test(host)) return false;
  return /^[A-Za-z0-9.-]+$/.test(host);
}

function normalizeLocalAddress(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const parts = s.split("/");
  if (parts.length > 2) return null;
  const ip = parts[0]!;
  const prefixStr = parts[1];

  const isV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (isV4) {
    for (let i = 1; i <= 4; i++) {
      if (Number(isV4[i]) > 255) return null;
    }
    if (prefixStr === undefined) return `${ip}/32`;
    if (!/^\d{1,2}$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    return prefix >= 0 && prefix <= 32 ? `${ip}/${prefix}` : null;
  }

  // IPv6 check (contains ':' and only hex/colons)
  if (ip.includes(":") && /^[0-9a-fA-F:]+$/.test(ip)) {
    if (prefixStr === undefined) return `${ip}/128`;
    if (!/^\d{1,3}$/.test(prefixStr)) return null;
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
            const norm = normalizeLocalAddress(item);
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
  if (!isValidEndpoint(endpoint)) return { ok: false, error: "invalid_endpoint" };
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
