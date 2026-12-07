import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { readAcmeAccount, saveAcmeAccountIfAbsent } from "./certificate-settings.ts";
import { type CertificatePlan, certificatePlan, saveAcmeCertificate, syncNodeDns } from "./certificates.ts";
import { nodeConnection } from "./desired-state.ts";
import { AcmeClient, AcmeError, generateAccountKey, pemBlock } from "./lib/acme.ts";
import { CloudflareDns } from "./lib/cloudflare.ts";
import { publishEvents } from "./notifications.ts";

export type CertificateParams = { nodeId: string };

const RETRY = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
/** 等待 CA 完成校验 / 签发：每 5 秒查询一次，最多约 2 分钟 */
const POLL = { retries: { limit: 24, delay: "5 seconds", backoff: "constant" }, timeout: "1 minute" } as const;
/** 等待 Agent 生成 CSR：节点可能短暂离线 */
const CSR = { retries: { limit: 6, delay: "30 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

type Challenge = { name: string; url: string; recordId: string };

/** ACME 的 4xx 错误（除 badNonce、限流外）重试也不会成功 */
function fatal(error: unknown): never {
  if (error instanceof AcmeError && error.status >= 400 && error.status < 500 && error.status !== 429) {
    throw new NonRetryableError(error.message, "AcmeError");
  }
  throw error;
}

/**
 * ACME DNS-01 证书签发（ADR-0002，architecture §7.6）。
 * 每个 step 只依赖之前 step 的返回值，可安全重试：订单、授权与 TXT 记录的 ID 都保存在 step 结果中。
 * 账户私钥保存在 D1，不出现在 step 结果里。
 */
export class CertificateWorkflow extends WorkflowEntrypoint<Env, CertificateParams> {
  private async client(directory: string): Promise<AcmeClient> {
    const account = await readAcmeAccount(this.env.DB, directory);
    if (!account) throw new Error("acme account missing");
    return new AcmeClient(directory, account.jwk, account.kid);
  }

  private dns(plan: CertificatePlan): CloudflareDns {
    if (!this.env.DNS_API_TOKEN) throw new NonRetryableError("DNS_API_TOKEN is not configured");
    return new CloudflareDns(this.env.DNS_API_TOKEN, plan.zoneId);
  }

  override async run(event: WorkflowEvent<CertificateParams>, step: WorkflowStep): Promise<string | null> {
    const { nodeId } = event.payload;
    try {
      return await this.issue(nodeId, step);
    } catch (error) {
      // 重试用尽或不可重试：记录“证书签发失败”，按管理员的选择发出通知
      const message = error instanceof Error ? error.message : String(error);
      await step.do("report failure", RETRY, () =>
        publishEvents(this.env, [{ type: "certificate.failed", payload: { nodeId, error: message.slice(0, 500) } }]),
      );
      throw error;
    }
  }

  private async issue(nodeId: string, step: WorkflowStep): Promise<string | null> {
    const plan = await step.do("plan", () => certificatePlan(this.env, nodeId));
    if (!plan) return null;

    await step.do("dns records", RETRY, () => syncNodeDns(this.env, nodeId));

    await step.do("account", RETRY, async () => {
      if (await readAcmeAccount(this.env.DB, plan.directory)) return;
      const jwk = await generateAccountKey();
      const kid = await new AcmeClient(plan.directory, jwk).register().catch(fatal);
      await saveAcmeAccountIfAbsent(this.env.DB, plan.directory, { jwk, kid });
    });

    // 私钥由 Agent 生成并只保存在节点上；每次重试生成的私钥互不覆盖
    const csr = await step.do("csr", CSR, async () => {
      const pem = await nodeConnection(this.env, nodeId).requestCsr(plan.names);
      if (!pem) throw new Error("node did not answer the CSR request (offline or Agent too old)");
      return pem;
    });

    const order = await step.do("order", RETRY, async () => {
      const { url, order } = await (await this.client(plan.directory)).newOrder(plan.names).catch(fatal);
      return { url, authorizations: order.authorizations, finalize: order.finalize };
    });

    const challenges = await step.do("challenges", RETRY, async () => {
      const client = await this.client(plan.directory);
      const dns = this.dns(plan);
      const out: Challenge[] = [];
      try {
        for (const authzUrl of order.authorizations) {
          const authz = await client.authorization(authzUrl).catch(fatal);
          if (authz.status === "valid") continue;
          const challenge = authz.challenges.find((c) => c.type === "dns-01");
          if (!challenge) throw new NonRetryableError(`no dns-01 challenge for ${authz.identifier.value}`);
          const name = `_acme-challenge.${authz.identifier.value}`;
          const content = await client.dns01Value(challenge.token);
          // 重试时复用已创建的记录
          const existing = (await dns.list(name, "TXT")).find((r) => r.content.replace(/"/g, "") === content);
          const record = existing ?? (await dns.create({ type: "TXT", name, content }));
          out.push({ name, url: challenge.url, recordId: record.id });
        }
        return out;
      } catch (err) {
        // 多域名半失败时尽力清理已写入的 TXT 记录，避免残留
        await Promise.allSettled(out.map((c) => dns.delete(c.recordId)));
        throw err;
      }
    });

    try {
      if (challenges.length > 0) {
        // Cloudflare 的权威 DNS 通常几秒内生效
        await step.sleep("dns propagation", "60 seconds");
        await step.do("respond", RETRY, async () => {
          const client = await this.client(plan.directory);
          for (const c of challenges) await client.respond(c.url).catch(fatal);
        });
        await step.do("validation", POLL, async () => {
          const client = await this.client(plan.directory);
          for (const url of order.authorizations) {
            const authz = await client.authorization(url).catch(fatal);
            if (authz.status === "valid") continue;
            if (authz.status === "pending") throw new Error(`${authz.identifier.value} is still pending`);
            const detail = authz.challenges.find((c) => c.type === "dns-01")?.error?.detail ?? authz.status;
            throw new NonRetryableError(`validation of ${authz.identifier.value} failed: ${detail}`);
          }
        });
      }

      await step.do("finalize", RETRY, async () => {
        const client = await this.client(plan.directory);
        const current = await client.order(order.url).catch(fatal);
        if (current.status !== "ready") return current.status;
        const der = pemBlock(csr, "CERTIFICATE REQUEST");
        if (!der) throw new NonRetryableError("invalid CSR from node");
        return (await client.finalize(order.finalize, der).catch(fatal)).status;
      });

      const chain = await step.do("download", POLL, async () => {
        const client = await this.client(plan.directory);
        const current = await client.order(order.url).catch(fatal);
        if (current.status === "invalid") throw new NonRetryableError(current.error?.detail ?? "order is invalid");
        if (current.status !== "valid" || !current.certificate) throw new Error(`order is ${current.status}`);
        return client.certificate(current.certificate).catch(fatal);
      });

      await step.do("save", RETRY, () => saveAcmeCertificate(this.env, plan, chain));
      return plan.names.join(",");
    } finally {
      if (challenges.length > 0) {
        await step.do("cleanup", RETRY, async () => {
          const dns = this.dns(plan);
          await Promise.all(challenges.map((c) => dns.delete(c.recordId)));
        });
      }
    }
  }
}
