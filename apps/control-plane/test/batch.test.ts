import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../src/worker/db/index.ts";
import { pushDesiredStateBounded } from "../src/worker/desired-state.ts";
import { recordUsageFlush } from "../src/worker/usage.ts";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

async function createGroup(name: string, nodeIds: string[] = []): Promise<string> {
  const res = await call("/api/admin/node-groups", { method: "POST", cookie, body: { name, nodeIds } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createUser(
  name: string,
  extra: Partial<{
    quotaBytes: number | null;
    expiresAt: number | null;
    maxOnlineIps: number | null;
    disabled: boolean;
    groupIds: string[];
  }> = {},
): Promise<string> {
  const res = await call("/api/admin/users", {
    method: "POST",
    cookie,
    body: {
      name,
      quotaBytes: null,
      resetCycle: { type: "monthly", day: 1 },
      expiresAt: null,
      maxOnlineIps: null,
      disabled: false,
      note: "",
      groupIds: [],
      ...extra,
    },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe("批量操作与重置本周期流量（V2-M4）", () => {
  it("批量重置本周期已用流量：超额用户立即恢复、v1 Agent 收到新 periodStart、迟到落库不污染且趋势保留", async () => {
    // 模拟 v1 Agent（不声明 capabilities）
    const { agent, ws, box } = await connectedNode(cookie, "V1-Node");
    const nodeId = agent.nodeId;
    const groupId = await createGroup("G-Reset", [nodeId]);
    const quotaBytes = 100 * 1024 * 1024;
    const userId = await createUser("OverQuotaUser", { quotaBytes, groupIds: [groupId] });

    // 收到初始下发（增量 patch），获取旧 periodStart
    const firstPush = await box.next();
    const initialUsers =
      firstPush.type === "desired_state"
        ? firstPush.state.users
        : firstPush.ops.filter((o: any) => o.op === "upsert_user").map((o: any) => o.user);
    const initialUser = initialUsers.find((u: any) => u.id === userId);
    expect(initialUser).toBeTruthy();
    const oldPeriodStart = initialUser.periodStart as number;

    // 落库使该用户超额
    const flushRes = await recordUsageFlush(env.DB, nodeId, {
      type: "usage_flush",
      id: "flush-1",
      ledgerEpoch: "ep-1",
      reason: "threshold",
      entries: [{ userId, periodStart: oldPeriodStart, rawUp: 0, rawDown: quotaBytes }],
    });
    expect(flushRes.notifyUserIds).toContain(userId);

    const beforeView = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(beforeView.status).toBe("over_quota");
    expect(beforeView.usageBytes).toBe(quotaBytes);

    // 执行批量重置已用流量（含 1 个不存在的 ID 检验容错明细）
    const batchRes = await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [userId, "nonexistent-user"], action: { type: "reset_usage" } },
    });
    expect(batchRes.status).toBe(200);
    const body = (await batchRes.json()) as { succeeded: string[]; failed: { id: string; reason: string }[] };
    expect(body.succeeded).toEqual([userId]);
    expect(body.failed).toEqual([{ id: "nonexistent-user", reason: "not_found" }]);

    // 状态立即恢复启用、已用流量归零，并向 v1 Agent 下发新 periodStart
    const afterView = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(afterView.status).toBe("active");
    expect(afterView.usageBytes).toBe(0);
    expect(afterView.period.start).toBeGreaterThan(oldPeriodStart);

    const pushMsg = await box.next();
    const pushedUsers =
      pushMsg.type === "desired_state"
        ? pushMsg.state.users
        : pushMsg.ops.filter((o: any) => o.op === "upsert_user").map((o: any) => o.user);
    const updatedUser = pushedUsers.find((u: any) => u.id === userId);
    expect(updatedUser).toBeTruthy();
    expect(updatedUser.periodStart).toBe(afterView.period.start);

    // 迟到的旧周期落库归档入历史，但绝不污染新周期流量
    await recordUsageFlush(env.DB, nodeId, {
      type: "usage_flush",
      id: "flush-late",
      ledgerEpoch: "ep-1",
      reason: "period_end",
      entries: [{ userId, periodStart: oldPeriodStart, rawUp: 0, rawDown: quotaBytes + 50 * 1024 * 1024 }],
    });
    const afterLate = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    expect(afterLate.status).toBe("active");
    expect(afterLate.usageBytes).toBe(0);

    // 小时历史趋势图保持完整（含重置前与迟到归档流量）
    const trend = (await (await call(`/api/admin/usage/trend?range=24h&userId=${userId}`, { cookie })).json()) as any;
    const totalTrend = trend.points.reduce((sum: number, p: any) => sum + p.billedBytes, 0);
    expect(totalTrend).toBe(quotaBytes + 50 * 1024 * 1024);

    ws.close();
  });

  it("批量用户操作：启用/禁用、增减节点组、续期、配额、在线 IP 上限与删除", async () => {
    const g1 = await createGroup("Batch-G1");
    const g2 = await createGroup("Batch-G2");
    const now = Date.now();
    const expiredAt = now - 86_400_000;
    const activeExpiry = now + 10 * 86_400_000;

    const u1 = await createUser("Batch-U1", { expiresAt: activeExpiry });
    const u2 = await createUser("Batch-U2", { expiresAt: expiredAt });
    const u3 = await createUser("Batch-U3", { expiresAt: null });

    // 批量禁用
    const disableRes = (await (
      await call("/api/admin/users/batch", {
        method: "POST",
        cookie,
        body: { ids: [u1, u2], action: { type: "disable" } },
      })
    ).json()) as any;
    expect(disableRes.succeeded.sort()).toEqual([u1, u2].sort());
    expect(((await (await call(`/api/admin/users/${u1}`, { cookie })).json()) as any).status).toBe("disabled");

    // 批量启用
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1, u2], action: { type: "enable" } },
    });
    expect(((await (await call(`/api/admin/users/${u1}`, { cookie })).json()) as any).disabled).toBe(false);

    // 批量加入与移出节点组
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1, u2], action: { type: "add_groups", groupIds: [g1, g2] } },
    });
    expect(((await (await call(`/api/admin/users/${u1}`, { cookie })).json()) as any).groupIds.sort()).toEqual(
      [g1, g2].sort(),
    );
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1], action: { type: "remove_groups", groupIds: [g1] } },
    });
    expect(((await (await call(`/api/admin/users/${u1}`, { cookie })).json()) as any).groupIds).toEqual([g2]);

    // 批量延长天数：u1 从原到期日延长，u2（已到期）从当前时刻起算，u3（无到期日）跳过并报 never_expires
    const renewRes = (await (
      await call("/api/admin/users/batch", {
        method: "POST",
        cookie,
        body: { ids: [u1, u2, u3], action: { type: "renew", mode: "extend", days: 30 } },
      })
    ).json()) as any;
    expect(renewRes.succeeded.sort()).toEqual([u1, u2].sort());
    expect(renewRes.failed).toEqual([{ id: u3, reason: "never_expires" }]);
    const u1After = (await (await call(`/api/admin/users/${u1}`, { cookie })).json()) as any;
    const u2After = (await (await call(`/api/admin/users/${u2}`, { cookie })).json()) as any;
    expect(new Date(u1After.expiresAt).getTime()).toBe(activeExpiry + 30 * 86_400_000);
    expect(new Date(u2After.expiresAt).getTime()).toBeGreaterThanOrEqual(now + 29 * 86_400_000);
    expect(u2After.status).toBe("active");

    // 批量设置统一到期时间、配额、在线 IP 上限
    const uniformExpiry = now + 60 * 86_400_000;
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1, u3], action: { type: "renew_set", expiresAt: uniformExpiry } },
    });
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1, u3], action: { type: "set_quota", quotaBytes: 50 * 1024 ** 3 } },
    });
    await call("/api/admin/users/batch", {
      method: "POST",
      cookie,
      body: { ids: [u1, u3], action: { type: "set_max_online_ips", maxOnlineIps: 3 } },
    });
    const u3After = (await (await call(`/api/admin/users/${u3}`, { cookie })).json()) as any;
    expect(new Date(u3After.expiresAt).getTime()).toBe(uniformExpiry);
    expect(u3After.quotaBytes).toBe(50 * 1024 ** 3);
    expect(u3After.maxOnlineIps).toBe(3);

    // 批量删除
    const delRes = (await (
      await call("/api/admin/users/batch", {
        method: "POST",
        cookie,
        body: { ids: [u1, u2, u3], action: { type: "delete" } },
      })
    ).json()) as any;
    expect(delRes.succeeded).toHaveLength(3);
    expect((await call(`/api/admin/users/${u1}`, { cookie })).status).toBe(404);
  });

  it("批量节点操作：混合在线节点、离线节点、最新版本节点与被链式引用节点时合法项生效、异常项清晰报错", async () => {
    // 1. 在线旧版节点（带 helper 可升级）
    const online = await connectedNode(cookie, "Online-Old", "203.0.113.21", {
      agentVersion: "v1.0.0",
      capabilities: ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"],
    });
    online.ws.send(
      JSON.stringify({
        type: "status",
        id: crypto.randomUUID(),
        at: Date.now(),
        cpu: 1,
        memory: { used: 100, total: 1000 },
        load: [0.1, 0.1, 0.1],
        net: { rxBps: 0, txBps: 0 },
        uptime: 100,
        xray: { running: true, version: "v26.11.9" },
        helper: {
          at: Date.now(),
          generation: 0,
          items: {
            network: { state: "on" },
            resources: { state: "on" },
            timeSync: { state: "on" },
            firewall: { state: "on" },
          },
          firewallBackend: "nftables",
          hops: [],
        },
      }),
    );
    // 等待 DO 收到并保存 helper 状态
    for (let i = 0; i < 30; i++) {
      const info = await env.NODE_CONNECTION.get(env.NODE_CONNECTION.idFromName(online.agent.nodeId)).info();
      if (info.status?.helper) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // 2. 在线已是最新版本节点
    const upToDate = await connectedNode(cookie, "Online-Latest", "203.0.113.22", {
      agentVersion: "v9.0.0",
      capabilities: ["outbounds-v2"],
    });

    // 3. 离线节点（未接入）
    const offlineRes = (await (
      await call("/api/admin/nodes", { method: "POST", cookie, body: { name: "Offline-Node" } })
    ).json()) as any;
    const offlineId = offlineRes.id as string;

    // 批量升级 Agent：在线旧版成功、离线报 node_offline、最新报 up_to_date、不存在报 not_found
    const upRes = await call("/api/admin/nodes/batch", {
      method: "POST",
      cookie,
      body: {
        ids: [online.agent.nodeId, upToDate.agent.nodeId, offlineId, "missing-node"],
        action: { type: "upgrade_agent" },
      },
    });
    expect(upRes.status).toBe(200);
    const upBody = (await upRes.json()) as { succeeded: string[]; failed: { id: string; reason: string }[] };
    expect(upBody.succeeded).toEqual([online.agent.nodeId]);
    expect(upBody.failed).toEqual(
      expect.arrayContaining([
        { id: upToDate.agent.nodeId, reason: "up_to_date" },
        { id: offlineId, reason: "node_offline" },
        { id: "missing-node", reason: "not_found" },
      ]),
    );
    const upgradeMsg = await online.box.next();
    expect(upgradeMsg.type).toBe("upgrade_agent");
    expect(upgradeMsg.version).toBe("v9.0.0");

    // 批量重应用节点调优：已接入节点成功并递增 generation，未接入离线节点失败不阻塞其余项
    const tuneRes = (await (
      await call("/api/admin/nodes/batch", {
        method: "POST",
        cookie,
        body: { ids: [online.agent.nodeId, offlineId], action: { type: "reapply_tuning" } },
      })
    ).json()) as any;
    expect(tuneRes.succeeded).toEqual([online.agent.nodeId]);
    expect(tuneRes.failed).toEqual([{ id: offlineId, reason: "node_offline" }]);
    const dbNode = await getDb(env.DB)
      .select({ gen: schema.node.tuningGeneration })
      .from(schema.node)
      .where(eq(schema.node.id, online.agent.nodeId))
      .get();
    expect(dbNode?.gen).toBe(1);

    // 批量增减节点组
    const groupId = await createGroup("NodeBatchGroup");
    const addGrp = (await (
      await call("/api/admin/nodes/batch", {
        method: "POST",
        cookie,
        body: {
          ids: [online.agent.nodeId, upToDate.agent.nodeId],
          action: { type: "add_groups", groupIds: [groupId] },
        },
      })
    ).json()) as any;
    expect(addGrp.succeeded).toHaveLength(2);
    const groupsAfterAdd = (await (await call("/api/admin/node-groups", { cookie })).json()) as any[];
    expect(groupsAfterAdd.find((g) => g.id === groupId).nodeIds.sort()).toEqual(
      [online.agent.nodeId, upToDate.agent.nodeId].sort(),
    );

    await call("/api/admin/nodes/batch", {
      method: "POST",
      cookie,
      body: { ids: [upToDate.agent.nodeId], action: { type: "remove_groups", groupIds: [groupId] } },
    });
    const groupsAfterRem = (await (await call("/api/admin/node-groups", { cookie })).json()) as any[];
    expect(groupsAfterRem.find((g) => g.id === groupId).nodeIds).toEqual([online.agent.nodeId]);

    // 批量绑定默认出站（含被链式引用的目标节点）：目标节点自环被拒，其余合法节点正常生效
    const ibRes = (await (
      await call(`/api/admin/nodes/${upToDate.agent.nodeId}/inbounds`, {
        method: "POST",
        cookie,
        body: {
          name: "Reality-Land",
          kind: "vless-reality",
          port: 443,
          target: "www.example.com:443",
          serverNames: ["www.example.com"],
        },
      })
    ).json()) as any;
    const outRes = (await (
      await call("/api/admin/outbounds", {
        method: "POST",
        cookie,
        body: {
          name: "ChainToLatest",
          type: "managed_chain",
          targetNodeId: upToDate.agent.nodeId,
          targetInboundId: ibRes.id,
          ipPreference: "auto",
          useCdn: false,
        },
      })
    ).json()) as any;

    const bindRes = (await (
      await call("/api/admin/nodes/batch", {
        method: "POST",
        cookie,
        body: {
          ids: [online.agent.nodeId, upToDate.agent.nodeId],
          action: { type: "set_default_outbound", defaultOutboundId: outRes.id },
        },
      })
    ).json()) as any;
    expect(bindRes.succeeded).toEqual([online.agent.nodeId]);
    expect(bindRes.failed).toEqual([{ id: upToDate.agent.nodeId, reason: "routing_cycle" }]);

    // 分段 DO 推送上限校验与 /nodes/batch-push 续推
    const bounded = await pushDesiredStateBounded(env, [online.agent.nodeId, upToDate.agent.nodeId], 1);
    expect(bounded.pushed).toEqual([online.agent.nodeId]);
    expect(bounded.pendingPushNodeIds).toEqual([upToDate.agent.nodeId]);

    const contRes = await call("/api/admin/nodes/batch-push", {
      method: "POST",
      cookie,
      body: { nodeIds: bounded.pendingPushNodeIds },
    });
    expect(contRes.status).toBe(200);
    const contBody = (await contRes.json()) as any;
    expect(contBody.succeeded).toEqual([upToDate.agent.nodeId]);

    online.ws.close();
    upToDate.ws.close();
  });
});
