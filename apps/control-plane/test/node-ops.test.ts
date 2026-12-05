import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { TestAgent, connectedNode, hello, inbox } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const stub = (nodeId: string) => env.NODE_CONNECTION.get(env.NODE_CONNECTION.idFromName(nodeId));

const status = (helper?: Record<string, unknown>) =>
  JSON.stringify({
    type: "status",
    id: crypto.randomUUID(),
    at: Date.now(),
    cpu: 1,
    memory: { total: 1, used: 1 },
    load: [0, 0, 0],
    net: { rxBps: 0, txBps: 0 },
    uptime: 1,
    xray: { running: true, version: "v26.11.9" },
    ...(helper ? { helper } : {}),
  });

const helperStatus = (hops: unknown[]) => ({
  at: Date.now(),
  generation: 0,
  items: {
    network: { state: "on" },
    resources: { state: "on" },
    timeSync: { state: "on" },
    firewall: { state: "on" },
  },
  firewallBackend: "nftables",
  hops,
});

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not met");
};

/** 创建并接入节点（enroll 可带 tuning），建立连接并收到首个期望状态 */
async function enrolledNode(cookie: string, enrollExtra: Record<string, unknown>) {
  const res = (await (await call("/api/admin/nodes", { method: "POST", cookie, body: { name: "N" } })).json()) as any;
  const agent = await new TestAgent().init();
  agent.nodeId = res.id;
  expect((await agent.enroll(res.enrollment.token, enrollExtra)).status).toBe(200);
  const conn = await agent.connect();
  const ws = conn.webSocket!;
  ws.accept();
  const box = inbox(ws);
  ws.send(hello(0));
  return { agent, ws, box, first: await box.next() };
}

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

describe("节点调优", () => {
  it("接入时按安装脚本的选择初始化调优开关，随期望状态下发", async () => {
    const tuned = await enrolledNode(cookie, { tuning: true });
    expect(tuned.first.state.tuning).toEqual({
      network: true,
      resources: true,
      timeSync: true,
      firewall: true,
      generation: 0,
    });
    tuned.ws.close();
    // --no-tune 或旧版 Agent（不带该字段）：全部关闭
    for (const extra of [{ tuning: false }, {}]) {
      const plain = await enrolledNode(cookie, extra);
      expect(plain.first.state.tuning).toMatchObject({
        network: false,
        resources: false,
        timeSync: false,
        firewall: false,
      });
      plain.ws.close();
    }
  });

  it("修改开关与重新应用都会推送新的期望状态", async () => {
    const { agent, ws, box, first } = await enrolledNode(cookie, { tuning: true });
    const patched = await call(`/api/admin/nodes/${agent.nodeId}/tuning`, {
      method: "PATCH",
      cookie,
      body: { firewall: false },
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as any).tuning).toEqual({
      network: true,
      resources: true,
      timeSync: true,
      firewall: false,
    });
    const second = await box.next();
    expect(second).toMatchObject({ type: "desired_state", revision: first.revision + 1 });
    expect(second.state.tuning).toMatchObject({ firewall: false, network: true, generation: 0 });

    const reapply = await call(`/api/admin/nodes/${agent.nodeId}/tuning/reapply`, { method: "POST", cookie });
    expect(await reapply.json()).toEqual({ generation: 1 });
    const third = await box.next();
    expect(third.state.tuning.generation).toBe(1);

    expect(
      (await call(`/api/admin/nodes/${agent.nodeId}/tuning`, { method: "PATCH", cookie, body: { kernel: true } }))
        .status,
    ).toBe(200);
    expect(
      (await call(`/api/admin/nodes/${agent.nodeId}/tuning`, { method: "PATCH", cookie, body: { firewall: "yes" } }))
        .status,
    ).toBe(400);
    ws.close();
  });
});

