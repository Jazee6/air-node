import * as v from "valibot";

export const ACME_ENVIRONMENTS = ["production", "staging"] as const;
export type AcmeEnvironmentName = (typeof ACME_ENVIRONMENTS)[number];

/** Zone 域名（例如 example.com），小写 */
export const ZONE_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const CertificateSettingsInput = v.object({
  /** 为空表示没有 DNS Zone：TLS 入站使用自签证书 */
  zone: v.nullable(v.pipe(v.string(), v.trim(), v.toLowerCase(), v.regex(ZONE_PATTERN))),
  acmeEnvironment: v.picklist(ACME_ENVIRONMENTS),
});
export type CertificateSettingsInput = v.InferOutput<typeof CertificateSettingsInput>;

/** Cloudflare 代理支持的 HTTPS 端口：经 CDN 的入站只能使用这些端口 */
export const CDN_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443] as const;
