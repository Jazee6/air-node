import {
  HEADER_NODE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  signingPayload,
} from "@airnode/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import signatureFixture from "../../../packages/protocol/fixtures/crypto/ed25519-signature.json";
import { verifyEd25519 } from "../src/worker/lib/crypto.ts";
import { ORIGIN, call, setupAdmin } from "./helpers.ts";

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

class TestAgent {
  keys!: CryptoKeyPair;
  publicKey = "";
  nodeId = "";

  async init() {
    this.keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    this.publicKey = b64url((await crypto.subtle.exportKey("raw", this.keys.publicKey)) as ArrayBuffer);
    return this;
  }

  enroll(token: string) {
    return call("/agent/v1/enroll", {
      method: "POST",
      body: { token, publicKey: this.publicKey, hostname: "vps-1", os: "debian 12", arch: "amd64" },
    });
  }

  async signedHeaders(path: string, timestamp = Math.floor(Date.now() / 1000), nodeId = this.nodeId) {
    const sig = await crypto.subtle.sign(
      { name: "Ed25519" },
      this.keys.privateKey,
      new TextEncoder().encode(signingPayload(nodeId, timestamp, path)),
    );
    return {
      upgrade: "websocket",
      [HEADER_NODE]: nodeId,
      [HEADER_TIMESTAMP]: String(timestamp),
      [HEADER_SIGNATURE]: b64url(sig),
    };
  }

  async connect(headers?: Record<string, string>) {
    return call("/agent/v1/connect", { headers: headers ?? (await this.signedHeaders("/agent/v1/connect")) });
  }
}

/** 收集 WebSocket 消息，按需等待下一条 */
function inbox(ws: WebSocket) {
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  ws.addEventListener("message", (e) => {
    const data = typeof e.data === "string" && e.data.startsWith("{") ? JSON.parse(e.data) : e.data;
    const w = waiters.shift();
    if (w) w(data);
    else queue.push(data);
  });
  return {
    next: () =>
      new Promise<any>((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const timer = setTimeout(() => reject(new Error("timeout waiting for message")), 2000);
        waiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      }),
    pending: () => queue.length,
  };
}

const hello = (revision: number) =>
  JSON.stringify({
    type: "hello",
    id: crypto.randomUUID(),
    protocolVersion: 1,
    agentVersion: "v0.1.0",
    xrayVersion: "v26.11.9",
    revision,
    os: "debian 12",
    arch: "amd64",
    hostname: "vps-1",
  });

describe("Ed25519 跨语言签名", () => {
  it("Worker 能验证 Go Agent 生成的签名（共享 fixture）", async () => {
    const f = signatureFixture;
    const payload = signingPayload(f.nodeId, f.timestamp, f.path);
    expect(await verifyEd25519(f.publicKey, f.signature, payload)).toBe(true);
    expect(await verifyEd25519(f.publicKey, f.signature, payload + "x")).toBe(false);
  });
});

