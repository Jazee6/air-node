import { ulid } from "@airnode/domain";
import { and, eq, isNull } from "drizzle-orm";
import { acmeDirectoryUrl, readCertificateSettings } from "./certificate-settings.ts";
import { getDb, schema } from "./db/index.ts";
import { pushDesiredState } from "./desired-state.ts";
import { pushChainSourcesForTarget } from "./outbounds.ts";
import { CloudflareDns } from "./lib/cloudflare.ts";
import { certificateFingerprint, pemToDer } from "./lib/crypto.ts";
import { certificateValidity, leafPem } from "./lib/x509.ts";

const DAY_MS = 86_400_000;
/** 剩余有效期不足 30 天时续期 */
export const RENEW_BEFORE_MS = 30 * DAY_MS;
/** 签发失败后，同一节点 24 小时内不再自动重试（Let's Encrypt 对失败校验与重复证书都有限流） */
export const RETRY_AFTER_FAILURE_MS = DAY_MS;

/** 节点在 Zone 中的主机名：直连（不经代理）与经 CDN（经代理） */
export function nodeHostnames(label: string, zone: string) {
  return { direct: `${label}.${zone}`, cdn: `${label}-cdn.${zone}` };
}

export type CertificatePlan = {
  nodeId: string;
  zoneId: string;
  /** 证书包含的域名，第一个为直连主机名 */
  names: string[];
  directory: string;
};

/** 节点需要的 ACME 证书；没有 Zone、未接入、没有公网 IP 或没有 TLS 入站时为 null */
export async function certificatePlan(env: Env, nodeId: string): Promise<CertificatePlan | null> {
  const settings = await readCertificateSettings(env.DB);
  if (!settings.zone || !env.DNS_API_TOKEN) return null;
  const db = getDb(env.DB);
  const [node, inbounds] = await Promise.all([
    db
      .select({
        label: schema.node.dnsLabel,
        ipv4: schema.node.publicIpv4,
        ipv6: schema.node.publicIpv6,
        key: schema.node.agentPublicKey,
      })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get(),
    db
      .select({ security: schema.inbound.security, cdn: schema.inbound.cdn })
      .from(schema.inbound)
      .where(eq(schema.inbound.nodeId, nodeId)),
  ]);
  if (!node?.key || !node.label || (!node.ipv4 && !node.ipv6)) return null;
  const tls = inbounds.filter((i) => i.security.type === "tls");
  if (tls.length === 0) return null;
  const hosts = nodeHostnames(node.label, settings.zone.name);
  return {
    nodeId,
    zoneId: settings.zone.id,
    names: [hosts.direct, ...(tls.some((i) => i.cdn) ? [hosts.cdn] : [])],
    directory: acmeDirectoryUrl(settings.acmeEnvironment),
  };
}

type AcmeRow = typeof schema.certificate.$inferSelect;

const sameNames = (a: readonly string[] | null, b: readonly string[]) =>
  a !== null && a.length === b.length && a.every((n, i) => n === b[i]);

/** 证书缺失、域名或 CA 环境变化、或剩余有效期不足 30 天时需要签发 */
export function needsIssue(row: AcmeRow | undefined, plan: CertificatePlan, now: number): boolean {
  if (!row) return true;
  if (!sameNames(row.dnsNames, plan.names) || row.acmeDirectory !== plan.directory) return true;
  return (row.notAfter?.getTime() ?? 0) - now < RENEW_BEFORE_MS;
}

export async function acmeCertificateRow(d1: D1Database, nodeId: string): Promise<AcmeRow | undefined> {
  return getDb(d1)
    .select()
    .from(schema.certificate)
    .where(and(eq(schema.certificate.nodeId, nodeId), eq(schema.certificate.source, "acme")))
    .get();
}

/**
 * 维护节点的 DNS 记录：直连主机名不经代理；有经 CDN 的入站时，CDN 主机名经代理，否则删除。
 * 没有 Zone 时什么也不做。
 */
