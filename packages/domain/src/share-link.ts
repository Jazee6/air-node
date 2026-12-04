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
  const host = input.host.includes(":") ? `[${input.host}]` : input.host;
  return `vless://${input.credential}@${host}:${input.port}?${params.toString()}#${encodeURIComponent(input.name)}`;
}
