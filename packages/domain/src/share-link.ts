function hostPart(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** VLESS + Reality 的分享链接（vless://），v2rayN / v2rayNG 等客户端可直接导入 */
export function vlessRealityLink(input: {
  credential: string;
  host: string;
  port: number;
  flow: string;
  serverName: string;
  publicKey: string;
  shortId: string;
  name: string;
  fingerprint?: string;
}): string {
  const params = new URLSearchParams({
    encryption: "none",
    flow: input.flow,
    security: "reality",
    sni: input.serverName,
    fp: input.fingerprint ?? "chrome",
    pbk: input.publicKey,
    sid: input.shortId,
    type: "tcp",
  });
  if (!input.flow) params.delete("flow");
  return `vless://${encodeURIComponent(input.credential)}@${hostPart(input.host)}:${input.port}?${params.toString()}#${encodeURIComponent(input.name)}`;
}

/**
 * VLESS + TLS（XHTTP / WS）的分享链接。pinSha256 为叶子证书 SHA-256（hex）时写入 pcs
 * （Xray Discussion #716）；支持有限，因此自签证书的入站不会出现在分享链接格式中（能力矩阵）。
 */
export function vlessTlsLink(input: {
  credential: string;
  host: string;
  port: number;
  transport: { type: "xhttp"; path: string; mode?: "auto" | "packet-up" } | { type: "ws"; path: string };
  serverName: string;
  pinSha256: string | null;
  name: string;
  fingerprint?: string;
}): string {
  const params = new URLSearchParams({
    encryption: "none",
    security: "tls",
    sni: input.serverName,
    fp: input.fingerprint ?? "chrome",
    type: input.transport.type,
    path: input.transport.path,
    host: input.serverName,
  });
  if (input.transport.type === "xhttp") params.set("mode", input.transport.mode ?? "auto");
  if (input.pinSha256) params.set("pcs", input.pinSha256);
  return `vless://${encodeURIComponent(input.credential)}@${hostPart(input.host)}:${input.port}?${params.toString()}#${encodeURIComponent(input.name)}`;
}

/**
 * Hysteria2 的分享链接（hysteria2://）。自签证书时以 pinSHA256（叶子证书 SHA-256，hex）固定，
 * 不设置 insecure。端口跳跃写入 mport（v2rayN 等客户端识别；不识别的客户端忽略它，仍连接入站端口）。
 */
export function hysteria2Link(input: {
  credential: string;
  host: string;
  port: number;
  serverName: string;
  pinSha256: string | null;
  name: string;
  hopPorts?: { start: number; end: number };
}): string {
  const params = new URLSearchParams({ sni: input.serverName });
  if (input.pinSha256) params.set("pinSHA256", input.pinSha256);
  if (input.hopPorts) params.set("mport", `${input.hopPorts.start}-${input.hopPorts.end}`);
  return `hysteria2://${encodeURIComponent(input.credential)}@${hostPart(input.host)}:${input.port}/?${params.toString()}#${encodeURIComponent(input.name)}`;
}