export async function syncNodeDns(env: Env, nodeId: string): Promise<void> {
  const settings = await readCertificateSettings(env.DB);
  if (!settings.zone || !env.DNS_API_TOKEN) return;
  const db = getDb(env.DB);
  const [node, cdn] = await Promise.all([
    db
      .select({
        label: schema.node.dnsLabel,
        ipv4: schema.node.publicIpv4,
        ipv6: schema.node.publicIpv6,
        key: schema.node.agentPublicKey,
        dnsSyncedZone: schema.node.dnsSyncedZone,
      })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get(),
    db
      .select({ id: schema.inbound.id })
      .from(schema.inbound)
      .where(and(eq(schema.inbound.nodeId, nodeId), eq(schema.inbound.cdn, true)))
      .get(),
  ]);
  if (!node?.key || !node.label) return;
  const dns = new CloudflareDns(env.DNS_API_TOKEN, settings.zone.id);
  const hosts = nodeHostnames(node.label, settings.zone.name);
  if (!node.ipv4 && !node.ipv6) {
    // 双栈公网地址均已清空：删除过时的 A/AAAA 记录并清除同步标记
    if (node.dnsSyncedZone === settings.zone.id) {
      await Promise.all([dns.removeAddress(hosts.direct), dns.removeAddress(hosts.cdn)]);
      await db.update(schema.node).set({ dnsSyncedZone: null }).where(eq(schema.node.id, nodeId));
      await pushChainSourcesForTarget(env, nodeId).catch((err) => console.error("push chain sources failed", err));
    }
    return;
  }
  const ips = { ipv4: node.ipv4, ipv6: node.ipv6 };
  await dns.setAddresses(hosts.direct, ips, false);
  if (cdn) await dns.setAddresses(hosts.cdn, ips, true);
  else await dns.removeAddress(hosts.cdn);
  if (node.dnsSyncedZone !== settings.zone.id) {
    await db.update(schema.node).set({ dnsSyncedZone: settings.zone.id }).where(eq(schema.node.id, nodeId));
    await pushChainSourcesForTarget(env, nodeId).catch((err) => console.error("push chain sources failed", err));
  }
}

/** 删除节点在 zone 中的 DNS 记录（删除节点、更换 Zone 时，尽力而为） */
export async function removeNodeDns(token: string, zone: { id: string; name: string }, label: string) {
  const dns = new CloudflareDns(token, zone.id);
  const hosts = nodeHostnames(label, zone.name);
  await Promise.all([dns.removeAddress(hosts.direct), dns.removeAddress(hosts.cdn)]);
}

export type EnsureResult = "not_needed" | "up_to_date" | "in_progress" | "backoff" | "started";

const ACTIVE = new Set(["queued", "running", "paused", "waiting", "waitingForPause"]);

/** 节点最近一次签发 Workflow 的状态；没有或已被清理时为 null */
export async function certificateJob(env: Env, jobId: string | null) {
  if (!jobId) return null;
  try {
    const status = await (await env.CERTIFICATE_WORKFLOW.get(jobId)).status();
    return { status: status.status, error: status.error?.message ?? null };
  } catch {
    return null;
  }
}

/**
 * 按需启动证书签发 Workflow。同一节点同时只运行一个实例；失败后 24 小时内不自动重试，
 * 管理员可以 force 立即重试。
 */
