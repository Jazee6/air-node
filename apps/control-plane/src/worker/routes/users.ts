import { currentPeriod, ulid, userStatus } from "@airnode/domain";
import { asc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { NodeGroupInput, UserInput } from "../../shared/users.ts";
import { type Db, getDb, schema } from "../db/index.ts";
import { groupNodeIds, pushDesiredState, reachableNodeIds } from "../desired-state.ts";
import { randomToken } from "../lib/crypto.ts";
import { vValidator } from "../lib/validator.ts";
import { readSettings } from "../settings.ts";
import type { AppEnv } from "../types.ts";
import { usageOf } from "../usage.ts";

const IdParam = v.object({ id: v.pipe(v.string(), v.minLength(1)) });

type UserRow = typeof schema.user.$inferSelect;

/** 订阅令牌：128 位随机数（architecture §8） */
export const newSubscriptionToken = () => randomToken(16);

export function presentUser(
  u: UserRow,
  extra: { usageBytes: number; groupIds: string[]; timezone: string; now: number },
) {
  const expiresAt = u.expiresAt?.getTime() ?? null;
  const status = userStatus(
    { disabled: u.disabled, expiresAt, quotaBytes: u.quotaBytes, usageBytes: extra.usageBytes },
    extra.now,
  );
  const period = currentPeriod(u.resetCycle, u.periodAnchor.getTime(), extra.now, extra.timezone);
  const { proxyCredential: _secret, ...rest } = u;
  return { ...rest, status, usageBytes: extra.usageBytes, groupIds: extra.groupIds, period };
}

async function groupsOf(db: Db, userIds: string[]) {
  const map = new Map<string, string[]>(userIds.map((id) => [id, []]));
  if (userIds.length === 0) return map;
  const rows = await db.select().from(schema.userNodeGroup).where(inArray(schema.userNodeGroup.userId, userIds));
  for (const r of rows) map.get(r.userId)?.push(r.groupId);
  return map;
}

/** 只保留存在的节点组 */
async function existingGroupIds(db: Db, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: schema.nodeGroup.id })
    .from(schema.nodeGroup)
    .where(inArray(schema.nodeGroup.id, [...new Set(ids)]));
  return rows.map((r) => r.id);
}

async function existingNodeIds(db: Db, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: schema.node.id })
    .from(schema.node)
    .where(inArray(schema.node.id, [...new Set(ids)]));
  return rows.map((r) => r.id);
}

function userValues(body: UserInput) {
  return {
    name: body.name,
    quotaBytes: body.quotaBytes,
    resetCycle: body.resetCycle,
    expiresAt: body.expiresAt === null ? null : new Date(body.expiresAt),
    disabled: body.disabled,
    note: body.note,
  };
}

const union = (...sets: Iterable<string>[]) => new Set(sets.flatMap((s) => [...s]));

