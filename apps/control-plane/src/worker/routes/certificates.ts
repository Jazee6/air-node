import { Hono } from "hono";
import { CertificateSettingsInput } from "../../shared/certificates.ts";
import { type DnsZone, readCertificateSettings, writeCertificateSettings } from "../certificate-settings.ts";
import { reconcileCertificates, removeNodeDns } from "../certificates.ts";
import { getDb, schema } from "../db/index.ts";
import { enrolledNodeIds, pushDesiredState } from "../desired-state.ts";
import { CloudflareDns, CloudflareError } from "../lib/cloudflare.ts";
import { vValidator } from "../lib/validator.ts";
import type { AppEnv } from "../types.ts";
import { eq, isNotNull } from "drizzle-orm";

type ZoneError = "token_missing" | "token_invalid" | "zone_not_found" | "dns_forbidden" | "cloudflare_unavailable";

/** 用 DNS_API_TOKEN 确认能看到这个 Zone、并能读取其 DNS 记录（无法在不写入的情况下确认编辑权限） */
async function resolveZone(token: string | undefined, name: string): Promise<DnsZone | ZoneError> {
  if (!token) return "token_missing";
  let zone: DnsZone | null;
  try {
    zone = await CloudflareDns.findZone(token, name);
  } catch (error) {
    if (error instanceof CloudflareError && error.status >= 400 && error.status < 500) return "token_invalid";
    console.error("find zone failed", error);
    return "cloudflare_unavailable";
  }
  if (!zone) return "zone_not_found";
  try {
    await new CloudflareDns(token, zone.id).list(`_airnode-check.${zone.name}`);
  } catch (error) {
    if (error instanceof CloudflareError && error.status >= 400 && error.status < 500) return "dns_forbidden";
    console.error("list dns records failed", error);
    return "cloudflare_unavailable";
  }
  return { id: zone.id, name: zone.name };
}

/** 证书与 DNS Zone 的设置（ADR-0002）；与实例设置分开保存，避免互相覆盖 */
export const certificateRoutes = new Hono<AppEnv>()
  .get("/settings/certificates", async (c) => {
    const settings = await readCertificateSettings(c.env.DB);
    return c.json({
      zone: settings.zone?.name ?? null,
      acmeEnvironment: settings.acmeEnvironment,
      tokenConfigured: Boolean(c.env.DNS_API_TOKEN),
    });
  })
  .put("/settings/certificates", vValidator("json", CertificateSettingsInput), async (c) => {
    const body = c.req.valid("json");
    const token = c.env.DNS_API_TOKEN || undefined;
    const current = await readCertificateSettings(c.env.DB);
    let zone: DnsZone | null = null;
    if (body.zone) {
      const resolved = await resolveZone(token, body.zone);
      if (typeof resolved === "string")
        return c.json({ error: resolved }, resolved === "cloudflare_unavailable" ? 502 : 400);
      zone = resolved;
    }
    await writeCertificateSettings(c.env.DB, { zone, acmeEnvironment: body.acmeEnvironment });
    const nodes = await enrolledNodeIds(c.env.DB);
    if (current.zone?.id !== zone?.id) {
      const db = getDb(c.env.DB);
      // 旧 Zone 下签发的证书、直连 DNS 同步状态与旧任务记录不再有效：清理后节点回到纯 IP 与自签证书
      await Promise.all([
        db.delete(schema.certificate).where(eq(schema.certificate.source, "acme")),
        db.update(schema.node).set({ dnsSyncedZone: null, certificateJobId: null, certificateJobAt: null }),
      ]);
      await pushDesiredState(c.env, nodes);
      const old = current.zone;
      if (old && token) {
        const labels = await db
          .select({ label: schema.node.dnsLabel })
          .from(schema.node)
          .where(isNotNull(schema.node.dnsLabel));
        c.executionCtx.waitUntil(
          Promise.allSettled(labels.map((n) => removeNodeDns(token, old, n.label!))).then(() => undefined),
        );
      }
    }
    if (zone) c.executionCtx.waitUntil(reconcileCertificates(c.env, nodes).then(() => undefined));
    return c.json({ zone: zone?.name ?? null, acmeEnvironment: body.acmeEnvironment, tokenConfigured: Boolean(token) });
  });
