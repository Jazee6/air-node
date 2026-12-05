import { beforeAll, describe, expect, it } from "vitest";
import { diffUsers } from "../src/worker/desired-diff.ts";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const baseState = {
  xrayVersion: "v26.11.9",
  routing: { blockPrivate: true, blockBittorrent: false },
  inbounds: [],
  users: [
    { id: "a", credential: "1", expiresAt: null, periodStart: 0, flushThreshold: null },
    { id: "b", credential: "2", expiresAt: null, periodStart: 0, flushThreshold: null },
  ],
};

describe("diffUsers", () => {
  it("只有用户变化时返回增量", () => {
    expect(
      diffUsers(baseState, {
        ...baseState,
        users: [
          { id: "b", credential: "3", expiresAt: null, periodStart: 0, flushThreshold: null },
          { id: "c", credential: "4", expiresAt: 5, periodStart: 0, flushThreshold: null },
        ],
      }),
    ).toEqual([
      { op: "remove_user", userId: "a" },
      { op: "upsert_user", user: { id: "b", credential: "3", expiresAt: null, periodStart: 0, flushThreshold: null } },
      { op: "upsert_user", user: { id: "c", credential: "4", expiresAt: 5, periodStart: 0, flushThreshold: null } },
    ]);
  });

  it("内容相同返回空数组", () => {
    expect(diffUsers(baseState, structuredClone(baseState))).toEqual([]);
  });

  it("其他字段变化时返回 null（需要全量）", () => {
    expect(diffUsers(baseState, { ...baseState, routing: { blockPrivate: false, blockBittorrent: false } })).toBeNull();
  });
});

const userBody = (groupIds: string[], extra: Record<string, unknown> = {}) => ({
  name: "Alice",
  quotaBytes: 10 * 1024 ** 3,
  resetCycle: { type: "monthly", day: 1 },
  expiresAt: null,
  disabled: false,
  note: "",
  groupIds,
  ...extra,
});

describe("用户、节点组与变更传播", () => {
  let cookie = "";
  beforeAll(async () => {
    cookie = await setupAdmin();
  });

  it("授权 → 下发 patch；禁用、到期、移除授权 → 移除；重置令牌 → 轮换凭据", async () => {
    const { agent, ws, box, first } = await connectedNode(cookie, "Tokyo");
    expect(first).toMatchObject({ type: "desired_state", revision: 1, state: { users: [] } });
    ws.send(JSON.stringify({ type: "ack", id: "a1", revision: 1, ok: true, errors: [] }));

    // 新建节点组：还没有用户，无推送
    const group = (await (
      await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "Asia", nodeIds: [agent.nodeId] } })
    ).json()) as any;

    // 新建用户并授权
    const created = await call("/api/admin/users", { method: "POST", cookie, body: userBody([group.id]) });
    expect(created.status).toBe(201);
    const { id: userId } = (await created.json()) as any;
    const p1 = await box.next();
    expect(p1).toMatchObject({ type: "patch", baseRevision: 1, revision: 2 });
    expect(p1.ops).toHaveLength(1);
    expect(p1.ops[0]).toMatchObject({
      op: "upsert_user",
      user: { id: userId, expiresAt: null, periodStart: expect.any(Number), flushThreshold: 5 * 1024 ** 3 },
    });
    const credential = p1.ops[0].user.credential;
    expect(credential).toMatch(/^[0-9a-f-]{36}$/);

    const detail = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(detail).toMatchObject({ status: "active", usageBytes: 0, groupIds: [group.id] });
    expect(detail.subscriptionToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(detail).not.toHaveProperty("proxyCredential");

    // 禁用 → 移除
    await call(`/api/admin/users/${userId}`, { method: "PUT", cookie, body: userBody([group.id], { disabled: true }) });
    expect(await box.next()).toMatchObject({
      type: "patch",
      baseRevision: 2,
      revision: 3,
      ops: [{ op: "remove_user", userId }],
    });

    // 已到期 → 仍然不下发；续期 → 恢复
    await call(`/api/admin/users/${userId}`, {
      method: "PUT",
      cookie,
      body: userBody([group.id], { expiresAt: Date.now() - 1000 }),
    });
    const future = Date.now() + 86_400_000;
    await call(`/api/admin/users/${userId}`, {
      method: "PUT",
      cookie,
      body: userBody([group.id], { expiresAt: future }),
    });
    expect(await box.next()).toMatchObject({
      revision: 4,
      ops: [{ op: "upsert_user", user: { id: userId, credential, expiresAt: future } }],
    });

    // 重置订阅令牌：同时轮换代理凭据
    const reset = (await (
      await call(`/api/admin/users/${userId}/reset-token`, { method: "POST", cookie })
    ).json()) as any;
    expect(reset.subscriptionToken).not.toBe(detail.subscriptionToken);
    const p4 = await box.next();
    expect(p4).toMatchObject({ revision: 5, ops: [{ op: "upsert_user", user: { id: userId } }] });
    expect(p4.ops[0].user.credential).not.toBe(credential);

    // 节点离开节点组 → 移除
    await call(`/api/admin/node-groups/${group.id}`, { method: "PUT", cookie, body: { name: "Asia", nodeIds: [] } });
    expect(await box.next()).toMatchObject({ revision: 6, ops: [{ op: "remove_user", userId }] });
    // 重新加入 → 下发
    await call(`/api/admin/node-groups/${group.id}`, {
      method: "PUT",
      cookie,
      body: { name: "Asia", nodeIds: [agent.nodeId] },
    });
    expect(await box.next()).toMatchObject({ revision: 7, ops: [{ op: "upsert_user" }] });

    const groups = (await (await call("/api/admin/node-groups", { cookie })).json()) as any[];
    expect(groups).toEqual([expect.objectContaining({ id: group.id, nodeIds: [agent.nodeId], userCount: 1 })]);

    // 删除节点组 → 移除
    await call(`/api/admin/node-groups/${group.id}`, { method: "DELETE", cookie });
    expect(await box.next()).toMatchObject({ revision: 8, ops: [{ op: "remove_user", userId }] });
    expect(((await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any).groupIds).toEqual([]);

    // 删除用户：不可达的节点不会收到推送
    expect((await call(`/api/admin/users/${userId}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/users/${userId}`, { cookie })).status).toBe(404);
    expect(box.pending()).toBe(0);
    ws.close();
  });

  it("校验输入", async () => {
    const bad = await call("/api/admin/users", {
      method: "POST",
      cookie,
      body: userBody([], { resetCycle: { type: "monthly", day: 32 } }),
    });
    expect(bad.status).toBe(400);
    expect((await call("/api/admin/users")).status).toBe(401);
  });
});