describe("Hysteria2 端口跳跃", () => {
  it("端口范围随期望状态下发；转发生效后订阅才写入端口跳跃", async () => {
    const cert = (await import("../../../packages/protocol/fixtures/hello-cert.json")).default.selfSignedCertificate;
    const { agent, ws, box } = await connectedNode(cookie, "Hop", "203.0.113.20", { selfSignedCertificate: cert });
    const created = await call(`/api/admin/nodes/${agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { kind: "hysteria2", name: "HY2", port: 443, hopPorts: { start: 20000, end: 30000 } },
    });
    expect(created.status).toBe(201);
    const desired = await box.next();
    expect(desired.state.inbounds[0].transport).toEqual({ type: "hysteria", hopPorts: { start: 20000, end: 30000 } });

    const groupId = (
      (await (
        await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "Hop", nodeIds: [agent.nodeId] } })
      ).json()) as any
    ).id;
    const userId = (
      (await (
        await call("/api/admin/users", {
          method: "POST",
          cookie,
          body: {
            name: "Hopper",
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
    const links = async () => atob(await (await call(`/s/${token}`)).text());

    expect(await links()).toContain("hysteria2://");
    expect(await links()).not.toContain("mport");

    // helper 上报转发已生效
    ws.send(status(helperStatus([{ start: 20000, end: 30000, port: 443 }])));
    await until(async () => (await links()).includes("mport=20000-30000"));
    const mihomo = await (await call(`/s/${token}?format=mihomo`)).text();
    expect(mihomo).toContain("ports: 20000-30000");

    // 转发失效（例如 helper 报错）后不再写入
    ws.send(status(helperStatus([])));
    await until(async () => !(await links()).includes("mport"));
    ws.close();
  });
});

describe("Xray 目标版本", () => {
  it("在设置中修改后推送到所有节点；拒绝低于最低版本的值", async () => {
    const admin = cookie;
    const { ws, box, first } = await connectedNode(admin, "Ver");
    expect(first.state.xrayVersion).toBe("v26.11.9");
    const settings = (await (await call("/api/admin/settings", { cookie: admin })).json()) as any;
    const tooOld = await call("/api/admin/settings", {
      method: "PUT",
      cookie: admin,
      body: { ...settings, xrayVersion: "v26.3.27" },
    });
    expect(tooOld.status).toBe(400);
    const bad = await call("/api/admin/settings", {
      method: "PUT",
      cookie: admin,
      body: { ...settings, xrayVersion: "latest" },
    });
    expect(bad.status).toBe(400);
    const ok = await call("/api/admin/settings", {
      method: "PUT",
      cookie: admin,
      body: { ...settings, xrayVersion: "v26.12.1" },
    });
    expect(ok.status).toBe(200);
    const next = await box.next();
    expect(next).toMatchObject({
      type: "desired_state",
      revision: first.revision + 1,
      state: { xrayVersion: "v26.12.1" },
    });
    ws.close();
  });
});

describe("离线判定", () => {
  it("断连 3 分钟后（alarm）写入 node.offline，重连后写入 node.online", async () => {
    const { agent, ws } = await connectedNode(cookie, "Offline");
    ws.send(status());
    const events = async () =>
      (await (await call(`/api/admin/nodes/${agent.nodeId}/events`, { cookie })).json()) as { type: string }[];

    // 连接存活时 alarm 不记离线
    expect(await runDurableObjectAlarm(stub(agent.nodeId))).toBe(true);
    expect(await events()).toEqual([]);

    ws.close();
    await until(async () => (await stub(agent.nodeId).info()).online === false);
    expect(await runDurableObjectAlarm(stub(agent.nodeId))).toBe(true);
    expect((await events()).map((e) => e.type)).toEqual(["node.offline"]);
    // 每次断连只记一次
    await runDurableObjectAlarm(stub(agent.nodeId));
    expect(await events()).toHaveLength(1);

    const again = await agent.connect();
    expect(again.status).toBe(101);
    again.webSocket!.accept();
    await until(async () => (await events()).length === 2);
    expect((await events()).map((e) => e.type)).toEqual(["node.online", "node.offline"]);
    again.webSocket!.close();
  });
});

describe("Agent 自升级", () => {
  it("读取最新发布版本；在线且有 helper 的节点收到 upgrade_agent", async () => {
    const latest = (await (await call("/api/admin/agent-release", { cookie })).json()) as any;
    expect(latest).toEqual({ version: "v9.0.0" });

    const node = await enrolledNode(cookie, { tuning: true });
    const nodeId = node.agent.nodeId!;
    node.ws.send(JSON.stringify({ type: "ack", id: "a1", revision: node.first.revision, ok: true, errors: [] }));
    const upgrade = () => call(`/api/admin/nodes/${nodeId}/agent-upgrade`, { method: "POST", cookie });

    // 尚未上报 helper 状态（M5 之前的 Agent）：不能升级
    node.ws.send(status());
    await until(async () => !!(await stub(nodeId).info()).status);
    let res = await upgrade();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "helper_unavailable" });

    node.ws.send(status(helperStatus([])));
    await until(async () => !!(await stub(nodeId).info()).status?.helper);
    res = await upgrade();
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.version).toBe("v9.0.0");
    const msg = await node.box.next();
    expect(msg).toEqual({ type: "upgrade_agent", id: body.id, version: "v9.0.0" });

    // helper 的升级结果随状态上报，节点详情中可见
    node.ws.send(
      status({
        ...helperStatus([]),
        upgrade: { id: body.id, version: "v9.0.0", state: "failed", message: "signature mismatch", at: Date.now() },
      }),
    );
    await until(async () => !!(await stub(nodeId).info()).status?.helper?.upgrade);
    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(detail.live.status.helper.upgrade).toMatchObject({ state: "failed", version: "v9.0.0" });

    // 已是最新版本
    node.ws.send(hello(node.first.revision, { agentVersion: "v9.0.0" }));
    await until(
      async () =>
        ((await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any).agentVersion === "v9.0.0",
    );
    res = await upgrade();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "up_to_date" });

    // 离线
    node.ws.send(hello(node.first.revision));
    await until(
      async () =>
        ((await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any).agentVersion === "v0.1.0",
    );
    node.ws.close();
    await until(async () => !(await stub(nodeId).info()).online);
    res = await upgrade();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "node_offline" });
  });
});
