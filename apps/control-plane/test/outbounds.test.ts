import { beforeAll, describe, expect, it } from "vitest";
import { connectedNode, hello } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

describe("V2-M1 自定义出站、受管节点链式与分层路由策略", () => {
  let cookie = "";

  beforeAll(async () => {
    cookie = await setupAdmin();
  });

  it("出站 CRUD、凭据脱敏回显、拒绝回环地址与删除引用保护", async () => {
    // 拒绝 SOCKS/HTTP 指向本机回环地址
    const badSocks = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: { name: "Bad", type: "socks", address: "127.0.0.1", port: 1080 },
    });
    expect(badSocks.status).toBe(400);

    // 创建 WireGuard (WARP) 出站
    const wgRes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: {
        name: "WARP",
        type: "wireguard",
        secretKey: "cF8yMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=",
        peerPublicKey: "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
        endpoint: "engage.cloudflareclient.com:2408",
        localAddresses: ["172.16.0.2/32"],
        reserved: [12, 34, 56],
        mtu: 1280,
      },
    });
    expect(wgRes.status).toBe(201);
    const { id: warpId } = (await wgRes.json()) as { id: string };

    // GET 列表不泄露明文私钥
    const list = (await (await call("/api/admin/outbounds", { cookie })).json()) as any[];
    const warp = list.find((o) => o.id === warpId);
    expect(warp).toBeDefined();
    expect(warp.config.hasSecretKey).toBe(true);
    expect(warp.config).not.toHaveProperty("secretKey");

    // 编辑留空 secretKey 时保留原私钥
    const patchRes = await call(`/api/admin/outbounds/${warpId}`, {
      method: "PATCH",
      cookie,
      body: {
        name: "WARP-Renamed",
        type: "wireguard",
        peerPublicKey: "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
        endpoint: "engage.cloudflareclient.com:2408",
        localAddresses: ["172.16.0.2/32"],
        reserved: [12, 34, 56],
        mtu: 1300,
      },
    });
    expect(patchRes.status).toBe(200);

    // 绑定到全局路由规则后拒绝删除出站并返回引用清单
    const ruleRes = await call("/api/admin/routing-rules", {
      method: "POST",
      cookie,
      body: {
        name: "OpenAI via WARP",
        enabled: true,
        priority: 10,
        match: { domains: ["geosite:openai"] },
        action: "outbound",
        outboundId: warpId,
      },
    });
    expect(ruleRes.status).toBe(201);
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    const delBlocked = await call(`/api/admin/outbounds/${warpId}`, { method: "DELETE", cookie });
    expect(delBlocked.status).toBe(409);
    const blockedBody = (await delBlocked.json()) as any;
    expect(blockedBody.error).toBe("outbound_in_use");
    expect(blockedBody.references.rules).toHaveLength(1);

    // 删除规则后可正常删除出站
    expect((await call(`/api/admin/routing-rules/${ruleId}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/outbounds/${warpId}`, { method: "DELETE", cookie })).status).toBe(200);
  });

  it("受管节点链式 A -> B（仅落地节点）、中继凭据轮换、目标变更联动与 DAG 环检测", async () => {
    const nodeA = await connectedNode(cookie, "Relay-A", "198.51.100.1", { capabilities: ["outbounds-v2"] });
    const nodeB = await connectedNode(cookie, "Landing-B", "203.0.113.2", { capabilities: ["outbounds-v2"] });

    // 给节点 A 与节点 B 各建一个 VLESS-Reality 入站
    const inARes = await call(`/api/admin/nodes/${nodeA.agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: {
        kind: "vless-reality",
        name: "Reality-A",
        port: 443,
        target: "www.example.com:443",
        serverNames: ["www.example.com"],
      },
    });
    expect(inARes.status).toBe(201);
    const { id: inAId } = (await inARes.json()) as { id: string };
    await nodeA.box.next();

    const inBRes = await call(`/api/admin/nodes/${nodeB.agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: {
        kind: "vless-reality",
        name: "Reality-B",
        port: 8443,
        target: "www.cloudflare.com:443",
        serverNames: ["www.cloudflare.com"],
      },
    });
    expect(inBRes.status).toBe(201);
    const { id: inBId } = (await inBRes.json()) as { id: string };
    await nodeB.box.next();

    // 创建无关的 WARP 出站，验证不会被下发给未引用它的节点 B
    const warpRes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: {
        name: "Unused-WARP",
        type: "wireguard",
        secretKey: "cF8yMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=",
        peerPublicKey: "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
        endpoint: "engage.cloudflareclient.com:2408",
        localAddresses: ["172.16.0.2/32"],
      },
    });
    expect(warpRes.status).toBe(201);

    // 创建指向节点 B 的受管链式出站 -> 节点 B 收到中继凭据
    const chainBRes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: {
        name: "Chain-to-B",
        type: "managed_chain",
        targetNodeId: nodeB.agent.nodeId,
        targetInboundId: inBId,
        ipPreference: "auto",
        useCdn: false,
      },
    });
    expect(chainBRes.status).toBe(201);
    const { id: chainBId } = (await chainBRes.json()) as { id: string };

    const landingState = await nodeB.box.next();
    expect(landingState.state.relayCredentials).toHaveLength(1);
    expect(landingState.state.relayCredentials[0]).toMatchObject({
      id: chainBId,
      inboundTag: inBId,
    });
    const relayCred1 = landingState.state.relayCredentials[0].credential;
    expect(landingState.state.outbounds).toBeUndefined(); // 不泄露未引用的 WARP 出站

    // 将 Chain-to-B 设为节点 A 的默认出站 -> 节点 A 收到合成的 vless 出站
    const setDefault = await call(`/api/admin/nodes/${nodeA.agent.nodeId}/default-outbound`, {
      method: "PATCH",
      cookie,
      body: { defaultOutboundId: chainBId },
    });
    expect(setDefault.status).toBe(200);
    const sourceState = await nodeA.box.next();
    expect(sourceState.state.defaultOutbound).toBe(chainBId);
    expect(sourceState.state.outbounds).toHaveLength(1);
    expect(sourceState.state.outbounds[0]).toMatchObject({
      tag: chainBId,
      type: "vless",
      address: "203.0.113.2",
      port: 8443,
      uuid: relayCred1,
    });

    // 尝试构造 A -> B -> A 成环：先建 Chain-to-A，再试图绑定到节点 B -> 被拒绝
    const chainARes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: {
        name: "Chain-to-A",
        type: "managed_chain",
        targetNodeId: nodeA.agent.nodeId,
        targetInboundId: inAId,
      },
    });
    expect(chainARes.status).toBe(201);
    const { id: chainAId } = (await chainARes.json()) as { id: string };
    await nodeA.box.next(); // nodeA 收到指向 A 的中继凭据

    const cycleRes = await call(`/api/admin/nodes/${nodeB.agent.nodeId}/default-outbound`, {
      method: "PATCH",
      cookie,
      body: { defaultOutboundId: chainAId },
    });
    expect(cycleRes.status).toBe(409);
    expect(((await cycleRes.json()) as any).error).toBe("routing_cycle");

    // 全局规则不能引用受管链式出站（会在目标节点形成自环）
    const globalCycle = await call("/api/admin/routing-rules", {
      method: "POST",
      cookie,
      body: {
        name: "Bad Global Chain",
        enabled: true,
        priority: 10,
        match: { domains: ["domain:example.com"] },
        action: "outbound",
        outboundId: chainBId,
      },
    });
    expect(globalCycle.status).toBe(409);
    expect(((await globalCycle.json()) as any).error).toBe("routing_cycle");

    // 尝试删除被引用的目标节点 B 或入站 B -> 被拒绝
    const delNodeB = await call(`/api/admin/nodes/${nodeB.agent.nodeId}`, { method: "DELETE", cookie });
    expect(delNodeB.status).toBe(409);
    expect(((await delNodeB.json()) as any).error).toBe("node_referenced_by_outbound");

    const delInB = await call(`/api/admin/inbounds/${inBId}`, { method: "DELETE", cookie });
    expect(delInB.status).toBe(409);
    expect(((await delInB.json()) as any).error).toBe("inbound_referenced_by_outbound");

    // 轮换中继凭据 -> 节点 B 与节点 A 同步更新到同一新凭据
    const rotRes = await call(`/api/admin/outbounds/${chainBId}/rotate-credential`, { method: "POST", cookie });
    expect(rotRes.status).toBe(200);
    const landingRot = await nodeB.box.next();
    const sourceRot = await nodeA.box.next();
    const relayCred2 = landingRot.state.relayCredentials[0].credential;
    expect(relayCred2).not.toBe(relayCred1);
    expect(sourceRot.state.outbounds[0].uuid).toBe(relayCred2);

    // 目标节点 B 修改入站端口 -> 源节点 A 自动重新合成并推送新端口
    const editInB = await call(`/api/admin/inbounds/${inBId}`, {
      method: "PATCH",
      cookie,
      body: {
        kind: "vless-reality",
        name: "Reality-B",
        port: 9443,
        target: "www.cloudflare.com:443",
        serverNames: ["www.cloudflare.com"],
      },
    });
    expect(editInB.status).toBe(200);
    await nodeB.box.next();
    const sourceAfterPort = await nodeA.box.next();
    expect(sourceAfterPort.state.outbounds[0].port).toBe(9443);

    // 节点 B 未加入任何节点组，不会出现在用户订阅中
    const gRes = (await (
      await call("/api/admin/node-groups", {
        method: "POST",
        cookie,
        body: { name: "EntryOnly", nodeIds: [nodeA.agent.nodeId] },
      })
    ).json()) as { id: string };
    const uRes = (await (
      await call("/api/admin/users", {
        method: "POST",
        cookie,
        body: {
          name: "Alice",
          quotaBytes: null,
          resetCycle: { type: "monthly", day: 1 },
          expiresAt: null,
          disabled: false,
          note: "",
          groupIds: [gRes.id],
        },
      })
    ).json()) as { id: string };
    const uDetail = (await (await call(`/api/admin/users/${uRes.id}`, { cookie })).json()) as {
      subscriptionToken: string;
    };
    const subRes = await call(`/s/${uDetail.subscriptionToken}?format=links`);
    const decoded = atob(await subRes.text());
    expect(decoded).toContain("Relay-A");
    expect(decoded).not.toContain("Landing-B");

    nodeA.ws.close();
    nodeB.ws.close();
  });

  it("v1 Agent 能力协商裁剪 v2 字段并在升级重连后下发完整状态", async () => {
    // 模拟未声明 capabilities 的 v1.0.0 Agent
    const v1Node = await connectedNode(cookie, "Legacy-V1", "198.51.100.9");
    const socksRes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: { name: "Socks-Up", type: "socks", address: "203.0.113.50", port: 1080 },
    });
    expect(socksRes.status).toBe(201);
    const { id: socksId } = (await socksRes.json()) as { id: string };

    // 绑定默认出站 -> v1 Agent 收到的 desired_state 裁剪掉所有 v2 字段
    await call(`/api/admin/nodes/${v1Node.agent.nodeId}/default-outbound`, {
      method: "PATCH",
      cookie,
      body: { defaultOutboundId: socksId },
    });
    const stripped = await v1Node.box.next();
    expect(stripped.state.outbounds).toBeUndefined();
    expect(stripped.state.defaultOutbound).toBeUndefined();
    expect(stripped.state.routingRules).toBeUndefined();
    expect(stripped.state.relayCredentials).toBeUndefined();

    // 管理界面详情标注 v2OutboundsUnsupported = true
    const detailV1 = (await (await call(`/api/admin/nodes/${v1Node.agent.nodeId}`, { cookie })).json()) as any;
    expect(detailV1.v2OutboundsUnsupported).toBe(true);

    // 节点升级至 v2 Agent 后重连并上报相同 revision + capabilities: ["outbounds-v2"]
    v1Node.ws.send(hello(stripped.revision, { agentVersion: "v2.0.0", capabilities: ["outbounds-v2"] }));
    const upgraded = await v1Node.box.next();
    expect(upgraded.state.defaultOutbound).toBe(socksId);
    expect(upgraded.state.outbounds).toHaveLength(1);

    const detailV2 = (await (await call(`/api/admin/nodes/${v1Node.agent.nodeId}`, { cookie })).json()) as any;
    expect(detailV2.v2OutboundsUnsupported).toBe(false);

    v1Node.ws.close();
  });
});
