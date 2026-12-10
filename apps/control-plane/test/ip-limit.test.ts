import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../src/worker/db/index.ts";
import { renderMessage } from "../src/worker/notifications.ts";
import { connectedNode, hello } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const userBody = (groupIds: string[], extra: Record<string, unknown> = {}) => ({
  name: "Bob",
  quotaBytes: 10 * 1024 ** 3,
  resetCycle: { type: "monthly", day: 1 },
  expiresAt: null,
  maxOnlineIps: 2,
  disabled: false,
  note: "",
  groupIds,
  ...extra,
});

describe("在线 IP 上限（V2-M2，ADR-0013）", () => {
  let cookie = "";
  beforeAll(async () => {
    cookie = await setupAdmin();
  });

  it("实例策略默认 60s/60s，校验 15-600s 范围，变更仅向声明 ip-limit-v2 的节点下发", async () => {
    const def = (await (await call("/api/admin/settings/ip-limit", { cookie })).json()) as any;
    expect(def).toEqual({ graceSeconds: 60, cooldownSeconds: 60 });

    const tooSmall = await call("/api/admin/settings/ip-limit", {
      method: "PUT",
      cookie,
      body: { graceSeconds: 10, cooldownSeconds: 60 },
    });
    expect(tooSmall.status).toBe(400);

    const tooBig = await call("/api/admin/settings/ip-limit", {
      method: "PUT",
      cookie,
      body: { graceSeconds: 60, cooldownSeconds: 999 },
    });
    expect(tooBig.status).toBe(400);

    const v2 = await connectedNode(cookie, "V2-Node", "203.0.113.21", {
      capabilities: ["outbounds-v2", "ip-limit-v2"],
    });
    const v1 = await connectedNode(cookie, "V1-Node", "203.0.113.22");
    expect(v2.first.state.ipLimit).toEqual({ graceSeconds: 60, cooldownSeconds: 60 });
    expect(v1.first.state.ipLimit).toBeUndefined();

    const saved = await call("/api/admin/settings/ip-limit", {
      method: "PUT",
      cookie,
      body: { graceSeconds: 45, cooldownSeconds: 90 },
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ graceSeconds: 45, cooldownSeconds: 90 });

    const v2Next = await v2.box.next();
    expect(v2Next.type).toBe("desired_state");
    expect(v2Next.state.ipLimit).toEqual({ graceSeconds: 45, cooldownSeconds: 90 });

    // v1 节点未声明 ip-limit-v2：策略变更不会递增其 revision 或触发冗余推送
    const v1Detail = (await (await call(`/api/admin/nodes/${v1.agent.nodeId}`, { cookie })).json()) as any;
    expect(v1Detail.live.desiredRevision).toBe(v1.first.revision);
  });

  it("用户 maxOnlineIps 经 patch 下发并在 v1 Agent 裁剪，且在节点详情提示升级", async () => {
    const v2 = await connectedNode(cookie, "Limit-V2", "203.0.113.31", {
      capabilities: ["outbounds-v2", "ip-limit-v2"],
    });
    const v1 = await connectedNode(cookie, "Limit-V1", "203.0.113.32");

    const group = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "LimitGroup", nodeIds: [v2.agent.nodeId, v1.agent.nodeId] },
      })
    ).json()) as any;

    const created = await call("/api/admin/users", {
      method: "POST",
      cookie,
      body: userBody([group.id], { name: "LimitedUser", maxOnlineIps: 2 }),
    });
    expect(created.status).toBe(201);
    const { id: userId } = (await created.json()) as any;

    const p2 = await v2.box.next();
    expect(p2.type).toBe("patch");
    expect(p2.ops[0]).toMatchObject({ op: "upsert_user", user: { id: userId, maxOnlineIps: 2 } });

    const p1 = await v1.box.next();
    expect(p1.type).toBe("patch");
    expect(p1.ops[0]).toMatchObject({ op: "upsert_user", user: { id: userId } });
    expect(p1.ops[0].user.maxOnlineIps).toBeUndefined();

    // v1 节点详情标注 v2IpLimitUnsupported
    const v1Detail = (await (await call(`/api/admin/nodes/${v1.agent.nodeId}`, { cookie })).json()) as any;
    expect(v1Detail.v2IpLimitUnsupported).toBe(true);
    const v2Detail = (await (await call(`/api/admin/nodes/${v2.agent.nodeId}`, { cookie })).json()) as any;
    expect(v2Detail.v2IpLimitUnsupported).toBe(false);

    // 升级 v1 Agent（重新 hello 携带 ip-limit-v2）：立即收到全量 desired_state 含 ipLimit 与 maxOnlineIps
    v1.ws.send(hello(p1.revision, { capabilities: ["outbounds-v2", "ip-limit-v2"] }));
    const upgraded = await v1.box.next();
    expect(upgraded.type).toBe("desired_state");
    expect(upgraded.state.ipLimit).toBeDefined();
    expect(upgraded.state.users.find((u: any) => u.id === userId)?.maxOnlineIps).toBe(2);
  });

  it("ip_limit_event 服务端二次节流写 events，status.ipLimitedUsers 在节点/用户详情展示且不改全局用户状态", async () => {
    const node = await connectedNode(cookie, "Throttle-Node", "203.0.113.41", {
      capabilities: ["outbounds-v2", "ip-limit-v2"],
    });
    const group = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "ThrottleGroup", nodeIds: [node.agent.nodeId] },
      })
    ).json()) as any;
    const { id: userId } = (await (
      await call("/api/admin/users", {
        method: "POST",
        cookie,
        body: userBody([group.id], { name: "Charlie", maxOnlineIps: 1 }),
      })
    ).json()) as any;
    await node.box.next();

    const now = Date.now();
    // 连续发两次 ip_limit_event：第二次应被 DO 服务端 10 分钟二次节流丢弃
    node.ws.send(
      JSON.stringify({
        type: "ip_limit_event",
        id: "ev-1",
        userId,
        activeIps: 2,
        limit: 1,
        cooldownSeconds: 60,
        at: now,
      }),
    );
    node.ws.send(
      JSON.stringify({
        type: "ip_limit_event",
        id: "ev-2",
        userId,
        activeIps: 3,
        limit: 1,
        cooldownSeconds: 60,
        at: now + 1000,
      }),
    );
    // 未知用户事件被忽略
    node.ws.send(
      JSON.stringify({
        type: "ip_limit_event",
        id: "ev-unknown",
        userId: "non-existent-user",
        activeIps: 5,
        limit: 1,
        cooldownSeconds: 60,
        at: now,
      }),
    );

    // 上报包含冷却摘要的 status（附带 1 条已过期记录验证过滤）
    const until = now + 60_000;
    node.ws.send(
      JSON.stringify({
        type: "status",
        id: "st-1",
        at: now,
        cpu: 10,
        memory: { total: 1024, used: 256 },
        load: [0.1, 0.1, 0.1],
        net: { rxBps: 0, txBps: 0 },
        uptime: 100,
        xray: { running: true, version: "v26.11.9" },
        onlineIps: { [userId]: 2 },
        ipLimitedUsers: [
          { userId, until, activeIps: 2, limit: 1 },
          { userId: "expired-user", until: now - 1000, activeIps: 2, limit: 1 },
        ],
      }),
    );

    // 等待 DO 异步队列完成写入
    await new Promise((r) => setTimeout(r, 150));

    const db = getDb(env.DB);
    const events = await db
      .select()
      .from(schema.events)
      .where(and(eq(schema.events.type, "user.ip_limit_exceeded")));
    const forNode = events.filter((e) => (e.payload as any).nodeId === node.agent.nodeId);
    expect(forNode).toHaveLength(1);
    expect(forNode[0]!.payload).toEqual({
      userId,
      nodeId: node.agent.nodeId,
      activeIps: 2,
      limit: 1,
      cooldownSeconds: 60,
    });

    // 节点详情展示当前冷却暂停用户（含用户名，已过滤过期项）
    const nodeDetail = (await (await call(`/api/admin/nodes/${node.agent.nodeId}`, { cookie })).json()) as any;
    expect(nodeDetail.ipLimitedUsers).toEqual([{ userId, userName: "Charlie", until, activeIps: 2, limit: 1 }]);

    // 节点事件列表包含 user.ip_limit_exceeded
    const nodeEvents = (await (await call(`/api/admin/nodes/${node.agent.nodeId}/events`, { cookie })).json()) as any[];
    expect(nodeEvents.some((e) => e.type === "user.ip_limit_exceeded")).toBe(true);

    // 全局用户状态仍为 active（ADR-0003 / ADR-0013）
    const userDetail = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(userDetail.status).toBe("active");
    expect(userDetail.maxOnlineIps).toBe(1);

    // 用户实时状态包含冷却摘要（同时回复 live_usage 避免 5s 超时）
    const liveReq = call(`/api/admin/users/${userId}/live`, { cookie });
    const reqMsg = await node.box.next();
    expect(reqMsg.type).toBe("request_live_usage");
    node.ws.send(JSON.stringify({ type: "live_usage", id: "lu-1", requestId: reqMsg.id, entries: [] }));
    const live = (await (await liveReq).json()) as any;
    expect(live.nodes).toHaveLength(1);
    expect(live.nodes[0]).toMatchObject({
      id: node.agent.nodeId,
      online: true,
      onlineIps: 2,
      ipLimitCooldown: { until, activeIps: 2, limit: 1 },
    });
  });

  it("通知渲染 user.ip_limit_exceeded 包含用户名、节点名与链接", () => {
    const msg = renderMessage(
      "user.ip_limit_exceeded",
      { userId: "u1", nodeId: "n1", activeIps: 3, limit: 1, cooldownSeconds: 60 },
      1_700_000_000_000,
      {
        locale: "zh",
        timezone: "Asia/Shanghai",
        origin: "https://airnode.test",
        adminPath: "/admin",
        nodeNames: new Map([["n1", "Tokyo"]]),
        userNames: new Map([["u1", "Alice"]]),
      },
    );
    expect(msg.title).toContain("Alice");
    expect(msg.title).toContain("Tokyo");
    expect(msg.body).toContain("3");
    expect(msg.body).toContain("60");
    expect(msg.url).toBe("https://airnode.test/admin/users/u1");
  });
});
