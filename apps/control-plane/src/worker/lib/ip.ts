export type IpFamily = "ipv4" | "ipv6";

export type ParsedClientIp = { family: IpFamily; ip: string };

/**
 * 识别控制面观测到的客户端公网 IP（来自 Cloudflare cf-connecting-ip）。
 * IPv4 校验四段 0–255；IPv6 要求含冒号且只包含合法十六进制/冒号/点字符。
 */
export function parseClientIp(raw: string | null | undefined): ParsedClientIp | null {
  if (!raw) return null;
  const ip = raw.trim();
  if (!ip || ip.length > 64) return null;
  if (ip.includes(":")) {
    return /^[0-9a-fA-F:.]+$/.test(ip) ? { family: "ipv6", ip } : null;
  }
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
  }
  return { family: "ipv4", ip };
}
