import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { app } from "../src/worker/app.ts";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

const userBody = (groupIds: string[], extra: Record<string, unknown> = {}) => ({
  name: "Bob",
  quotaBytes: 1024 ** 3,
  resetCycle: { type: "monthly", day: 1 },
  expiresAt: null,
  disabled: false,
  note: "",
  groupIds,
  ...extra,
});

const decodeLinks = (b64: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))).split("\n");

describe("订阅与用户门户", () => {
  let cookie = "";
  let token = "";
  let userId = "";
  let groupId = "";

  beforeAll(async () => {
    cookie = await setupAdmin();
    const { agent, ws } = await connectedNode(cookie, "Tokyo");
    ws.close();
    await call(`/api/admin/nodes/${agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: {
        kind: "vless-reality",
        name: "Reality",
        port: 443,
        target: "www.example.com:443",
        serverNames: ["www.example.com"],
      },
    });
    groupId = (
      (await (
        await call("/api/admin/node-groups", { method: "POST", cookie, body: { name: "All", nodeIds: [agent.nodeId] } })
      ).json()) as any
    ).id;
    userId = (
      (await (await call("/api/admin/users", { method: "POST", cookie, body: userBody([groupId]) })).json()) as any
    ).id;
    token = ((await (await call(`/api/admin/users/${userId}`, { cookie })).json()) as any).subscriptionToken;
  });

  it("未知令牌返回 404", async () => {
    expect((await call("/s/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
    expect((await call("/s/x")).status).toBe(404);
    expect((await call("/api/portal/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
  });

  it("默认输出 Base64 分享链接，带订阅响应头", async () => {
    const res = await call(`/s/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("subscription-userinfo")).toBe(`upload=0; download=0; total=${1024 ** 3}; expire=0`);
    expect(res.headers.get("profile-update-interval")).toBe("12");
    expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''AirNode.txt");
    const [link] = decodeLinks(await res.text());
    expect(link).toMatch(/^vless:\/\/[0-9a-f-]{36}@203\.0\.113\.10:443\?/);
    expect(link).toContain("#Tokyo%20Reality");
  });

  it("浏览器打开订阅地址时跳转到用户门户", async () => {
    // 测试环境的资源路由会把导航请求（Accept: text/html）交给静态资源，绕过 run_worker_first；
    // 这里直接调用 Worker 的 Hono 应用
    const accept = "text/html,application/xhtml+xml,*/*;q=0.8";
    const get = (path: string) =>
      app.request(path, { headers: { accept, "user-agent": "Mozilla/5.0 Safari/605.1.15" } }, env);
    const browser = await get(`/s/${token}`);
    expect(browser.status).toBe(302);
    expect(browser.headers.get("location")).toBe(`/u/${token}`);
    // 显式指定格式时仍返回订阅内容
    expect((await get(`/s/${token}?format=links`)).status).toBe(200);
    // 未知令牌不跳转
    expect((await get("/s/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
  });

  it("按 User-Agent 与 ?format= 选择格式", async () => {
    const mihomo = await call(`/s/${token}`, { headers: { "user-agent": "clash-verge/v2.4.0" } });
    expect(mihomo.headers.get("content-type")).toContain("yaml");
    expect((parse(await mihomo.text()) as any).proxies[0]).toMatchObject({ name: "Tokyo Reality", type: "vless" });

    const singBox = await call(`/s/${token}?format=sing-box`, { headers: { "user-agent": "clash-verge" } });
    const sb = JSON.parse(await singBox.text());
    expect(sb.outbounds.some((o: any) => o.type === "vless" && o.server === "203.0.113.10")).toBe(true);

    const xray = await call(`/s/${token}`, { headers: { "user-agent": "v2rayNG/1.10.20" } });
    const configs = JSON.parse(await xray.text());
    expect(configs[0].remarks).toBe("Tokyo Reality");
    expect(configs[0].outbounds[0]).toMatchObject({ tag: "proxy", protocol: "vless" });
  });

  it("管理员覆盖模板后按覆盖渲染；非法模板被拒绝；删除后恢复内置", async () => {
    const bad = await call("/api/admin/subscription-templates/sing-box", {
      method: "PUT",
      cookie,
      body: { body: JSON.stringify({ outbounds: [] }) },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "missing_all_placeholder" });

    const custom = "mode: global\nproxy-groups:\n  - name: G\n    type: select\n    include-all-proxies: true\n";
    expect(
      (await call("/api/admin/subscription-templates/mihomo", { method: "PUT", cookie, body: { body: custom } }))
        .status,
    ).toBe(200);
    const doc = parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any;
    expect(doc.mode).toBe("global");
    expect(doc.proxies).toHaveLength(1);

    const list = (await (await call("/api/admin/subscription-templates", { cookie })).json()) as any[];
    expect(list.find((t) => t.format === "mihomo").override).toBe(custom);

    await call("/api/admin/subscription-templates/mihomo", { method: "DELETE", cookie });
    expect((parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any).mode).toBe("rule");
  });

  it("不可用用户返回同格式的占位节点", async () => {
    await call(`/api/admin/users/${userId}`, { method: "PUT", cookie, body: userBody([groupId], { disabled: true }) });
    const doc = parse(await (await call(`/s/${token}?format=mihomo`)).text()) as any;
    expect(doc.proxies).toHaveLength(1);
    expect(doc.proxies[0].name).toBe("⚠️ 用户已禁用");
    expect(doc.proxies[0].server).toBe("127.0.0.1");

    const expire = Date.now() - 1000;
    await call(`/api/admin/users/${userId}`, {
      method: "PUT",
      cookie,
      body: userBody([groupId], { expiresAt: expire }),
    });
    const res = await call(`/s/${token}`);
    expect(decodeLinks(await res.text())[0]).toContain(encodeURIComponent("⚠️ 已到期"));
    expect(res.headers.get("subscription-userinfo")).toContain(`expire=${Math.floor(expire / 1000)}`);

    const portalRes = await call(`/api/portal/${token}`);
    expect(portalRes.headers.get("cache-control")).toBe("no-store");
    expect(portalRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const portal = (await portalRes.json()) as any;
    expect(portal).toMatchObject({ name: "Bob", status: "expired", usageBytes: 0, quotaBytes: 1024 ** 3 });

    // 有效但没有授权任何节点组：占位节点
    await call(`/api/admin/users/${userId}`, { method: "PUT", cookie, body: userBody([]) });
    const sb = JSON.parse(await (await call(`/s/${token}?format=sing-box`)).text());
    expect(sb.outbounds.at(-1).tag).toBe("⚠️ 暂无可用节点");
    expect(sb.outbounds.find((o: any) => o.tag === "proxy").outbounds).toEqual(["auto", "⚠️ 暂无可用节点"]);
  });

  it("重置令牌后旧订阅地址立即失效", async () => {
    const res = (await (
      await call(`/api/admin/users/${userId}/reset-token`, { method: "POST", cookie })
    ).json()) as any;
    expect((await call(`/s/${token}`)).status).toBe(404);
    expect((await call(`/api/portal/${token}`)).status).toBe(404);
    expect((await call(`/s/${res.subscriptionToken}`)).status).toBe(200);
  });
});
