import { currentPeriod } from "@airnode/domain";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { checkTransitions, pruneHourly, rollupDaily } from "../src/worker/cron.ts";
import { getDb, schema } from "../src/worker/db/index.ts";
import { dailySeries } from "../src/worker/usage-views.ts";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TZ = "Asia/Shanghai";

const userBody = (groupIds: string[], extra: Record<string, unknown> = {}) => ({
  name: "Carol",
  quotaBytes: GiB,
  resetCycle: { type: "monthly", day: 1 },
  expiresAt: null,
  disabled: false,
  note: "",
  groupIds,
  ...extra,
});

const flush = (ledgerEpoch: string, entries: unknown[], reason = "threshold") =>
  JSON.stringify({ type: "usage_flush", id: crypto.randomUUID(), ledgerEpoch, reason, entries });

async function usageBytes(cookie: string, userId: string): Promise<number> {
  return ((await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any).usageBytes;
}

async function eventsOf(userId: string) {
  const rows = await getDb(env.DB).select().from(schema.events);
  return rows.filter((r) => (r.payload as any).userId === userId).map((r) => ({ type: r.type, payload: r.payload }));
}

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

describe("流量记账", () => {
  async function setup(extra: Record<string, unknown> = {}) {
    const node = await connectedNode(cookie, "Osaka");
    node.ws.send(JSON.stringify({ type: "ack", id: "a", revision: 1, ok: true, errors: [] }));
    const group = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "G", nodeIds: [node.agent.nodeId] },
      })
    ).json()) as any;
    const { id: userId } = (await (
      await call("/api/admin/users", { method: "POST", cookie, body: userBody([group.id], extra) })
    ).json()) as any;
    const patch = await node.box.next();
    const user = patch.ops[0].user;
    return { ...node, userId, periodStart: user.periodStart as number, threshold: user.flushThreshold as number };
  }

  it("期望状态携带周期与落库阈值", async () => {
    const { ws, periodStart, threshold } = await setup();
    expect(periodStart).toBe(currentPeriod({ type: "monthly", day: 1 }, Date.now(), Date.now(), TZ).start);
    // 1 GiB / (1 个节点 × 倍率 1 × 2)
    expect(threshold).toBe(GiB / 2);
    ws.close();
  });

  it("落库后回执累计值；重复与乱序落库不重复计费；换纪元整体计入", async () => {
    const { ws, box, userId, periodStart } = await setup({ quotaBytes: null });
    const e = (up: number, down: number) => ({ userId, periodStart, rawUp: up, rawDown: down });

    ws.send(flush("epoch-a", [e(10 * MiB, 90 * MiB)]));
    const ack = await box.next();
    expect(ack).toMatchObject({ type: "usage_flush_ack", ledgerEpoch: "epoch-a", entries: [e(10 * MiB, 90 * MiB)] });
    expect(await usageBytes(cookie, userId)).toBe(100 * MiB);

    ws.send(flush("epoch-a", [e(10 * MiB, 90 * MiB)])); // 重复
    ws.send(flush("epoch-a", [e(5 * MiB, 50 * MiB)])); // 乱序
    await box.next();
    await box.next();
    expect(await usageBytes(cookie, userId)).toBe(100 * MiB);

    ws.send(flush("epoch-b", [e(0, 30 * MiB)])); // 账本丢失后重建
    await box.next();
    expect(await usageBytes(cookie, userId)).toBe(130 * MiB);

    const hourly = await getDb(env.DB).select().from(schema.usageHourly).where(eq(schema.usageHourly.userId, userId));
    expect(hourly.reduce((s, r) => s + r.rawBytes, 0)).toBe(130 * MiB);
    ws.close();
  });

  it("修改倍率只影响之后的流量", async () => {
    const { ws, box, agent, userId, periodStart } = await setup({ quotaBytes: null });
    const e = (down: number) => ({ userId, periodStart, rawUp: 0, rawDown: down });
    ws.send(flush("m", [e(100 * MiB)]));
    await box.next();
    const res = await call(`/api/admin/nodes/${agent.nodeId}`, {
      method: "PATCH",
      cookie,
      body: { name: "Osaka", trafficMultiplier: 2 },
    });
    expect(res.status).toBe(200);
    ws.send(flush("m", [e(150 * MiB)]));
    const ack = await box.next();
    expect(ack.type).toBe("usage_flush_ack");
    expect(await usageBytes(cookie, userId)).toBe(200 * MiB);
    ws.close();
  });

  it("旧周期的迟到落库只更新历史，不影响当前已用流量", async () => {
    const { ws, box, userId, periodStart } = await setup({ quotaBytes: null });
    ws.send(flush("late", [{ userId, periodStart: periodStart - 30 * 86_400_000, rawUp: 0, rawDown: 500 * MiB }]));
    await box.next();
    expect(await usageBytes(cookie, userId)).toBe(0);
    const rows = await getDb(env.DB).select().from(schema.usagePeriod).where(eq(schema.usagePeriod.userId, userId));
    expect(rows).toHaveLength(1);
    ws.close();
  });

  it("超额：落库后移除用户并写入事件；提高配额后恢复", async () => {
    const { ws, box, userId, periodStart } = await setup();
    ws.send(flush("q", [{ userId, periodStart, rawUp: 0, rawDown: GiB }]));
    expect((await box.next()).type).toBe("usage_flush_ack");
    const removed = await box.next();
    expect(removed).toMatchObject({ type: "patch", ops: [{ op: "remove_user", userId }] });
    expect(await eventsOf(userId)).toEqual([{ type: "user.unavailable", payload: { userId, status: "over_quota" } }]);

    const user = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(user.status).toBe("over_quota");
    await call(`/api/admin/users/${userId}`, {
      method: "PUT",
      cookie,
      body: userBody(user.groupIds, { quotaBytes: 2 * GiB }),
    });
    const restored = await box.next();
    expect(restored.ops[0]).toMatchObject({ op: "upsert_user", user: { id: userId, flushThreshold: GiB / 2 } });
    expect((await eventsOf(userId)).map((e) => e.type)).toEqual(["user.unavailable", "user.restored"]);
    ws.close();
  });

  it("剩余配额变化不足 10% 时不推送新阈值，跨档时推送", async () => {
    const { ws, box, userId, periodStart } = await setup({ quotaBytes: 10 * GiB });
    const e = (down: number) => ({ userId, periodStart, rawUp: 0, rawDown: down });
    ws.send(flush("t", [e(100 * MiB)]));
    expect((await box.next()).type).toBe("usage_flush_ack");
    ws.send(flush("t", [e(3 * GiB)]));
    expect((await box.next()).type).toBe("usage_flush_ack");
    const patch = await box.next();
    expect(patch.ops[0]).toMatchObject({ op: "upsert_user", user: { id: userId, flushThreshold: 3.5 * GiB } });
    expect(box.pending()).toBe(0);
    ws.close();
  });

  it("并发推送不会把同一个 revision 分给不同的内容", async () => {
    const { ws, box, agent, userId } = await setup();
    const { nodeConnection } = await import("../src/worker/desired-state.ts");
    const stub = nodeConnection(env, agent.nodeId);
    // 第一次推送前修改用户，让并发的推送看到不同的内容
    await getDb(env.DB).update(schema.user).set({ disabled: true }).where(eq(schema.user.id, userId));
    const revisions = await Promise.all([stub.push(agent.nodeId), stub.push(agent.nodeId), stub.push(agent.nodeId)]);
    expect(new Set(revisions).size).toBe(1);
    const patch = await box.next();
    expect(patch).toMatchObject({ type: "patch", baseRevision: 2, revision: 3, ops: [{ op: "remove_user", userId }] });
    expect(box.pending()).toBe(0);
    ws.close();
  });

  it("删除用户后迟到的落库仍回执，但不写库", async () => {
    const { ws, box, userId, periodStart } = await setup();
    await call(`/api/admin/users/${userId}`, { method: "DELETE", cookie });
    await box.next(); // remove_user
    ws.send(flush("d", [{ userId, periodStart, rawUp: 1, rawDown: 1 }]));
    expect((await box.next()).type).toBe("usage_flush_ack");
    const rows = await getDb(env.DB).select().from(schema.usagePeriod).where(eq(schema.usagePeriod.userId, userId));
    expect(rows).toHaveLength(0);
    ws.close();
  });
});

