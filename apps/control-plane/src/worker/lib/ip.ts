import {
  formatIpv6,
  isIpv4MappedIpv6,
  isPrivateIpv4,
  isPrivateIpv6,
  parseIpv4Bytes,
  parseIpv6Groups,
} from "@airnode/domain";

export { isPrivateIpv4, isPrivateIpv6, parseIpv4Bytes, parseIpv6Groups };

export type IpFamily = "ipv4" | "ipv6";

export type ParsedClientIp = { family: IpFamily; ip: string };

/**
 * 识别并规范化控制面观测到的客户端公网 IP（来自 Cloudflare cf-connecting-ip）。
 * 拒绝畸形地址与 IPv4 映射的 IPv6（::ffff:0:0/96），IPv6 统一输出 RFC 5952 压缩格式以避免无谓 DNS 刷新。
 */
export function parseClientIp(raw: string | null | undefined): ParsedClientIp | null {
  if (!raw) return null;
  const ip = raw.trim();
  if (!ip || ip.length > 64) return null;
  if (ip.includes(":")) {
    const groups = parseIpv6Groups(ip);
    if (!groups || isIpv4MappedIpv6(groups)) return null;
    return { family: "ipv6", ip: formatIpv6(groups) };
  }
  const v4 = parseIpv4Bytes(ip);
  if (!v4) return null;
  return { family: "ipv4", ip: v4.join(".") };
}
