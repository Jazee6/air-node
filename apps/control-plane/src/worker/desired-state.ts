import type { DesiredState } from "@airnode/protocol";
import { asc, eq, isNotNull } from "drizzle-orm";
import { XRAY_VERSION } from "./constants.ts";
import { getDb, schema } from "./db/index.ts";
import { readRoutingPolicy } from "./routing-policy.ts";

/** 由 D1 构建某个节点的完整期望状态 */
export async function buildDesiredState(d1: D1Database, nodeId: string): Promise<DesiredState> {
  const [inbounds, routing] = await Promise.all([
    getDb(d1)
      .select()
      .from(schema.inbound)
      .where(eq(schema.inbound.nodeId, nodeId))
      .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
    readRoutingPolicy(d1),
  ]);
  return {
    xrayVersion: XRAY_VERSION,
    routing,
    inbounds: inbounds.map((i) => ({
      tag: i.id,
      protocol: i.protocol,
      port: i.port,
      transport: i.transport,
      security: {
        type: "reality" as const,
        target: i.security.target,
        serverNames: i.security.serverNames,
        privateKey: i.security.privateKey,
        shortIds: i.security.shortIds,
      },
      flow: i.flow,
      ...(i.testCredential ? { testCredential: i.testCredential } : {}),
    })),
    users: [],
  };
}

export function nodeConnection(env: Env, nodeId: string) {
  return env.NODE_CONNECTION.get(env.NODE_CONNECTION.idFromName(nodeId));
}

/** 期望状态变化后通知节点的 DO；DO 只在内容变化时递增 revision */
export async function pushDesiredState(env: Env, nodeIds: Iterable<string>) {
  const results = await Promise.allSettled([...new Set(nodeIds)].map((id) => nodeConnection(env, id).push(id)));
  for (const r of results) if (r.status === "rejected") console.error("push desired state failed", r.reason);
}

/** 所有已接入的节点 */
export async function enrolledNodeIds(d1: D1Database): Promise<string[]> {
  const rows = await getDb(d1)
    .select({ id: schema.node.id })
    .from(schema.node)
    .where(isNotNull(schema.node.agentPublicKey));
  return rows.map((r) => r.id);
}