describe("流量视图", () => {
  async function setupUser(extra: Record<string, unknown> = {}) {
    const node = await connectedNode(cookie, "Taipei");
    node.ws.send(JSON.stringify({ type: "ack", id: "a", revision: 1, ok: true, errors: [] }));
    const group = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "V", nodeIds: [node.agent.nodeId] },
      })
    ).json()) as any;
    const { id: userId } = (await (
      await call("/api/admin/users", { method: "POST", cookie, body: userBody([group.id], extra) })
    ).json()) as any;
    const user = (await node.box.next()).ops[0].user;
    return { ...node, userId, periodStart: user.periodStart as number };
  }

  it("按日趋势：较早的日子读日汇总，最近三天读小时汇总，同一天不重复计算", async () => {
    const db = getDb(env.DB);
    const D = 86_400_000;
    const today = Date.UTC(2026, 5, 9, 16); // 上海 6 月 10 日 00:00
    const now = today + 5 * 3_600_000;
    const u = "trend-user";
    await db.insert(schema.usageDaily).values([
      { day: today - 10 * D, userId: u, nodeId: "n1", rawBytes: 100, billedBytes: 200 },
      { day: today - 10 * D, userId: u, nodeId: "n2", rawBytes: 1, billedBytes: 1 },
      // 前天已汇总，但前天在“最近三天”内，以小时数据为准
      { day: today - 2 * D, userId: u, nodeId: "n1", rawBytes: 999, billedBytes: 999 },
    ]);
    await db.insert(schema.usageHourly).values([
      // 第 10 天前的小时数据仍在保留期内，但该日已从日汇总读取
      { hour: today - 10 * D + 3_600_000, userId: u, nodeId: "n1", rawBytes: 7, billedBytes: 7 },
      { hour: today - 2 * D + 3_600_000, userId: u, nodeId: "n1", rawBytes: 30, billedBytes: 30 },
      { hour: today - 3_600_000, userId: u, nodeId: "n1", rawBytes: 4, billedBytes: 4 },
      { hour: today + 3_600_000, userId: u, nodeId: "n1", rawBytes: 5, billedBytes: 10 },
      { hour: today + 3_600_000, userId: "other", nodeId: "n1", rawBytes: 50, billedBytes: 50 },
    ]);
    const series = await dailySeries(env.DB, { userId: u }, today - 29 * D, now, TZ);
    expect(series).toHaveLength(30);
    expect(series[0]!.at).toBe(today - 29 * D);
    expect(series.find((p) => p.at === today - 10 * D)).toEqual({
      at: today - 10 * D,
      rawBytes: 101,
      billedBytes: 201,
    });
    expect(series.at(-3)).toEqual({ at: today - 2 * D, rawBytes: 30, billedBytes: 30 });
    expect(series.at(-2)).toEqual({ at: today - D, rawBytes: 4, billedBytes: 4 });
    expect(series.at(-1)).toEqual({ at: today, rawBytes: 5, billedBytes: 10 });
    const node = await dailySeries(env.DB, { nodeId: "n2" }, today - 29 * D, now, TZ);
    expect(node.reduce((s, p) => s + p.rawBytes, 0)).toBe(1);
  });

  it("实时增量与在线 IP：按需向 Agent 拉取，按倍率折算", async () => {
    const { ws, box, agent, userId, periodStart } = await setupUser();
    await call(`/api/admin/nodes/${agent.nodeId}`, {
      method: "PATCH",
      cookie,
      body: { name: "Taipei", trafficMultiplier: 2 },
    });
    ws.send(
      JSON.stringify({
        type: "status",
        id: "01JDV7Q4ZB8M6N1K2P3R4S5T77",
        at: Date.now(),
        cpu: 1,
        memory: { total: 1, used: 1 },
        load: [0, 0, 0],
        net: { rxBps: 0, txBps: 0 },
        uptime: 1,
        xray: { running: true, version: "v26.11.9" },
        onlineIps: { [userId]: 3 },
      }),
    );
    const pending = call(`/api/admin/users/${userId}/live`, { cookie });
    let req = await box.next();
    while (req.type !== "request_live_usage") req = await box.next(); // 跳过倍率变化引起的推送
    expect(req.userIds).toEqual([userId]);
    ws.send(
      JSON.stringify({
        type: "live_usage",
        id: "01JDV7Q4ZB8M6N1K2P3R4S5T90",
        requestId: req.id,
        entries: [
          { userId, periodStart, rawUp: 1 * MiB, rawDown: 4 * MiB },
          { userId, periodStart: periodStart - 1, rawUp: 0, rawDown: 100 * MiB }, // 上个周期：不计入
        ],
      }),
    );
    const live = (await (await pending).json()) as any;
    expect(live).toEqual({
      nodes: [
        { id: agent.nodeId, name: "Taipei", online: true, onlineIps: 3, ipLimitCooldown: null, liveBytes: 10 * MiB },
      ],
      liveBytes: 10 * MiB,
    });

    // Agent 不回复（例如旧版本）：超时后返回 null，不会一直挂起
    const timedOut = (await (await call(`/api/admin/users/${userId}/live`, { cookie })).json()) as any;
    expect(timedOut.nodes[0].liveBytes).toBeNull();
    ws.close();
  });

  it("在线 IP 为空或省略时返回 0，尚无 status 或离线时返回 null", async () => {
    const { ws, box, agent, userId } = await setupUser();
    const fetchLive = async () => {
      const pending = call(`/api/admin/users/${userId}/live`, { cookie });
      let req = await box.next();
      while (req.type !== "request_live_usage") req = await box.next();
      ws.send(JSON.stringify({ type: "live_usage", id: `lu-${req.id}`, requestId: req.id, entries: [] }));
      return (await (await pending).json()) as any;
    };

    // 刚连接尚未收到 status：返回 null（前端显示 —）
    expect((await fetchLive()).nodes[0]).toMatchObject({ id: agent.nodeId, online: true, onlineIps: null });

    const baseStatus = {
      type: "status",
      at: Date.now(),
      cpu: 1,
      memory: { total: 1, used: 1 },
      load: [0, 0, 0],
      net: { rxBps: 0, txBps: 0 },
      uptime: 1,
      xray: { running: true, version: "v26.11.9" },
    };

    // 旧版 Agent 无在线 IP 时省略 onlineIps 字段：按 0 处理
    ws.send(JSON.stringify({ ...baseStatus, id: "01JDV7Q4ZB8M6N1K2P3R4S5T78" }));
    expect((await fetchLive()).nodes[0]).toMatchObject({ id: agent.nodeId, online: true, onlineIps: 0 });

    // 新版 Agent 无在线 IP 时上报空对象 {}：按 0 处理
    ws.send(JSON.stringify({ ...baseStatus, id: "01JDV7Q4ZB8M6N1K2P3R4S5T79", onlineIps: {} }));
    expect((await fetchLive()).nodes[0]).toMatchObject({ id: agent.nodeId, online: true, onlineIps: 0 });

    // 节点离线：返回 null（前端显示 —）
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    const offline = (await (await call(`/api/admin/users/${userId}/live`, { cookie })).json()) as any;
    expect(offline.nodes[0]).toMatchObject({ id: agent.nodeId, online: false, onlineIps: null });
  });

  it("总览与门户趋势", async () => {
    const { ws, box, userId, periodStart } = await setupUser({ quotaBytes: GiB });
    ws.send(flush("ov", [{ userId, periodStart, rawUp: 0, rawDown: 900 * MiB }]));
    expect((await box.next()).type).toBe("usage_flush_ack");

    const ov = (await (await call("/api/admin/overview", { cookie })).json()) as any;
    expect(ov.nodes.online).toBeGreaterThanOrEqual(1);
    expect(ov.today.rawBytes).toBeGreaterThanOrEqual(900 * MiB);
    expect(ov.nearQuota.map((u: any) => u.id)).toContain(userId);

    const user = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    const portal = (await (await call(`/api/portal/${user.subscriptionToken}`)).json()) as any;
    expect(portal.trend.at(-1).bytes).toBe(900 * MiB);
    ws.close();
  });
});

