import { HEADER_NODE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signingPayload } from "@airnode/protocol";
import { call } from "./helpers.ts";

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export class TestAgent {
  keys!: CryptoKeyPair;
  publicKey = "";
  nodeId = "";

  async init() {
    this.keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    this.publicKey = b64url((await crypto.subtle.exportKey("raw", this.keys.publicKey)) as ArrayBuffer);
    return this;
  }

  enroll(token: string, extra: Record<string, unknown> = {}) {
    return call("/agent/v1/enroll", {
      method: "POST",
      body: { token, publicKey: this.publicKey, hostname: "vps-1", os: "debian 12", arch: "amd64", ...extra },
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

  async reportIp(ip: string) {
    const { upgrade: _, ...headers } = await this.signedHeaders("/agent/v1/ip");
    return call("/agent/v1/ip", { method: "POST", headers: { ...headers, "cf-connecting-ip": ip } });
  }

  async clearIp(family: "ipv4" | "ipv6", callerIp: string) {
    const path = `/agent/v1/ip/${family}`;
    const { upgrade: _, ...headers } = await this.signedHeaders(path);
    return call(path, { method: "DELETE", headers: { ...headers, "cf-connecting-ip": callerIp } });
  }
}

/** 收集 WebSocket 消息，按需等待下一条 */
export function inbox(ws: WebSocket) {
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

export const hello = (revision: number, extra: Record<string, unknown> = {}) =>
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
    ...extra,
  });

/** 创建节点、接入并建立 WebSocket，返回已收到首个全量期望状态的连接 */
export async function connectedNode(
  cookie: string,
  name = "Node",
  ip = "203.0.113.10",
  helloExtra: Record<string, unknown> = {},
) {
  const res = (await (await call("/api/admin/nodes", { method: "POST", cookie, body: { name } })).json()) as any;
  const agent = await new TestAgent().init();
  agent.nodeId = res.id;
  if ((await agent.enroll(res.enrollment.token)).status !== 200) throw new Error("enroll failed");
  const conn = await agent.connect({ ...(await agent.signedHeaders("/agent/v1/connect")), "cf-connecting-ip": ip });
  const ws = conn.webSocket!;
  ws.accept();
  const box = inbox(ws);
  ws.send(hello(0, helloExtra));
  const first = await box.next();
  return { agent, ws, box, first };
}