describe("节点接入", () => {
  let cookie = "";
  const agent = new TestAgent();
  let token = "";

  beforeAll(async () => {
    cookie = await setupAdmin();
    await agent.init();
  });

  it("未登录不能管理节点", async () => {
    expect((await call("/api/admin/nodes")).status).toBe(401);
  });

  it("创建节点返回一次性接入令牌", async () => {
    const res = await call("/api/admin/nodes", { method: "POST", cookie, body: { name: "Tokyo" } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.enrollment.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    token = body.enrollment.token;
    agent.nodeId = body.id;

    const list = (await (await call("/api/admin/nodes", { cookie })).json()) as any[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "Tokyo", enrolled: false, live: { online: false } });
    expect(list[0]).not.toHaveProperty("agentPublicKey");
  });

  it("安装脚本嵌入控制面地址", async () => {
    const res = await call("/install.sh");
    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).toContain(`SERVER="${ORIGIN}"`);
    expect(script).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE");
    expect(script).not.toContain("__AIRNODE_");
  });

  it("用错误的令牌接入被拒绝", async () => {
    expect((await agent.enroll("wrong-token")).status).toBe(401);
  });

  it("接入令牌只能使用一次", async () => {
    const first = await agent.enroll(token);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ nodeId: agent.nodeId });
    expect((await agent.enroll(token)).status).toBe(401);
  });

  it("伪造签名被拒绝", async () => {
    const forger = await new TestAgent().init();
    forger.nodeId = agent.nodeId;
    expect((await forger.connect()).status).toBe(401);
  });

  it("超过 60 秒的签名被拒绝（防重放）", async () => {
    const stale = await agent.signedHeaders("/agent/v1/connect", Math.floor(Date.now() / 1000) - 61);
    expect((await agent.connect(stale)).status).toBe(401);
    const future = await agent.signedHeaders("/agent/v1/connect", Math.floor(Date.now() / 1000) + 61);
    expect((await agent.connect(future)).status).toBe(401);
  });

  it("签名绑定请求路径", async () => {
    const other = await agent.signedHeaders("/agent/v1/other");
    expect((await agent.connect(other)).status).toBe(401);
  });

  it("连接、同步期望状态、入站变更推送、状态上报", async () => {
    const res = await agent.connect();
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const box = inbox(ws);

    // 心跳由 DO 自动应答
    ws.send(HEARTBEAT_PING);
    expect(await box.next()).toBe(HEARTBEAT_PONG);

    // 新 Agent：revision 0 → 收到全量期望状态
    ws.send(hello(0));
    const first = await box.next();
    expect(first).toMatchObject({ type: "desired_state", revision: 1, state: { inbounds: [], users: [] } });
    expect(first.state.routing).toEqual({ blockPrivate: true, blockBittorrent: false });
    ws.send(JSON.stringify({ type: "ack", id: "a1", revision: 1, ok: true, errors: [] }));

    // 创建入站 → 推送 revision 2
    const created = await call(`/api/admin/nodes/${agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { name: "Reality", port: 443, target: "www.example.com:443", serverNames: ["www.example.com"] },
    });
    expect(created.status).toBe(201);
    const second = await box.next();
    expect(second.revision).toBe(2);
    expect(second.state.inbounds).toHaveLength(1);
    const inbound = second.state.inbounds[0];
    expect(inbound).toMatchObject({ protocol: "vless", port: 443, flow: "xtls-rprx-vision" });
    expect(inbound.security.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(inbound.security.shortIds[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(inbound.testCredential).toMatch(/^[0-9a-f-]{36}$/);

    // 端口冲突
    const conflict = await call(`/api/admin/nodes/${agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { name: "Dup", port: 443, target: "www.example.com:443", serverNames: ["www.example.com"] },
    });
    expect(conflict.status).toBe(409);
    const reserved = await call(`/api/admin/nodes/${agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { name: "Api", port: 10085, target: "www.example.com:443", serverNames: ["www.example.com"] },
    });
    expect(reserved.status).toBe(409);
    expect(await reserved.json()).toEqual({ error: "port_reserved" });

    // 内容未变的推送不递增 revision
    const samePolicy = await call("/api/admin/routing-policy", {
      method: "PUT",
      cookie,
      body: { blockPrivate: true, blockBittorrent: false },
    });
    expect(samePolicy.status).toBe(200);
    const bt = await call("/api/admin/routing-policy", {
      method: "PUT",
      cookie,
      body: { blockPrivate: true, blockBittorrent: true },
    });
    expect(bt.status).toBe(200);
    const third = await box.next();
    expect(third.revision).toBe(3);
    expect(third.state.routing.blockBittorrent).toBe(true);
    ws.send(JSON.stringify({ type: "ack", id: "a3", revision: 3, ok: true, errors: [] }));

    ws.send(
      JSON.stringify({
        type: "status",
        id: "s1",
        at: Date.now(),
        cpu: 7.5,
        memory: { total: 1024, used: 512 },
        load: [0.1, 0.2, 0.3],
        net: { rxBps: 100, txBps: 200 },
        uptime: 60,
        xray: { running: true, version: "v26.11.9" },
      }),
    );
    // 已应用 revision 与期望一致时，hello 不再触发全量下发
    ws.send(hello(3));
    ws.send(HEARTBEAT_PING);
    expect(await box.next()).toBe(HEARTBEAT_PONG);

    const detail = (await (await call(`/api/admin/nodes/${agent.nodeId}`, { cookie })).json()) as any;
    expect(detail).toMatchObject({
      enrolled: true,
      agentVersion: "v0.1.0",
      xrayVersion: "v26.11.9",
      live: { online: true, desiredRevision: 3, appliedRevision: 3, status: { cpu: 7.5 } },
    });
    expect(detail.inbounds[0].security).not.toHaveProperty("privateKey");
    expect(detail.inbounds[0].security.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // 克隆到同一节点的另一个端口：重新生成密钥
    const clone = await call(`/api/admin/inbounds/${detail.inbounds[0].id}/clone`, {
      method: "POST",
      cookie,
      body: { nodeId: agent.nodeId, port: 8443 },
    });
    expect(clone.status).toBe(201);
    const fourth = await box.next();
    expect(fourth.revision).toBe(4);
    expect(fourth.state.inbounds).toHaveLength(2);
    expect(fourth.state.inbounds[1].security.privateKey).not.toBe(fourth.state.inbounds[0].security.privateKey);

    // 重新接入后旧连接被断开
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    const tokenRes = (await (
      await call(`/api/admin/nodes/${agent.nodeId}/enrollment-token`, { method: "POST", cookie })
    ).json()) as any;
    const newAgent = await new TestAgent().init();
    expect((await newAgent.enroll(tokenRes.token)).status).toBe(200);
    expect(await closed).toBe(4001);
    // 旧密钥签名失效
    expect((await agent.connect()).status).toBe(401);
  });

  it("删除节点后其令牌与入站一并删除", async () => {
    expect((await call(`/api/admin/nodes/${agent.nodeId}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/nodes/${agent.nodeId}`, { cookie })).status).toBe(404);
    expect((await call("/api/admin/nodes", { cookie }).then((r) => r.json())) as any[]).toEqual([]);
  });
});
