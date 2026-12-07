import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import helloCert from "../../../packages/protocol/fixtures/hello-cert.json";
import { TestAgent, connectedNode, hello, inbox } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const IPV4 = "203.0.113.40";
const IPV6 = "2001:db8::40";
const IPV4_NEW = "203.0.113.41";
const LABEL = "ds12ab34";
const DIRECT_HOST = `${LABEL}.example.com`;
const CDN_HOST = `${LABEL}-cdn.example.com`;

const upstream = async (path = "/state") => (await fetch(`http://upstreams.test${path}`)).json() as Promise<any>;

const decodeLinks = (b64: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))).split("\n");

describe("双栈公网地址、DNS 与订阅（ADR-0010）", () => {
  let cookie = "";
  let nodeId = "";
  let agent!: TestAgent;
  let token = "";

  const mihomoProxies = async () =>
    (parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any).proxies as any[];

  beforeAll(async () => {
    await upstream("/reset");
    cookie = await setupAdmin();
    const conn = await connectedNode(cookie, "Tokyo", IPV4, {
      selfSignedCertificate: helloCert.selfSignedCertificate,
    });
    agent = conn.agent;
    nodeId = agent.nodeId;
    conn.ws.close();
    await env.DB.prepare("UPDATE node SET dns_label = ? WHERE id = ?").bind(LABEL, nodeId).run();

    // 创建一个 VLESS-Reality 和一个 Hysteria2（自签）
    expect(
      (
        await call(`/api/admin/nodes/${nodeId}/inbounds`, {
          method: "POST",
          cookie,
          body: {
            kind: "vless-reality",
            name: "Reality",
            port: 443,
            target: "www.example.com:443",
            serverNames: ["www.example.com"],
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(`/api/admin/nodes/${nodeId}/inbounds`, {
          method: "POST",
          cookie,
          body: { kind: "hysteria2", name: "Hy2", port: 443, hopPorts: null },
        })
      ).status,
    ).toBe(201);

    const group = (await (
      await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "All", nodeIds: [nodeId] } })
    ).json()) as any;
    const user = (await (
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
          groupIds: [group.id],
        },
      })
    ).json()) as any;
    token = ((await (await call(`/api/admin/users/${user.id}`, { cookie })).json()) as any).subscriptionToken;
  });

  it("单栈 IPv4 节点保持原有代理名称与单地址展示", async () => {
    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(detail.publicIpv4).toBe(IPV4);
    expect(detail.publicIpv6).toBeNull();

    const proxies = await mihomoProxies();
    expect(proxies.map((p) => [p.name, p.server])).toEqual([
      ["Tokyo Reality", IPV4],
      ["Tokyo Hy2", IPV4],
    ]);
  });

  it("验真端点校验签名与 cf-connecting-ip，双栈后纯 IP 订阅拆为 IPv4/IPv6 两条", async () => {
    // 无签名拒绝
    expect((await call("/agent/v1/ip", { method: "POST", headers: { "cf-connecting-ip": IPV6 } })).status).toBe(401);
    // 无效或 IPv4 映射的 IP 拒绝
    expect((await agent.reportIp("not-an-ip")).status).toBe(400);
    expect((await agent.reportIp("::::")).status).toBe(400);
    expect((await agent.reportIp("::ffff:203.0.113.1")).status).toBe(400);

    // 上报 IPv6：写入 publicIpv6，保留 publicIpv4
    const r6 = await agent.reportIp(IPV6);
    expect(r6.status).toBe(200);
    expect(await r6.json()).toEqual({ family: "ipv6", ip: IPV6, changed: true });

    // 重复上报同一 IPv6：幂等，changed 为 false
    const r6Again = await agent.reportIp(IPV6);
    expect(await r6Again.json()).toEqual({ family: "ipv6", ip: IPV6, changed: false });

    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(detail.publicIpv4).toBe(IPV4);
    expect(detail.publicIpv6).toBe(IPV6);

    // mihomo：IPv4 在前，IPv6 在后
    const proxies = await mihomoProxies();
    expect(proxies.map((p) => [p.name, p.server])).toEqual([
      ["Tokyo Reality IPv4", IPV4],
      ["Tokyo Reality IPv6", IPV6],
      ["Tokyo Hy2 IPv4", IPV4],
      ["Tokyo Hy2 IPv6", IPV6],
    ]);

    // 分享链接中 IPv6 自动加方括号
    const links = decodeLinks(await (await call(`/s/${token}?format=links`)).text());
    expect(links.some((l) => l.includes(`@[${IPV6}]:443`) && l.endsWith("#Tokyo%20Reality%20IPv6"))).toBe(true);
    expect(links.some((l) => l.includes(`@[${IPV6}]:443`) && l.endsWith("#Tokyo%20Hy2%20IPv6"))).toBe(true);
  });

  it("配置 Zone 后同步 A 与 AAAA 记录；Reality 切为直连域名，自签 TLS 仍保持纯 IP 拆分", async () => {
    const saved = await call("/api/admin/settings/certificates", {
      method: "PUT",
      cookie,
      body: { zone: "example.com", acmeEnvironment: "production" },
    });
    expect(saved.status).toBe(200);

    // 等待直连 DNS 记录同步完成（A + AAAA 同时存在）
    await expect
      .poll(async () => (await upstream()).records.filter((r: any) => r.name === DIRECT_HOST))
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "A", content: IPV4, proxied: false }),
          expect.objectContaining({ type: "AAAA", content: IPV6, proxied: false }),
        ]),
      );

    // 添加 CDN 入站后，CDN 主机名同样维护 A + AAAA（proxied: true）
    expect(
      (
        await call(`/api/admin/nodes/${nodeId}/inbounds`, {
          method: "POST",
          cookie,
          body: { kind: "vless-ws", name: "CDN", port: 8443, path: "/cdn", cdn: true },
        })
      ).status,
    ).toBe(201);
    await expect
      .poll(async () => (await upstream()).records.filter((r: any) => r.name === CDN_HOST))
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "A", content: IPV4, proxied: true }),
          expect.objectContaining({ type: "AAAA", content: IPV6, proxied: true }),
        ]),
      );

    // Reality 已收敛为单条直连域名；Hysteria2 尚无 ACME 证书，仍拆为 IPv4/IPv6
    const proxies = await mihomoProxies();
    expect(proxies.map((p) => [p.name, p.server])).toEqual([
      ["Tokyo Reality", DIRECT_HOST],
      ["Tokyo Hy2 IPv4", IPV4],
      ["Tokyo Hy2 IPv6", IPV6],
    ]);

    // IPv4 轮换时只更新 A 记录，保留 AAAA 记录
    expect((await agent.reportIp(IPV4_NEW)).status).toBe(200);
    await expect
      .poll(async () => (await upstream()).records.filter((r: any) => r.name === DIRECT_HOST))
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "A", content: IPV4_NEW, proxied: false }),
          expect.objectContaining({ type: "AAAA", content: IPV6, proxied: false }),
        ]),
      );
  });

  it("清理缺失协议族：禁止用同协议族清理自身；清理后删除对应 DNS 记录并退回单栈命名", async () => {
    // 缺少 cf-connecting-ip 时 fail-closed 返回 400
    const { upgrade: _, ...clearHeaders } = await agent.signedHeaders("/agent/v1/ip/ipv6");
    expect((await call("/agent/v1/ip/ipv6", { method: "DELETE", headers: clearHeaders })).status).toBe(400);
    // 通过 IPv6 请求清理 IPv6 被拒绝
    expect((await agent.clearIp("ipv6", IPV6)).status).toBe(409);

    // 通过 IPv4 请求清理 IPv6 成功
    const cleared = await agent.clearIp("ipv6", IPV4_NEW);
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ family: "ipv6", cleared: true });

    // AAAA 记录被删除，A 记录保留
    await expect
      .poll(async () => (await upstream()).records.filter((r: any) => r.name === DIRECT_HOST).map((r: any) => r.type))
      .toEqual(["A"]);
    await expect
      .poll(async () => (await upstream()).records.filter((r: any) => r.name === CDN_HOST).map((r: any) => r.type))
      .toEqual(["A"]);

    // 移除 Zone 后 dnsSyncedZone 被清空，Reality 回退为单栈纯 IP（无后缀）
    expect(
      (
        await call("/api/admin/settings/certificates", {
          method: "PUT",
          cookie,
          body: { zone: null, acmeEnvironment: "production" },
        })
      ).status,
    ).toBe(200);

    const proxies = await mihomoProxies();
    expect(proxies.map((p) => [p.name, p.server])).toEqual([
      ["Tokyo Reality", IPV4_NEW],
      ["Tokyo Hy2", IPV4_NEW],
    ]);
  });

  it("重新接入时清空旧双栈地址与 DNS 同步状态；纯 IPv6 节点正常工作", async () => {
    // 先把双栈写满
    expect((await agent.reportIp(IPV6)).status).toBe(200);
    const before = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(before.publicIpv4).toBe(IPV4_NEW);
    expect(before.publicIpv6).toBe(IPV6);

    // 生成新接入令牌并重新接入
    const tokRes = (await (
      await call(`/api/admin/nodes/${nodeId}/enrollment-token`, { method: "POST", cookie })
    ).json()) as any;
    const nextAgent = await new TestAgent().init();
    nextAgent.nodeId = nodeId;
    expect((await nextAgent.enroll(tokRes.token)).status).toBe(200);

    const afterEnroll = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(afterEnroll.publicIpv4).toBeNull();
    expect(afterEnroll.publicIpv6).toBeNull();

    // 新节点仅通过 IPv6 建连（模拟纯 IPv6 节点 / 旧版 Agent）
    const conn = await nextAgent.connect({
      ...(await nextAgent.signedHeaders("/agent/v1/connect")),
      "cf-connecting-ip": IPV6,
    });
    expect(conn.status).toBe(101);
    const ws = conn.webSocket!;
    ws.accept();
    const box = inbox(ws);
    ws.send(hello(0));
    await box.next();
    ws.close();

    const afterV6 = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(afterV6.publicIpv4).toBeNull();
    expect(afterV6.publicIpv6).toBe(IPV6);

    // 纯 IPv6 单栈节点不加后缀
    const proxies = await mihomoProxies();
    expect(proxies.map((p) => [p.name, p.server])).toEqual([["Tokyo Reality", IPV6]]);
  });
});
