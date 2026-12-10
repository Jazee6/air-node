/** 解析严格 IPv4（拒绝前导零），返回 4 个字节 */
export function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

/** 解析 RFC 4291 IPv6（含内嵌 IPv4），返回 8 个 16 位组 */
export function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase();
  if (!ip || ip.length > 45 || !ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        const v4 = parseIpv4Bytes(part);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]!, false);
  const right = parseSide(halves[1]!, true);
  if (!left || !right || left.length + right.length >= 8) return null;
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 将 8 个 16 位组格式化为 RFC 5952 规范化小写压缩 IPv6 */
export function formatIpv6(groups: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 1;
  let curStart = -1;
  for (let i = 0; i <= 8; i++) {
    if (i < 8 && groups[i] === 0) {
      if (curStart === -1) curStart = i;
    } else if (curStart !== -1) {
      const len = i - curStart;
      if (len > bestLen) {
        bestStart = curStart;
        bestLen = len;
      }
      curStart = -1;
    }
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

export function isIpv4MappedIpv6(groups: readonly number[]): boolean {
  return (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  );
}

/** 判断 IPv4 是否属于私网/回环/保留地址（用于阻止 SSRF 指向非公网地址） */
export function isPrivateIpv4(bytes: readonly [number, number, number, number]): boolean {
  const [a, b] = bytes;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / Metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // Multicast & Reserved
  return false;
}

/** 判断 IPv6 是否属于回环/未指定/链路本地/唯一本地/组播或私网 IPv4 映射地址 */
export function isPrivateIpv6(groups: readonly number[]): boolean {
  const allZeroExceptLast =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0;
  if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return true; // :: / ::1
  if (isIpv4MappedIpv6(groups)) {
    return isPrivateIpv4([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff]);
  }
  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  return false;
}

/** 校验严格 IPv4 / IPv6 地址或 CIDR（含可选前缀长度） */
export function isValidIpCidr(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  const parts = s.split("/");
  if (parts.length > 2) return false;
  const ip = parts[0]!;
  const prefixStr = parts[1];

  const v4 = parseIpv4Bytes(ip);
  if (v4) {
    if (prefixStr === undefined) return true;
    if (!/^(?:0|[1-9]\d?)$/.test(prefixStr)) return false;
    const prefix = Number(prefixStr);
    return prefix >= 0 && prefix <= 32;
  }

  const v6 = parseIpv6Groups(ip);
  if (v6) {
    if (prefixStr === undefined) return true;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixStr)) return false;
    const prefix = Number(prefixStr);
    return prefix >= 0 && prefix <= 128;
  }

  return false;
}

/** 从 host:port 或 [ipv6]:port 提取主机部分；格式或端口非法时返回 null */
export function extractEndpointHost(value: string): string | null {
  const s = value.trim();
  const v6 = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s);
  if (v6) {
    const port = Number(v6[2]);
    if (port < 1 || port > 65535) return null;
    if (!parseIpv6Groups(v6[1]!)) return null;
    return v6[1]!;
  }
  const idx = s.lastIndexOf(":");
  if (idx <= 0 || idx === s.length - 1) return null;
  const host = s.slice(0, idx);
  const portStr = s.slice(idx + 1);
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return null;
  if (host.includes(":") || /\s/.test(host)) return null;
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return null;
  // 若看似纯数字点分格式，按严格 IPv4 校验
  if (/^\d+(?:\.\d+)*$/.test(host) && !parseIpv4Bytes(host)) return null;
  return host;
}
