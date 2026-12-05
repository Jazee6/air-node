/** 订阅格式（architecture §7.4） */
export const SUBSCRIPTION_FORMATS = ["mihomo", "sing-box", "links", "xray"] as const;
export type SubscriptionFormat = (typeof SUBSCRIPTION_FORMATS)[number];

/** 可由管理员覆盖模板的格式；分享链接没有模板 */
export const TEMPLATE_FORMATS = ["mihomo", "sing-box", "xray"] as const;
export type TemplateFormat = (typeof TEMPLATE_FORMATS)[number];

/** User-Agent → 格式，按顺序匹配第一条 */
export const USER_AGENT_RULES: readonly (readonly [RegExp, SubscriptionFormat])[] = [
  [/mihomo|clash|stash/i, "mihomo"],
  [/sing-box|\bSF[AIMT]\b/i, "sing-box"],
  [/v2rayng|^xray/i, "xray"],
];

export function isSubscriptionFormat(value: string): value is SubscriptionFormat {
  return (SUBSCRIPTION_FORMATS as readonly string[]).includes(value);
}

/** 先看 ?format=，再看 User-Agent，其余返回 Base64 分享链接 */
export function detectFormat(
  query: string | null | undefined,
  userAgent: string | null | undefined,
): SubscriptionFormat {
  if (query && isSubscriptionFormat(query)) return query;
  const ua = userAgent ?? "";
  for (const [pattern, format] of USER_AGENT_RULES) if (pattern.test(ua)) return format;
  return "links";
}

/**
 * 浏览器直接打开订阅地址：没有指定格式、User-Agent 不是已知客户端、且 Accept 含 text/html。
 * 此时应跳转到用户门户，而不是下载一份 Base64 文本。代理客户端拉取订阅一般不发 text/html。
 */
export function isBrowserRequest(
  query: string | null | undefined,
  userAgent: string | null | undefined,
  accept: string | null | undefined,
): boolean {
  if (query && isSubscriptionFormat(query)) return false;
  const ua = userAgent ?? "";
  if (USER_AGENT_RULES.some(([pattern]) => pattern.test(ua))) return false;
  return /\btext\/html\b/i.test(accept ?? "");
}

/**
 * 入站在订阅中需要的能力：协议与传输，以及自签证书时的证书固定。
 * pin-vless / pin-hysteria2：入站使用自签证书，客户端必须能按指纹（或内联 PEM）固定证书。
 */
export type Capability = "vless-reality" | "vless-ws" | "vless-xhttp" | "hysteria2" | "pin-vless" | "pin-hysteria2";

/**
 * 客户端能力矩阵（docs/verification.md §3）：
 * - mihomo：fingerprint（叶子证书 SHA-256 hex）
 * - sing-box：官方上游不支持 XHTTP；证书固定用内联 PEM（tls.certificate，全版本可用）
 * - 分享链接：hysteria2:// 的 pinSHA256 可用；vless:// 的 pcs 支持有限，剔除自签证书的 VLESS 入站
 * - Xray JSON：tlsSettings.pinnedPeerCertSha256
 */
export const CAPABILITIES: Record<SubscriptionFormat, ReadonlySet<Capability>> = {
  mihomo: new Set(["vless-reality", "vless-ws", "vless-xhttp", "hysteria2", "pin-vless", "pin-hysteria2"]),
  "sing-box": new Set(["vless-reality", "vless-ws", "hysteria2", "pin-vless", "pin-hysteria2"]),
  links: new Set(["vless-reality", "vless-ws", "vless-xhttp", "hysteria2", "pin-hysteria2"]),
  xray: new Set(["vless-reality", "vless-ws", "vless-xhttp", "hysteria2", "pin-vless", "pin-hysteria2"]),
};

export function supports(format: SubscriptionFormat, required: readonly Capability[]): boolean {
  const caps = CAPABILITIES[format];
  return required.every((c) => caps.has(c));
}