describe("Cron", () => {
  it("到期：窗口内到期的用户写入事件并从节点移除", async () => {
    const node = await connectedNode(cookie, "Seoul");
    node.ws.send(JSON.stringify({ type: "ack", id: "a", revision: 1, ok: true, errors: [] }));
    const group = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "S", nodeIds: [node.agent.nodeId] },
      })
    ).json()) as any;
    const expiresAt = Date.now() + 2000;
    const { id: userId } = (await (
      await call("/api/admin/users", { method: "POST", cookie, body: userBody([group.id], { expiresAt }) })
    ).json()) as any;
    await node.box.next();
    await new Promise((r) => setTimeout(r, 2100));
    await checkTransitions(env, expiresAt + 1000);
    const patch = await node.box.next();
    expect(patch.ops).toEqual([{ op: "remove_user", userId }]);
    expect(await eventsOf(userId)).toEqual([{ type: "user.unavailable", payload: { userId, status: "expired" } }]);
    node.ws.close();
  });

  it("周期切换：上周期超额的用户恢复", async () => {
    const db = getDb(env.DB);
    const anchor = Date.now() - 10 * 86_400_000;
    const userId = "01CRONRESET000000000000000";
    await db.insert(schema.user).values({
      id: userId,
      name: "Reset",
      subscriptionToken: "cron-reset-token-000001",
      proxyCredential: crypto.randomUUID(),
      quotaBytes: GiB,
      resetCycle: { type: "every", days: 7 },
      periodAnchor: new Date(anchor),
    });
    const period = currentPeriod({ type: "every", days: 7 }, anchor, Date.now(), TZ);
    const prev = currentPeriod({ type: "every", days: 7 }, anchor, period.start - 1, TZ);
    await db.insert(schema.usagePeriod).values({
      userId,
      nodeId: "n",
      periodStart: prev.start,
      ledgerEpoch: "x",
      rawUp: 0,
      rawDown: GiB,
      billedBytes: GiB,
    });
    await checkTransitions(env, period.start + 60_000);
    expect(await eventsOf(userId)).toEqual([{ type: "user.restored", payload: { userId } }]);
    // 窗口之外不再重复
    await checkTransitions(env, period.start + 10 * 60_000);
    expect(await eventsOf(userId)).toHaveLength(1);
  });

  it("日汇总可重复执行；小时数据保留 90 天", async () => {
    const db = getDb(env.DB);
    const now = Date.UTC(2026, 5, 10, 3); // 上海 11:00
    const day = Date.UTC(2026, 5, 8, 16); // 上海 6 月 9 日 00:00
    await db.insert(schema.usageHourly).values([
      { hour: day, userId: "u1", nodeId: "n1", rawBytes: 10, billedBytes: 20 },
      { hour: day + 23 * 3_600_000, userId: "u1", nodeId: "n1", rawBytes: 5, billedBytes: 5 },
      { hour: day + 24 * 3_600_000, userId: "u1", nodeId: "n1", rawBytes: 7, billedBytes: 7 },
      { hour: now - 91 * 86_400_000, userId: "u1", nodeId: "n1", rawBytes: 1, billedBytes: 1 },
    ]);
    await rollupDaily(env.DB, now);
    await rollupDaily(env.DB, now);
    const daily = await db.select().from(schema.usageDaily).where(eq(schema.usageDaily.userId, "u1"));
    expect(daily).toEqual([{ day, userId: "u1", nodeId: "n1", rawBytes: 15, billedBytes: 25 }]);
    await pruneHourly(env.DB, now);
    const hourly = await db.select().from(schema.usageHourly).where(eq(schema.usageHourly.userId, "u1"));
    expect(hourly).toHaveLength(3);
  });
});