export async function ensureCertificate(env: Env, nodeId: string, opts: { force?: boolean; now?: number } = {}) {
  const now = opts.now ?? Date.now();
  const plan = await certificatePlan(env, nodeId);
  if (!plan) return "not_needed" satisfies EnsureResult;
  if (!opts.force && !needsIssue(await acmeCertificateRow(env.DB, nodeId), plan, now)) {
    return "up_to_date" satisfies EnsureResult;
  }
  const db = getDb(env.DB);
  const node = await db
    .select({ jobId: schema.node.certificateJobId, jobAt: schema.node.certificateJobAt })
    .from(schema.node)
    .where(eq(schema.node.id, nodeId))
    .get();
  const prevJobId = node?.jobId ?? null;
  const job = await certificateJob(env, prevJobId);
  if (job && ACTIVE.has(job.status)) return "in_progress" satisfies EnsureResult;
  if (!opts.force && job?.status === "errored" && now - (node?.jobAt?.getTime() ?? 0) < RETRY_AFTER_FAILURE_MS) {
    return "backoff" satisfies EnsureResult;
  }
  const id = `${nodeId}-${ulid(now).slice(-8)}`;
  // CAS 占位：防止 onHello 与 /agent/v1/ip 并发为同一节点启动多个签发 Workflow
  const claimed = await db
    .update(schema.node)
    .set({ certificateJobId: id, certificateJobAt: new Date(now) })
    .where(
      and(
        eq(schema.node.id, nodeId),
        prevJobId === null ? isNull(schema.node.certificateJobId) : eq(schema.node.certificateJobId, prevJobId),
      ),
    )
    .returning({ id: schema.node.id })
    .get();
  if (!claimed) return "in_progress" satisfies EnsureResult;
  try {
    await env.CERTIFICATE_WORKFLOW.create({ id, params: { nodeId } });
  } catch (err) {
    await db
      .update(schema.node)
      .set({ certificateJobId: prevJobId, certificateJobAt: node?.jobAt ?? null })
      .where(and(eq(schema.node.id, nodeId), eq(schema.node.certificateJobId, id)));
    throw err;
  }
  return "started" satisfies EnsureResult;
}

/** 维护这些节点的 DNS 记录并按需签发证书；单个节点失败不影响其他节点 */
export async function reconcileCertificates(env: Env, nodeIds: Iterable<string>, opts: { force?: boolean } = {}) {
  const results = await Promise.allSettled(
    [...new Set(nodeIds)].map(async (id) => {
      await syncNodeDns(env, id);
      return ensureCertificate(env, id, opts);
    }),
  );
  for (const r of results) if (r.status === "rejected") console.error("reconcile certificate failed", r.reason);
  return results;
}

/**
 * 保存签发的证书并下发给节点。订阅要等节点确认应用后（deployedAt）才切换到这张证书；
 * 续期时域名与 CA 环境不变，保留 deployedAt。
 */
export async function saveAcmeCertificate(env: Env, plan: CertificatePlan, chain: string) {
  // 再次核对当前 DNS Zone 与 CA 环境：若签发期间管理员切换或移除了 Zone，放弃写入旧证书
  const current = await readCertificateSettings(env.DB);
  if (current.zone?.id !== plan.zoneId || acmeDirectoryUrl(current.acmeEnvironment) !== plan.directory) return;
  const leaf = leafPem(chain);
  const der = leaf ? pemToDer(leaf) : null;
  const fingerprint = leaf ? await certificateFingerprint(leaf) : null;
  if (!leaf || !der || !fingerprint) throw new Error("invalid certificate chain");
  const { notAfter } = certificateValidity(der);
  const existing = await acmeCertificateRow(env.DB, plan.nodeId);
  // 节点可能已在签发期间被删除
  const nodeExists = await getDb(env.DB)
    .select({ id: schema.node.id })
    .from(schema.node)
    .where(eq(schema.node.id, plan.nodeId))
    .get();
  if (!nodeExists) return;
  // 同一张证书（重复保存）或续期（域名与 CA 环境不变）时保留生效时刻
  const keepDeployed =
    existing &&
    (existing.certPem === chain ||
      (sameNames(existing.dnsNames, plan.names) && existing.acmeDirectory === plan.directory));
  const values = {
    hostname: plan.names[0]!,
    certPem: chain,
    fingerprintSha256: fingerprint,
    notAfter,
    dnsNames: plan.names,
    acmeDirectory: plan.directory,
    deployedAt: keepDeployed ? existing.deployedAt : null,
    updatedAt: new Date(),
  };
  await getDb(env.DB)
    .insert(schema.certificate)
    .values({ id: ulid(), nodeId: plan.nodeId, source: "acme", ...values })
    .onConflictDoUpdate({ target: [schema.certificate.nodeId, schema.certificate.source], set: values });
  await pushDesiredState(env, [plan.nodeId]);
}
