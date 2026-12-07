import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import csrFixture from "../../../packages/protocol/fixtures/csr.json";
import acmeFixture from "../../../packages/protocol/fixtures/desired-state-acme.json";
import helloCert from "../../../packages/protocol/fixtures/hello-cert.json";
import { connectedNode, hello } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const LABEL = "k3x9p2m7";
const HOST = `${LABEL}.example.com`;
const CDN_HOST = `${LABEL}-cdn.example.com`;
const IP = "203.0.113.30";

const upstream = async (path = "/state") => (await fetch(`http://upstreams.test${path}`)).json() as Promise<any>;

async function fingerprint(pem: string) {
  const b64 = pem.match(/-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/)![1]!.replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", der))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const decodeLinks = (b64: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))).split("\n");

describe("ACME 证书签发（M4b）", { timeout: 30_000 }, () => {
  let cookie = "";
  let nodeId = "";
  let node: Awaited<ReturnType<typeof connectedNode>>;
  let token = "";
  let workflows: Awaited<ReturnType<typeof introspectWorkflow>>;

  /**
   * 模拟 Agent：自动回复 csr_request、对期望状态与 patch 回执；agentUntil 等待下一条指定类型的消息。
   * 连接建立后的消息都进入 received（不使用 inbox 的超时等待，避免超时后消息被丢弃）。
   */
  const received: any[] = [];
  let notify = () => {};
  function autoAgent(ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string" || !e.data.startsWith("{")) return;
      const msg = JSON.parse(e.data);
      if (msg.type === "csr_request") {
        ws.send(JSON.stringify({ type: "csr", id: crypto.randomUUID(), requestId: msg.id, csr: csrFixture.csr }));
      } else if (msg.type === "desired_state" || msg.type === "patch") {
        ws.send(JSON.stringify({ type: "ack", id: crypto.randomUUID(), revision: msg.revision, ok: true, errors: [] }));
      }
      received.push(msg);
      notify();
    });
  }
  let cursor = 0;
  async function agentUntil(type: string, match: (msg: any) => boolean = () => true, timeoutMs = 20_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (cursor < received.length) {
        const msg = received[cursor++];
        if (msg.type === type && match(msg)) return msg;
      }
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${type}`);
      await new Promise<void>((resolve) => {
        notify = resolve;
        setTimeout(resolve, 200);
      });
    }
  }

  let seen = 0;
  /** 等待新的签发实例完成，期间模拟 Agent 回复 CSR 与回执 */
  async function issued() {
    await expect.poll(async () => (await workflows.get()).length, { timeout: 5000 }).toBeGreaterThan(seen);
    const instances = await workflows.get();
    seen = instances.length;
    // 签发期间由 autoAgent 回复 CSR
    await instances.at(-1)!.waitForStatus("complete");
  }

  const proxies = async () => (parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any).proxies as any[];

  beforeAll(async () => {
    await upstream("/reset");
    workflows = await introspectWorkflow(env.CERTIFICATE_WORKFLOW);
    await workflows.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    cookie = await setupAdmin();
    node = await connectedNode(cookie, "Tokyo", IP, { selfSignedCertificate: helloCert.selfSignedCertificate });
    nodeId = node.agent.nodeId;
    node.ws.send(JSON.stringify({ type: "ack", id: "a0", revision: node.first.revision, ok: true, errors: [] }));
    autoAgent(node.ws);
    // 固定节点的 DNS 标识，使其与 fixture 中的 CSR 与证书一致
    await env.DB.prepare("UPDATE node SET dns_label = ? WHERE id = ?").bind(LABEL, nodeId).run();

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

  afterAll(async () => {
    await workflows.dispose();
  });

  it("没有 Zone 时不能创建经 CDN 的入站", async () => {
    for (const kind of ["vless-ws", "vless-xhttp"] as const) {
      const r = await call(`/api/admin/nodes/${nodeId}/inbounds`, {
        method: "POST",
        cookie,
        body: { kind, name: "CDN", port: 8443, path: "/cdn", cdn: true },
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "zone_required" });
    }
  });

  it("Zone 设置：校验令牌能看到该 Zone", async () => {
    const initial = (await (await call("/api/admin/settings/certificates", { cookie })).json()) as any;
    expect(initial).toEqual({ zone: null, acmeEnvironment: "production", tokenConfigured: true });
    const missing = await call("/api/admin/settings/certificates", {
      method: "PUT",
      cookie,
      body: { zone: "other.org", acmeEnvironment: "production" },
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "zone_not_found" });
  });

  it("配置 Zone 后签发证书：DNS 记录、CSR 由节点生成、TXT 记录清理；订阅在节点确认后切换", async () => {
    // 先建入站，再配置 Zone：只触发一次签发
    const hy = await call(`/api/admin/nodes/${nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { kind: "hysteria2", name: "Hy2", port: 443, hopPorts: null },
    });
    expect(hy.status).toBe(201);
    await agentUntil("desired_state");

    const saved = await call("/api/admin/settings/certificates", {
      method: "PUT",
      cookie,
      body: { zone: "Example.COM", acmeEnvironment: "production" },
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ zone: "example.com", acmeEnvironment: "production", tokenConfigured: true });

    // CDN 端口必须是 Cloudflare 支持的 HTTPS 端口
    for (const kind of ["vless-ws", "vless-xhttp"] as const) {
      const badPort = await call(`/api/admin/nodes/${nodeId}/inbounds`, {
        method: "POST",
        cookie,
        body: { kind, name: "CDN", port: 2054, path: "/cdn", cdn: true },
      });
      expect(await badPort.json()).toEqual({ error: "cdn_port" });
    }
    const ws = await call(`/api/admin/nodes/${nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { kind: "vless-ws", name: "CDN", port: 8443, path: "/cdn", cdn: true },
    });
    expect(ws.status).toBe(201);
    const xhttp = await call(`/api/admin/nodes/${nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: { kind: "vless-xhttp", name: "XCDN", port: 2053, path: "/xcdn", cdn: true },
    });
    expect(xhttp.status).toBe(201);

    // 签发完成前：TLS 入站仍按自签证书固定；经 CDN 的入站需要公共 CA 证书，暂不出现
    expect((await proxies()).map((p) => p.name)).toEqual(["Tokyo Hy2"]);
    expect((await proxies())[0]).toMatchObject({
      server: IP,
      fingerprint: await fingerprint(helloCert.selfSignedCertificate.pem),
    });

    await issued();
    const state = await agentUntil("desired_state", (m) => m.state.acmeCertificate);
    expect(state.state.acmeCertificate.pem).toContain("BEGIN CERTIFICATE");
    expect(
      state.state.inbounds.filter((i: any) => i.security.type === "tls").map((i: any) => i.security.certificate),
    ).toEqual([{ source: "acme" }, { source: "acme" }, { source: "acme" }]);

    const up = await upstream();
    const records = up.records.map((r: any) => [r.type, r.name, r.content, r.proxied]);
    expect(records).toEqual(
      expect.arrayContaining([
        ["A", HOST, IP, false],
        ["A", CDN_HOST, IP, true],
      ]),
    );
    // dns-01 的 TXT 记录已清理
    expect(up.records.filter((r: any) => r.type === "TXT")).toEqual([]);
    expect(up.orders.at(-1)).toMatchObject({ names: [HOST, CDN_HOST], status: "valid" });
    expect(up.orders.at(-1).csr).toBeTruthy();

    // 节点确认应用后，订阅改用域名与公共 CA 校验
    await expect
      .poll(async () => (await proxies()).map((p) => p.name), { timeout: 5000 })
      .toEqual(["Tokyo Hy2", "Tokyo CDN", "Tokyo XCDN"]);
    const [hy2, cdn, xcdn] = await proxies();
    expect(hy2).toMatchObject({ server: HOST, sni: HOST });
    expect(hy2.fingerprint).toBeUndefined();
    expect(cdn).toMatchObject({ server: CDN_HOST, port: 8443, servername: CDN_HOST });
    expect(xcdn).toMatchObject({
      server: CDN_HOST,
      port: 2053,
      servername: CDN_HOST,
      network: "xhttp",
      "xhttp-opts": { host: CDN_HOST, path: "/xcdn", mode: "packet-up" },
    });
    // 分享链接：公共 CA 证书的 VLESS + WS / XHTTP 也可以输出，XHTTP 经 CDN 使用 packet-up
    const links = decodeLinks(await (await call(`/s/${token}?format=links`)).text());
    expect(links).toHaveLength(3);
    expect(links[1]).toContain(`@${CDN_HOST}:8443`);
    expect(links[2]).toContain(`@${CDN_HOST}:2053`);
    expect(new URL(links[2]!).searchParams.get("mode")).toBe("packet-up");
    expect(links.join("\n")).not.toContain("pinSHA256");
    // sing-box 仍过滤 XHTTP
    const sb = JSON.parse(await (await call(`/s/${token}?format=sing-box`)).text());
    expect(sb.outbounds.filter((o: any) => o.server).map((o: any) => o.tag)).toEqual(["Tokyo Hy2", "Tokyo CDN"]);

    const detail = (await (await call(`/api/admin/nodes/${nodeId}`, { cookie })).json()) as any;
    expect(detail.dns).toEqual({ hostname: HOST, cdnHostname: CDN_HOST });
    expect(detail.acmeCertificate).toMatchObject({ dnsNames: [HOST, CDN_HOST], staging: false });
    expect(detail.acmeCertificate.deployedAt).toBeTruthy();
    expect(detail.certificateJob).toMatchObject({ status: "complete", error: null });
  });

  it("证书有效期充足时不重复签发", async () => {
    const r = await call(`/api/admin/nodes/${nodeId}`, { cookie });
    expect(r.status).toBe(200);
    const before = seen;
    // 节点重连（hello）会检查证书，但不会重新签发
    node.ws.send(hello(999, { selfSignedCertificate: helloCert.selfSignedCertificate }));
    await agentUntil("desired_state");
    await new Promise((r) => setTimeout(r, 300));
    expect((await workflows.get()).length).toBe(before);
  });

  it("切换到 staging：重新签发，订阅按叶子证书指纹固定，经 CDN 的入站被剔除", async () => {
    const r = await call("/api/admin/settings/certificates", {
      method: "PUT",
      cookie,
      body: { zone: "example.com", acmeEnvironment: "staging" },
    });
    expect(r.status).toBe(200);
    await issued();
    // 假 CA 签出的是 fixture 中的证书链
    const leaf = await fingerprint(acmeFixture.state.acmeCertificate.pem);
    await expect.poll(async () => (await proxies()).map((p) => p.name), { timeout: 5000 }).toEqual(["Tokyo Hy2"]);
    expect((await proxies())[0]).toMatchObject({ server: HOST, sni: HOST, fingerprint: leaf });
  });

  it("移除 Zone：删除签发的证书与 DNS 记录，回到自签证书", async () => {
    const r = await call("/api/admin/settings/certificates", {
      method: "PUT",
      cookie,
      body: { zone: null, acmeEnvironment: "staging" },
    });
    expect(r.status).toBe(200);
    const state = await agentUntil("desired_state");
    expect(state.state.acmeCertificate).toBeUndefined();
    expect(state.state.inbounds.find((i: any) => i.protocol === "hysteria2").security.certificate).toEqual({
      source: "self-signed",
    });
    expect((await proxies())[0]).toMatchObject({ server: IP });
    await expect.poll(async () => (await upstream()).records.length, { timeout: 5000 }).toBe(0);
  });
});
