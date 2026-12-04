import { isAvailable } from "@airnode/domain";
import type { DesiredState, DesiredUser } from "@airnode/protocol";
import { asc, eq, inArray, isNotNull } from "drizzle-orm";
import { XRAY_VERSION } from "./constants.ts";
import { type Db, getDb, schema } from "./db/index.ts";
import { readRoutingPolicy } from "./routing-policy.ts";
import { usageOf } from "./usage.ts";

/** 经节点组被授权使用某节点的用户（不考虑用户状态） */
async function grantedUsers(db: Db, nodeId: string) {
  return db
    .selectDistinct({
      id: schema.user.id,
      proxyCredential: schema.user.proxyCredential,
      disabled: schema.user.disabled,
      expiresAt: schema.user.expiresAt,
      quotaBytes: schema.user.quotaBytes,
    })
    .from(schema.user)
    .innerJoin(schema.userNodeGroup, eq(schema.userNodeGroup.userId, schema.user.id))
    .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
    .where(eq(schema.nodeGroupMember.nodeId, nodeId));
}

/** 由 D1 构建某个节点的完整期望状态 */
export async function buildDesiredState(d1: D1Database, nodeId: string, now = Date.now()): Promise<DesiredState> {
  const db = getDb(d1);
  const [inbounds, routing, granted] = await Promise.all([
    db
      .select()
      .from(schema.inbound)
      .where(eq(schema.inbound.nodeId, nodeId))
      .orderBy(asc(schema.inbound.sortOrder), asc(schema.inbound.createdAt)),
    readRoutingPolicy(d1),
    grantedUsers(db, nodeId),
  ]);
  const usage = await usageOf(
    d1,
    granted.map((u) => u.id),
  );
  const users: DesiredUser[] = granted
    .filter((u) =>
      isAvailable(
        {
          disabled: u.disabled,
          expiresAt: u.expiresAt?.getTime() ?? null,
          quotaBytes: u.quotaBytes,
          usageBytes: usage.get(u.id) ?? 0,
        },
        now,
      ),
    )
    .map((u) => ({ id: u.id, credential: u.proxyCredential, expiresAt: u.expiresAt?.getTime() ?? null }))
    // 稳定顺序：DO 据此判断内容是否变化并计算增量
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
    })),
    users,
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

/** 用户经节点组可达的节点（不考虑用户状态）；用于在变更前后计算受影响节点 */
export async function reachableNodeIds(d1: D1Database, userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await getDb(d1)
    .selectDistinct({ nodeId: schema.nodeGroupMember.nodeId })
    .from(schema.userNodeGroup)
    .innerJoin(schema.nodeGroupMember, eq(schema.nodeGroupMember.groupId, schema.userNodeGroup.groupId))
    .where(inArray(schema.userNodeGroup.userId, [...userIds]));
  return new Set(rows.map((r) => r.nodeId));
}

/** 节点组包含的节点 */
export async function groupNodeIds(d1: D1Database, groupId: string): Promise<string[]> {
  const rows = await getDb(d1)
    .select({ nodeId: schema.nodeGroupMember.nodeId })
    .from(schema.nodeGroupMember)
    .where(eq(schema.nodeGroupMember.groupId, groupId));
  return rows.map((r) => r.nodeId);
}
