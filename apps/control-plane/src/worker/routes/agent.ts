import { EnrollRequest, HEADER_NODE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signingPayload } from "@airnode/protocol";
import { and, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { reconcileCertificates, syncNodeDns } from "../certificates.ts";
import { SIGNATURE_WINDOW_SECONDS } from "../constants.ts";
import { getDb, schema } from "../db/index.ts";
import { nodeConnection } from "../desired-state.ts";
import { pushChainSourcesForTarget } from "../outbounds.ts";
import { sha256Hex, verifyEd25519 } from "../lib/crypto.ts";
import { parseClientIp } from "../lib/ip.ts";
import { vValidator } from "../lib/validator.ts";
import { HEADER_CLIENT_IP } from "../node-connection.ts";
import type { AppEnv } from "../types.ts";
import { TUNING_OFF, TUNING_ON } from "../../shared/tuning.ts";

const IpFamilyParam = v.object({ family: v.picklist(["ipv4", "ipv6"]) });

/** 校验 Agent 请求的 Ed25519 签名（architecture §6.2）；成功返回 nodeId */
export async function verifyAgentRequest(d1: D1Database, req: Request, now = Date.now()): Promise<string | null> {
  const nodeId = req.headers.get(HEADER_NODE);
  const timestamp = Number(req.headers.get(HEADER_TIMESTAMP));
  const signature = req.headers.get(HEADER_SIGNATURE);
  if (!nodeId || !signature || !Number.isInteger(timestamp)) return null;
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_WINDOW_SECONDS) return null;
  const node = await getDb(d1)
    .select({ publicKey: schema.node.agentPublicKey })
    .from(schema.node)
    .where(eq(schema.node.id, nodeId))
    .get();
  if (!node?.publicKey) return null;
  const path = new URL(req.url).pathname;
  const ok = await verifyEd25519(node.publicKey, signature, signingPayload(nodeId, timestamp, path));
  return ok ? nodeId : null;
}

export const agentRoutes = new Hono<AppEnv>()
  .post("/v1/enroll", vValidator("json", EnrollRequest), async (c) => {
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const now = new Date();
    // 单条语句原子地消费令牌：并发重复使用时只有一个成功
    const consumed = await db
      .update(schema.enrollmentToken)
      .set({ usedAt: now })
      .where(
        and(
          eq(schema.enrollmentToken.tokenHash, await sha256Hex(body.token)),
          isNull(schema.enrollmentToken.usedAt),
          gt(schema.enrollmentToken.expiresAt, now),
        ),
      )
      .returning({ nodeId: schema.enrollmentToken.nodeId })
      .get();
    if (!consumed) return c.json({ error: "invalid_token" }, 401);

    // 原子更新节点并清理旧证书与旧签发任务（避免重装后继承 24 小时签发失败退避）
    await db.batch([
      db
        .update(schema.node)
        .set({
          agentPublicKey: body.publicKey,
          enrolledAt: now,
          hostname: body.hostname,
          os: body.os,
          arch: body.arch,
          // 调优开关以安装时的选择为初始值（--no-tune 为 false），之后只由管理界面修改
          tuning: body.tuning ? TUNING_ON : TUNING_OFF,
          activeHops: [],
          // 重新接入可能是迁移或重装到新 VPS：清空旧的双栈地址、DNS 同步状态与签发任务记录
          publicIpv4: null,
          publicIpv6: null,
          dnsSyncedZone: null,
          certificateJobId: null,
          certificateJobAt: null,
        })
        .where(eq(schema.node.id, consumed.nodeId)),
      db.delete(schema.certificate).where(eq(schema.certificate.nodeId, consumed.nodeId)),
    ]);
    // 断开用旧密钥建立的连接
    await nodeConnection(c.env, consumed.nodeId).disconnect();
    return c.json({ nodeId: consumed.nodeId });
  })
  .get("/v1/connect", async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "upgrade_required" }, 426);
    const nodeId = await verifyAgentRequest(c.env.DB, c.req.raw);
    if (!nodeId) return c.json({ error: "unauthorized" }, 401);
    const headers = new Headers(c.req.raw.headers);
    headers.set(HEADER_NODE, nodeId);
    headers.set(HEADER_CLIENT_IP, c.req.header("cf-connecting-ip") ?? "");
    return nodeConnection(c.env, nodeId).fetch(new Request(c.req.raw, { headers }));
  })
  /**
   * 双栈公网地址验真上报（ADR-0010）：Agent 分别经 tcp4 / tcp6 调用，控制面只采信 Cloudflare 注入的
   * cf-connecting-ip，绝不信任节点在消息体里自报的 IP。变化时同步 DNS 与证书。
   */
  .post("/v1/ip", async (c) => {
    const nodeId = await verifyAgentRequest(c.env.DB, c.req.raw);
    if (!nodeId) return c.json({ error: "unauthorized" }, 401);
    const parsed = parseClientIp(c.req.header("cf-connecting-ip"));
    if (!parsed) return c.json({ error: "client_ip_unavailable" }, 400);
    const db = getDb(c.env.DB);
    const node = await db
      .select({ ipv4: schema.node.publicIpv4, ipv6: schema.node.publicIpv6 })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get();
    if (!node) return c.json({ error: "unauthorized" }, 401);
    const prev = parsed.family === "ipv4" ? node.ipv4 : node.ipv6;
    const changed = prev !== parsed.ip;
    if (changed) {
      await db
        .update(schema.node)
        .set(parsed.family === "ipv4" ? { publicIpv4: parsed.ip } : { publicIpv6: parsed.ip })
        .where(eq(schema.node.id, nodeId));
      c.executionCtx.waitUntil(
        Promise.all([
          reconcileCertificates(c.env, [nodeId]),
          pushChainSourcesForTarget(c.env, nodeId).catch((err) => console.error("push chain sources failed", err)),
        ]),
      );
    }
    return c.json({ family: parsed.family, ip: parsed.ip, changed });
  })
  /**
   * 清理已不可达的协议族地址（ADR-0010）：禁止通过同一协议族的连接来清空自身，避免误清。
   */
  .delete("/v1/ip/:family", vValidator("param", IpFamilyParam), async (c) => {
    const nodeId = await verifyAgentRequest(c.env.DB, c.req.raw);
    if (!nodeId) return c.json({ error: "unauthorized" }, 401);
    const { family } = c.req.valid("param");
    const caller = parseClientIp(c.req.header("cf-connecting-ip"));
    if (!caller) return c.json({ error: "client_ip_unavailable" }, 400);
    if (caller.family === family) return c.json({ error: "family_in_use" }, 409);
    const db = getDb(c.env.DB);
    const node = await db
      .select({ ipv4: schema.node.publicIpv4, ipv6: schema.node.publicIpv6 })
      .from(schema.node)
      .where(eq(schema.node.id, nodeId))
      .get();
    if (!node) return c.json({ error: "unauthorized" }, 401);
    const prev = family === "ipv4" ? node.ipv4 : node.ipv6;
    const cleared = prev !== null;
    if (cleared) {
      await db
        .update(schema.node)
        .set(family === "ipv4" ? { publicIpv4: null } : { publicIpv6: null })
        .where(eq(schema.node.id, nodeId));
      c.executionCtx.waitUntil(
        Promise.all([
          syncNodeDns(c.env, nodeId).catch((err) => console.error("sync dns failed", err)),
          pushChainSourcesForTarget(c.env, nodeId).catch((err) => console.error("push chain sources failed", err)),
        ]),
      );
    }
    return c.json({ family, cleared });
  });
