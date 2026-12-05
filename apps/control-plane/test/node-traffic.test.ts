import { currentPeriod } from "@airnode/domain";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkNodePeriods } from "../src/worker/cron.ts";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const GiB = 1024 ** 3;

const status = (nodeTraffic: Record<string, unknown>) =>
  JSON.stringify({
    type: "status",
    id: crypto.randomUUID(),
    at: Date.now(),
    cpu: 1,
    memory: { total: 1, used: 1 },
    load: [0, 0, 0],
    net: { rxBps: 0, txBps: 0 },
    uptime: 1,
    xray: { running: !nodeTraffic.overCap, version: "v26.11.9" },
    nodeTraffic: { epoch: "e1", offset: 0, interface: "eth0", overCap: false, ...nodeTraffic },
  });

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not met");
};

const decodeLinks = (b64: string) =>
  decodeURIComponent(new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))));

async function nodeEvents(nodeId: string): Promise<string[]> {
  const rows = (await (await call(`/api/admin/nodes/${nodeId}/events`, { cookie })).json()) as any[];
  return rows.map((r) => r.type);
}

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

describe("节点流量上限", () => {
  it("期望状态默认下发节点流量配置：不限、只算出站、每月 1 日", async () => {
    const { ws, first } = await connectedNode(cookie, "Default");
    const period = currentPeriod({ type: "monthly", day: 1 }, 0, Date.now(), "UTC");
    expect(first.state.nodeTraffic).toEqual({
      capBytes: null,
      direction: "out",
      periodStart: expect.any(Number),
      periodEnd: expect.any(Number),
    });
    // 实例时区可能不是 UTC：只检查周期长度合理
    expect(first.state.nodeTraffic.periodEnd - first.state.nodeTraffic.periodStart).toBeGreaterThan(27 * 86_400_000);
    expect(period.end).not.toBeNull();
    ws.close();
  });

  it("超限：记录事件、订阅隐藏该节点；提高上限后恢复", async () => {
    const { agent, ws, box, first } = await connectedNode(cookie, "Capped", "203.0.113.20");
    const nodeId = agent.nodeId;
    await call(`/api/admin/nodes/${nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: {
        kind: "vless-reality",
        name: "R",
        port: 443,
        target: "www.example.com:443",
        serverNames: ["www.example.com"],
      },
    });
    await box.next(); // 新入站的期望状态
    const groupId = (
      (await (
        await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "G", nodeIds: [nodeId] } })
      ).json()) as any
    ).id;
    const userId = (
      (await (
        await call("/api/admin/users", {
          method: "POST",
          cookie,
          body: {
            name: "U",
            quotaBytes: null,
            resetCycle: { type: "never" },
            expiresAt: null,
            disabled: false,
            note: "",
            groupIds: [groupId],
          },
        })
      ).json()) as any
    ).id;
    const token = ((await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any).subscriptionToken;

    const patched = await call(`/api/admin/nodes/${nodeId}/traffic`, {
      method: "PATCH",
      cookie,
      body: { capBytes: 10 * GiB, direction: "both", resetCycle: { type: "monthly", day: 1 } },
    });
    expect(patched.status).toBe(200);
    let msg = await box.next();
    while (msg.state?.nodeTraffic?.capBytes !== 10 * GiB) msg = await box.next();
    expect(msg.state.nodeTraffic).toMatchObject({ capBytes: 10 * GiB, direction: "both" });
    const periodStart = msg.state.nodeTraffic.periodStart as number;
    expect(periodStart).toBe(first.state.nodeTraffic.periodStart);

    // 9.5 GiB：跨过 90% 预警线
    ws.send(status({ periodStart, rx: 4 * GiB, tx: 5.5 * GiB, totalRx: 4 * GiB, totalTx: 5.5 * GiB }));
    await until(async () => (await nodeEvents(nodeId)).includes("node.traffic_warning"));

    // 达到上限
    ws.send(status({ periodStart, rx: 4 * GiB, tx: 6 * GiB, totalRx: 4 * GiB, totalTx: 6 * GiB, overCap: true }));
    await until(async () => (await nodeEvents(nodeId)).includes("node.over_cap"));
    const node = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(node.traffic).toMatchObject({ capBytes: 10 * GiB, bytes: 10 * GiB, overCap: true, nearCap: true });
    expect(node.trafficCalibration).toBeUndefined();
    expect(decodeLinks(await (await call(`/s/${token}`)).text())).toMatch(/节点流量已达上限|Node traffic cap reached/);

    // 按天统计网卡流量
    const daily = (await (await call(`/api/admin/nodes/${nodeId}/traffic/daily`, { cookie })).json()) as any;
    expect(daily.points).toHaveLength(30);
    expect(daily.points.reduce((s: number, r: any) => s + r.rx + r.tx, 0)).toBe(10 * GiB);

    // 提高上限：立即恢复，记录解除事件
    await call(`/api/admin/nodes/${nodeId}/traffic`, {
      method: "PATCH",
      cookie,
      body: { capBytes: 20 * GiB, direction: "both", resetCycle: { type: "monthly", day: 1 } },
    });
    expect(await nodeEvents(nodeId)).toContain("node.cap_restored");
    expect(decodeLinks(await (await call(`/s/${token}`)).text())).toContain("vless://");
    ws.close();
  });

  it("校准：随期望状态下发并立即生效", async () => {
    const { agent, ws, box } = await connectedNode(cookie, "Calibrated", "203.0.113.30");
    const nodeId = agent.nodeId;
    const res = await call(`/api/admin/nodes/${nodeId}/traffic/calibration`, {
      method: "POST",
      cookie,
      body: { bytes: 3 * GiB },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).traffic).toMatchObject({ bytes: 3 * GiB, overCap: false });
    const msg = await box.next();
    expect(msg.state.nodeTraffic.calibration).toMatchObject({
      bytes: 3 * GiB,
      periodStart: msg.state.nodeTraffic.periodStart,
    });
    expect(
      (await call(`/api/admin/nodes/${nodeId}/traffic/calibration`, { method: "POST", cookie, body: { bytes: -1 } }))
        .status,
    ).toBe(400);
    ws.close();
  });

  it("周期切换：Cron 下发新的周期起止并记录超限解除", async () => {
    const { agent, ws, box, first } = await connectedNode(cookie, "Rollover", "203.0.113.50");
    const nodeId = agent.nodeId;
    await call(`/api/admin/nodes/${nodeId}/traffic`, {
      method: "PATCH",
      cookie,
      body: { capBytes: GiB, direction: "out", resetCycle: { type: "monthly", day: 1 } },
    });
    await box.next();
    const { periodStart, periodEnd } = first.state.nodeTraffic;
    ws.send(status({ periodStart, rx: 0, tx: GiB, totalRx: 0, totalTx: GiB, overCap: true }));
    await until(async () => (await nodeEvents(nodeId)).includes("node.over_cap"));
    await checkNodePeriods(env, periodEnd + 60_000);
    // 新的周期起止由 DO 按当前时刻构建：测试中无法推进 DO 的时钟，只检查事件
    expect(await nodeEvents(nodeId)).toContain("node.cap_restored");
    ws.close();
  });

  it("其他周期的上报不计入当前周期", async () => {
    const { agent, ws, first } = await connectedNode(cookie, "Stale", "203.0.113.40");
    const nodeId = agent.nodeId;
    await call(`/api/admin/nodes/${nodeId}/traffic`, {
      method: "PATCH",
      cookie,
      body: { capBytes: GiB, direction: "out", resetCycle: { type: "monthly", day: 1 } },
    });
    const stale = first.state.nodeTraffic.periodStart - 31 * 86_400_000;
    ws.send(status({ periodStart: stale, rx: 0, tx: 2 * GiB, totalRx: 0, totalTx: 2 * GiB, overCap: true }));
    await until(async () => {
      const row = await env.DB.prepare("SELECT 1 FROM node_traffic_period WHERE node_id = ?").bind(nodeId).first();
      return row !== null;
    });
    const node = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(node.traffic).toMatchObject({ bytes: 0, overCap: false });
    ws.close();
  });
});
