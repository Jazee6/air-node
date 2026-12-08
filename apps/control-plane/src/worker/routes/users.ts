import { currentPeriod, ulid, userStatus } from "@airnode/domain";
import { asc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { NodeGroupInput, UserInput } from "../../shared/users.ts";
import { type Db, getDb, schema } from "../db/index.ts";
import { groupNodeIds, pushDesiredState, reachableNodeIds } from "../desired-state.ts";
import { randomToken } from "../lib/crypto.ts";
import { availabilityEvent, writeEvents } from "../events.ts";
import { vValidator } from "../lib/validator.ts";
import { readSettings } from "../settings.ts";
import type { AppEnv } from "../types.ts";
import { chunks, usageOf } from "../usage.ts";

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

async function groupsOf(db: Db, userIds?: string[]) {
  if (userIds && userIds.length === 0) return new Map<string, string[]>();
  const rows = userIds
    ? (
        await Promise.all(
          chunks([...new Set(userIds)], 90).map((part) =>
            db.select().from(schema.userNodeGroup).where(inArray(schema.userNodeGroup.userId, part)),
          ),
        )
      ).flat()
    : await db.select().from(schema.userNodeGroup);
  const map = new Map<string, string[]>(userIds?.map((id) => [id, []]));
  for (const r of rows) {
    const list = map.get(r.userId);
    if (list) list.push(r.groupId);
    else map.set(r.userId, [r.groupId]);
  }
  return map;
}

/** 只保留存在的节点组 */
async function existingGroupIds(db: Db, ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = (
    await Promise.all(
      chunks(unique, 90).map((part) =>
        db.select({ id: schema.nodeGroup.id }).from(schema.nodeGroup).where(inArray(schema.nodeGroup.id, part)),
      ),
    )
  ).flat();
  return rows.map((r) => r.id);
}

async function existingNodeIds(db: Db, ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = (
    await Promise.all(
      chunks(unique, 90).map((part) =>
        db.select({ id: schema.node.id }).from(schema.node).where(inArray(schema.node.id, part)),
      ),
    )
  ).flat();
  return rows.map((r) => r.id);
}

function userValues(body: UserInput) {
  return {
    name: body.name,
    quotaBytes: body.quotaBytes,
    resetCycle: body.resetCycle,
    expiresAt: body.expiresAt === null ? null : new Date(body.expiresAt),
    maxOnlineIps: body.maxOnlineIps,
    disabled: body.disabled,
    note: body.note,
  };
}

/** 用户当前的状态（用于判断编辑前后可用性是否变化） */
async function statusOf(d1: D1Database, u: UserRow, now = Date.now()) {
  const settings = await readSettings(d1);
  const usage = await usageOf(d1, [u], settings.timezone, now);
  return userStatus(
    {
      disabled: u.disabled,
      expiresAt: u.expiresAt?.getTime() ?? null,
      quotaBytes: u.quotaBytes,
      usageBytes: usage.get(u.id) ?? 0,
    },
    now,
  );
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
    const now = Date.now();
    const [usage, groups] = await Promise.all([usageOf(c.env.DB, users, settings.timezone, now), groupsOf(db)]);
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
    const [groups, settings] = await Promise.all([groupsOf(db, [id]), readSettings(c.env.DB)]);
    const now = Date.now();
    const usage = await usageOf(c.env.DB, [u], settings.timezone, now);
    return c.json(
      presentUser(u, {
        usageBytes: usage.get(id) ?? 0,
        groupIds: groups.get(id) ?? [],
        timezone: settings.timezone,
        now,
      }),
    );
  })
  .put("/users/:id", vValidator("param", IdParam), vValidator("json", UserInput), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb(c.env.DB);
    const existing = await db.select().from(schema.user).where(eq(schema.user.id, id)).get();
    if (!existing) return c.json({ error: "not_found" }, 404);
    const before = await statusOf(c.env.DB, existing);
    // 受影响节点 = 变更前可达 ∪ 变更后可达
    const nodesBefore = await reachableNodeIds(c.env.DB, [id]);
    const groupIds = await existingGroupIds(db, body.groupIds);
    await db.batch([
      db.update(schema.user).set(userValues(body)).where(eq(schema.user.id, id)),
      db.delete(schema.userNodeGroup).where(eq(schema.userNodeGroup.userId, id)),
      ...groupIds.map((groupId) => db.insert(schema.userNodeGroup).values({ userId: id, groupId })),
    ]);
    const nodesAfter = await reachableNodeIds(c.env.DB, [id]);
    const after = await statusOf(c.env.DB, { ...existing, ...userValues(body) });
    const event = availabilityEvent(id, before, after);
    await Promise.all([
      pushDesiredState(c.env, union(nodesBefore, nodesAfter)),
      writeEvents(c.env.DB, event ? [event] : []),
    ]);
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
    const db = getDb(c.env.DB);
    await Promise.all([
      pushDesiredState(c.env, before),
      db.batch([
        db.delete(schema.usagePeriod).where(eq(schema.usagePeriod.userId, id)),
        db.delete(schema.usageHourly).where(eq(schema.usageHourly.userId, id)),
        db.delete(schema.usageDaily).where(eq(schema.usageDaily.userId, id)),
      ]),
    ]);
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
