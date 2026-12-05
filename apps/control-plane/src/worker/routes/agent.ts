import { EnrollRequest, HEADER_NODE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signingPayload } from "@airnode/protocol";
import { and, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { SIGNATURE_WINDOW_SECONDS } from "../constants.ts";
import { getDb, schema } from "../db/index.ts";
import { nodeConnection } from "../desired-state.ts";
import { sha256Hex, verifyEd25519 } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import { HEADER_CLIENT_IP } from "../node-connection.ts";
import type { AppEnv } from "../types.ts";
import { TUNING_OFF, TUNING_ON } from "../../shared/tuning.ts";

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

    await db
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
      })
      .where(eq(schema.node.id, consumed.nodeId));
    // 重新接入（例如节点重装）：节点上的证书私钥已不存在，删除旧证书；新的 Agent 会上报自签证书，
    // 控制面随后重新签发
    await db.delete(schema.certificate).where(eq(schema.certificate.nodeId, consumed.nodeId));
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
  });
