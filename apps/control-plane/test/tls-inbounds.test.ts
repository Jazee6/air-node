import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import helloCert from "../../../packages/protocol/fixtures/hello-cert.json";
import { connectedNode, hello } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const cert = helloCert.selfSignedCertificate;

async function fingerprint(pem: string) {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", der))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const decodeLinks = (b64: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))).split("\n");

const reality = {
  kind: "vless-reality",
  name: "Reality",
  port: 443,
  target: "www.example.com:443",
  serverNames: ["www.example.com"],
};

describe("TLS 入站与自签证书（M4a）", () => {
  let cookie = "";
  let nodeId = "";
  let box: Awaited<ReturnType<typeof connectedNode>>["box"];
  let ws: WebSocket;
  const ids: Record<string, string> = {};

  const create = (body: Record<string, unknown>, node = nodeId) =>
    call(`/api/admin/nodes/${node}/inbounds`, { method: "POST", cookie, body });

  beforeAll(async () => {
    cookie = await setupAdmin();
    const node = await connectedNode(cookie, "Tokyo", "203.0.113.10", { selfSignedCertificate: cert });
    nodeId = node.agent.nodeId;
    box = node.box;
    ws = node.ws;
    ws.send(JSON.stringify({ type: "ack", id: "a1", revision: node.first.revision, ok: true, errors: [] }));
  });

  it("hello 上报的自签证书被保存，详情中展示指纹", async () => {
    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(detail.certificate).toMatchObject({
      source: "self-signed",
      hostname: cert.serverName,
      fingerprintSha256: await fingerprint(cert.pem),
    });
  });

  it("创建各类入站：TCP 与 UDP 端口互不冲突，期望状态带端口跳跃、不含控制面专属字段", async () => {
    const r = await create(reality);
    expect(r.status).toBe(201);
    ids.reality = ((await r.json()) as any).id;
    await box.next();

    // Hysteria2 是 UDP：可以与 Reality 共用 443
    const hy = await create({ kind: "hysteria2", name: "Hy2", port: 443, hopPorts: { start: 20000, end: 20100 } });
    expect(hy.status).toBe(201);
    ids.hy = ((await hy.json()) as any).id;
    const state = (await box.next()).state;
    const hyInbound = state.inbounds.find((i: any) => i.tag === ids.hy);
    expect(hyInbound).toEqual({
      tag: ids.hy,
      protocol: "hysteria2",
      port: 443,
      transport: { type: "hysteria", hopPorts: { start: 20000, end: 20100 } },
      security: { type: "tls", certificate: { source: "self-signed" } },
      flow: "",
    });

    // 另一个 UDP 入站落在跳跃范围内：冲突
    const overlap = await create({ kind: "hysteria2", name: "Hy2b", port: 20050, hopPorts: null });
    expect(overlap.status).toBe(409);
    expect(await overlap.json()).toEqual({ error: "port_conflict" });
    // 跳跃范围不得使用 < 1024 特权端口或覆盖 10085 保留端口
    expect(
      (await create({ kind: "hysteria2", name: "Hy2priv", port: 8443, hopPorts: { start: 400, end: 500 } })).status,
    ).toBe(400);
    expect(
      (await create({ kind: "hysteria2", name: "Hy2api", port: 8443, hopPorts: { start: 10000, end: 10100 } })).status,
    ).toBe(400);
    // 跳跃范围与已有跳跃范围重叠：冲突
    const cover = await create({ kind: "hysteria2", name: "Hy2c", port: 8443, hopPorts: { start: 20050, end: 20200 } });
    expect(cover.status).toBe(409);
    // TCP 上的 443 已被 Reality 占用
    expect((await create({ kind: "vless-xhttp", name: "X", port: 443, path: "/x" })).status).toBe(409);

    const xhttp = await create({ kind: "vless-xhttp", name: "XHTTP", port: 8443, path: "/a1b2c3" });
    expect(xhttp.status).toBe(201);
    ids.xhttp = ((await xhttp.json()) as any).id;
    const x = (await box.next()).state.inbounds.find((i: any) => i.tag === ids.xhttp);
    expect(x).toMatchObject({ protocol: "vless", transport: { type: "xhttp", path: "/a1b2c3" }, flow: "" });

    const wsIn = await create({ kind: "vless-ws", name: "WS", port: 2053, path: "/ws" });
    expect(wsIn.status).toBe(201);
    ids.ws = ((await wsIn.json()) as any).id;
    await box.next();

    expect((await create({ kind: "vless-ws", name: "Bad", port: 2054, path: "no-slash" })).status).toBe(400);
  });

  it("编辑时类型不可更改；可修改端口跳跃范围", async () => {
    const mismatch = await call(`/api/admin/inbounds/${ids.hy}`, {
      method: "PATCH",
      cookie,
      body: { kind: "vless-ws", name: "Hy2", port: 443, path: "/x" },
    });
    expect(mismatch.status).toBe(400);
    const ok = await call(`/api/admin/inbounds/${ids.hy}`, {
      method: "PATCH",
      cookie,
      body: { kind: "hysteria2", name: "Hy2", port: 443, hopPorts: null },
    });
    expect(ok.status).toBe(200);
    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    const hy = detail.inbounds.find((i: any) => i.id === ids.hy);
    expect(hy).toMatchObject({ kind: "hysteria2", network: "udp", transport: { type: "hysteria", hopPorts: null } });
    // 端口跳跃范围随期望状态下发：去掉后节点上的转发随之删除
    const pushed = (await box.next()).state.inbounds.find((i: any) => i.tag === ids.hy);
    expect(pushed.transport).toEqual({ type: "hysteria" });
  });

  it("订阅按能力矩阵输出，按指纹或内联 PEM 固定自签证书", async () => {
    const groupId = (
      (await (
        await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "All", nodeIds: [nodeId] } })
      ).json()) as any
    ).id;
    const userId = (
      (await (
        await call("/api/admin/users", {
          method: "POST",
          cookie,
          body: {
            name: "Alice",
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
    const user = (await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any;
    const pin = await fingerprint(cert.pem);

    // 分享链接：Reality 与 hysteria2://（pinSHA256）；自签证书的 VLESS-TLS 被剔除
    const links = decodeLinks(await (await call(`/s/${user.subscriptionToken}?format=links`)).text());
    expect(links).toHaveLength(2);
    const credential = links[0]!.match(/^vless:\/\/([0-9a-f-]{36})@/)![1];
    expect(links[1]).toBe(
      `hysteria2://${credential}@203.0.113.10:443/?sni=${cert.serverName}&pinSHA256=${pin}#${encodeURIComponent("Tokyo Hy2")}`,
    );

    // sing-box：没有 XHTTP；Hysteria2 与 WS 以内联 PEM 固定
    const sb = JSON.parse(await (await call(`/s/${user.subscriptionToken}?format=sing-box`)).text());
    const tags = sb.outbounds.filter((o: any) => o.server).map((o: any) => o.tag);
    expect(tags).toEqual(["Tokyo Reality", "Tokyo Hy2", "Tokyo WS"]);
    const sbHy = sb.outbounds.find((o: any) => o.tag === "Tokyo Hy2");
    expect(sbHy).toMatchObject({ type: "hysteria2", password: credential });
    expect(sbHy.tls.certificate).toBe(cert.pem.trim());

    // mihomo：全部入站，fingerprint 为叶子证书 SHA-256
    const mihomo = (parse(await (await call(`/s/${user.subscriptionToken}?format=mihomo`)).text()) as any).proxies;
    expect(mihomo.map((p: any) => p.name)).toEqual(["Tokyo Reality", "Tokyo Hy2", "Tokyo XHTTP", "Tokyo WS"]);
    expect(mihomo.slice(1).every((p: any) => p.fingerprint === pin)).toBe(true);

    // Xray JSON：pinnedPeerCertSha256
    const xray = JSON.parse(await (await call(`/s/${user.subscriptionToken}?format=xray`)).text());
    expect(xray).toHaveLength(4);
    expect(xray[1].outbounds[0].streamSettings.tlsSettings.pinnedPeerCertSha256).toBe(pin);
  });

  it("节点没有上报证书时，TLS 入站既不下发到节点，也不出现在订阅中；上报后随即生效", async () => {
    const other = await connectedNode(cookie, "Osaka", "203.0.113.20");
    const osaka = other.agent.nodeId;
    other.ws.send(JSON.stringify({ type: "ack", id: "o1", revision: other.first.revision, ok: true, errors: [] }));
    expect((await create({ kind: "hysteria2", name: "Hy2", port: 443, hopPorts: null }, osaka)).status).toBe(201);
    // 旧版 Agent 无法渲染 TLS 入站：hy2 不进入期望状态，只有随后创建的 Reality 触发推送
    expect((await create({ ...reality, port: 8443 }, osaka)).status).toBe(201);
    const pushed = await other.box.next();
    expect(pushed.state.inbounds.map((i: any) => i.protocol)).toEqual(["vless"]);
    other.ws.send(JSON.stringify({ type: "ack", id: "o2", revision: pushed.revision, ok: true, errors: [] }));

    const groupId = (
      (await (
        await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "Osaka", nodeIds: [osaka] } })
      ).json()) as any
    ).id;
    const userId = (
      (await (
        await call("/api/admin/users", {
          method: "POST",
          cookie,
          body: {
            name: "Bob",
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
    const names = async () =>
      ((parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any).proxies as any[]).map((p) => p.name);
    expect(await names()).toEqual(["Osaka Reality"]);
    // 授权 Bob 触发一次用户 patch
    const patch = await other.box.next();
    expect(patch).toMatchObject({ type: "patch", baseRevision: pushed.revision });
    other.ws.send(JSON.stringify({ type: "ack", id: "o3", revision: patch.revision, ok: true, errors: [] }));

    // 升级后的 Agent 在 hello 中上报证书：收到包含 hy2 的新 revision，订阅随之输出
    other.ws.send(hello(patch.revision, { selfSignedCertificate: cert }));
    const upgraded = await other.box.next();
    expect(upgraded).toMatchObject({ type: "desired_state", revision: patch.revision + 1 });
    expect(upgraded.state.inbounds.map((i: any) => i.protocol)).toEqual(["hysteria2", "vless"]);
    expect(await names()).toEqual(["Osaka Hy2", "Osaka Reality"]);
    other.ws.close();
  });
});