export const userRoutes = new Hono<AppEnv>()
  // ---- 用户 ----
  .get("/users", async (c) => {
    const db = getDb(c.env.DB);
    const [users, settings] = await Promise.all([
      db.select().from(schema.user).orderBy(asc(schema.user.createdAt)),
      readSettings(c.env.DB),
    ]);
    const ids = users.map((u) => u.id);
    const [usage, groups] = await Promise.all([usageOf(c.env.DB, ids), groupsOf(db, ids)]);
    const now = Date.now();
    return c.json(
      users.map((u) =>
        presentUser(u, {
          usageBytes: usage.get(u.id) ?? 0,
          groupIds: groups.get(u.id) ?? [],
          timezone: settings.timezone,
          now,
        }),
      ),
    );
  })
  .post("/users", vValidator("json", UserInput), async (c) => {
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const id = ulid();
    const groupIds = await existingGroupIds(db, body.groupIds);
    await db.batch([
      db.insert(schema.user).values({
        id,
        ...userValues(body),
        subscriptionToken: newSubscriptionToken(),
        proxyCredential: crypto.randomUUID(),
        periodAnchor: new Date(),
      }),
      ...groupIds.map((groupId) => db.insert(schema.userNodeGroup).values({ userId: id, groupId })),
    ]);
    await pushDesiredState(c.env, await reachableNodeIds(c.env.DB, [id]));
    return c.json({ id }, 201);
  })
  .get("/users/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const db = getDb(c.env.DB);
    const u = await db.select().from(schema.user).where(eq(schema.user.id, id)).get();
    if (!u) return c.json({ error: "not_found" }, 404);
    const [usage, groups, settings] = await Promise.all([
      usageOf(c.env.DB, [id]),
      groupsOf(db, [id]),
      readSettings(c.env.DB),
    ]);
    return c.json(
      presentUser(u, {
        usageBytes: usage.get(id) ?? 0,
        groupIds: groups.get(id) ?? [],
        timezone: settings.timezone,
        now: Date.now(),
      }),
    );
  })
  .put("/users/:id", vValidator("param", IdParam), vValidator("json", UserInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    // 受影响节点 = 变更前可达 ∪ 变更后可达
    const before = await reachableNodeIds(c.env.DB, [id]);
    const groupIds = await existingGroupIds(db, body.groupIds);
    await db.batch([
      db.update(schema.user).set(userValues(body)).where(eq(schema.user.id, id)),
      db.delete(schema.userNodeGroup).where(eq(schema.userNodeGroup.userId, id)),
      ...groupIds.map((groupId) => db.insert(schema.userNodeGroup).values({ userId: id, groupId })),
    ]);
    const after = await reachableNodeIds(c.env.DB, [id]);
    await pushDesiredState(c.env, union(before, after));
    return c.json({ ok: true as const });
  })
  .delete("/users/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await reachableNodeIds(c.env.DB, [id]);
    const deleted = await getDb(c.env.DB)
      .delete(schema.user)
      .where(eq(schema.user.id, id))
      .returning({ id: schema.user.id })
      .get();
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, before);
    return c.json({ ok: true as const });
  })
  /** 重置订阅令牌：同时轮换代理凭据，旧订阅与已导入的旧配置立即失效（architecture §7.5） */
  .post("/users/:id/reset-token", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const subscriptionToken = newSubscriptionToken();
    const updated = await getDb(c.env.DB)
      .update(schema.user)
      .set({ subscriptionToken, proxyCredential: crypto.randomUUID() })
      .where(eq(schema.user.id, id))
      .returning({ id: schema.user.id })
      .get();
    if (!updated) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, await reachableNodeIds(c.env.DB, [id]));
    return c.json({ subscriptionToken });
  })
  // ---- 节点组 ----
  .get("/node-groups", async (c) => {
    const db = getDb(c.env.DB);
    const [groups, members, grants] = await Promise.all([
      db.select().from(schema.nodeGroup).orderBy(asc(schema.nodeGroup.createdAt)),
      db.select().from(schema.nodeGroupMember),
      db.select({ groupId: schema.userNodeGroup.groupId }).from(schema.userNodeGroup),
    ]);
    return c.json(
      groups.map((g) => ({
        ...g,
        nodeIds: members.filter((m) => m.groupId === g.id).map((m) => m.nodeId),
        userCount: grants.filter((x) => x.groupId === g.id).length,
      })),
    );
  })
  .post("/node-groups", vValidator("json", NodeGroupInput), async (c) => {
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const id = ulid();
    const nodeIds = await existingNodeIds(db, body.nodeIds);
    await db.batch([
      db.insert(schema.nodeGroup).values({ id, name: body.name }),
      ...nodeIds.map((nodeId) => db.insert(schema.nodeGroupMember).values({ groupId: id, nodeId })),
    ]);
    // 新组还没有授权给任何用户，无需推送
    return c.json({ id }, 201);
  })
  .put("/node-groups/:id", vValidator("param", IdParam), vValidator("json", NodeGroupInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db
      .select({ id: schema.nodeGroup.id })
      .from(schema.nodeGroup)
      .where(eq(schema.nodeGroup.id, id))
      .get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    const before = await groupNodeIds(c.env.DB, id);
    const nodeIds = await existingNodeIds(db, body.nodeIds);
    await db.batch([
      db.update(schema.nodeGroup).set({ name: body.name }).where(eq(schema.nodeGroup.id, id)),
      db.delete(schema.nodeGroupMember).where(eq(schema.nodeGroupMember.groupId, id)),
      ...nodeIds.map((nodeId) => db.insert(schema.nodeGroupMember).values({ groupId: id, nodeId })),
    ]);
    await pushDesiredState(c.env, union(before, nodeIds));
    return c.json({ ok: true as const });
  })
  .delete("/node-groups/:id", vValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await groupNodeIds(c.env.DB, id);
    const deleted = await getDb(c.env.DB)
      .delete(schema.nodeGroup)
      .where(eq(schema.nodeGroup.id, id))
      .returning({ id: schema.nodeGroup.id })
      .get();
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await pushDesiredState(c.env, before);
    return c.json({ ok: true as const });
  });
