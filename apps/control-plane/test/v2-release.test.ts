import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { BATCH_DO_PUSH_LIMIT } from "../src/shared/batch.ts";
import { getDb, schema } from "../src/worker/db/index.ts";
import { buildDesiredState } from "../src/worker/desired-state.ts";
import { publishEvents, retryNotifications } from "../src/worker/notifications.ts";
import { readNotificationSettings, writeSetting } from "../src/worker/settings.ts";
import { connectedNode, hello } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

describe("v2.0.0 发布前验收：升级兼容、安全加固与免费套餐预算", () => {
  let cookie = "";

  beforeAll(async () => {
    cookie = await setupAdmin();
  });

  it("v1 → v2 设置深合并兼容与畸形字段兜底", async () => {
    // 模拟 v1.0.0 保存的 notifications（无 aggregate 字段、仅含 6 个 v1 事件）
    await writeSetting(env.DB, "notifications", {
      events: ["node.offline", "node.online"],
      email: { enabled: true, to: "admin@example.com", from: "airnode@example.com" },
    });
    const merged = await readNotificationSettings(env.DB);
    expect(merged.aggregate).toBe(true);
    expect(merged.events).toEqual(["node.offline", "node.online"]);
    expect(merged.email).toEqual({ enabled: true, to: "admin@example.com", from: "airnode@example.com" });
    expect(merged.push).toEqual({ enabled: false });

    // 恢复默认，避免污染后续用例
    await writeSetting(env.DB, "notifications", {
      events: ["node.offline"],
      aggregate: true,
      email: { enabled: false, to: "", from: "" },
      push: { enabled: false },
    });
  });

  it("受管链式出站目标暂不可解析时按 Fail-Closed 改写为 block（ADR-0012）", async () => {
    const src = await connectedNode(cookie, "FailClosed-Src", "203.0.113.10", { capabilities: ["outbounds-v2"] });
    const dst = await connectedNode(cookie, "FailClosed-Dst", "203.0.113.11", { capabilities: ["outbounds-v2"] });

    const inRes = await call(`/api/admin/nodes/${dst.agent.nodeId}/inbounds`, {
      method: "POST",
      cookie,
      body: {
        kind: "vless-reality",
        name: "Dst-Reality",
        port: 8443,
        target: "www.cloudflare.com:443",
        serverNames: ["www.cloudflare.com"],
      },
    });
    expect(inRes.status).toBe(201);
    const { id: inId } = (await inRes.json()) as { id: string };

    const chainRes = await call("/api/admin/outbounds", {
      method: "POST",
      cookie,
      body: {
        name: "Chain-FailClosed",
        type: "managed_chain",
        targetNodeId: dst.agent.nodeId,
        targetInboundId: inId,
      },
    });
    expect(chainRes.status).toBe(201);
    const { id: chainId } = (await chainRes.json()) as { id: string };

    // 绑定为源节点默认出站和节点级规则
    expect(
      (
        await call(`/api/admin/nodes/${src.agent.nodeId}/default-outbound`, {
          method: "PATCH",
          cookie,
          body: { defaultOutboundId: chainId },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("/api/admin/routing-rules", {
          method: "POST",
          cookie,
          body: {
            nodeId: src.agent.nodeId,
            name: "Rule-FailClosed",
            enabled: true,
            priority: 10,
            match: { domains: ["domain:example.org"] },
            action: "outbound",
            outboundId: chainId,
          },
        })
      ).status,
    ).toBe(201);

    // 清空目标节点公网地址，模拟目标暂不可解析
    await getDb(env.DB)
      .update(schema.node)
      .set({ publicIpv4: null, publicIpv6: null, dnsSyncedZone: null })
      .where(eq(schema.node.id, dst.agent.nodeId));

    const desired = await buildDesiredState(env.DB, src.agent.nodeId);
    // 绝不静默回退到 direct，而是 Fail-Closed 改写为 block
    expect(desired.defaultOutbound).toBe("block");
    expect(desired.routingRules).toEqual([{ domains: ["domain:example.org"], outboundTag: "block" }]);
    expect(desired.outbounds).toBeUndefined();

    // 目标节点离线时拒绝轮换中继凭据，保持原凭据不变
    dst.ws.close();
    const before = await getDb(env.DB)
      .select({ cred: schema.outbound.relayCredential })
      .from(schema.outbound)
      .where(eq(schema.outbound.id, chainId))
      .get();
    const rotOffline = await call(`/api/admin/outbounds/${chainId}/rotate-credential`, { method: "POST", cookie });
    expect(rotOffline.status).toBe(409);
    expect(((await rotOffline.json()) as { error: string }).error).toBe("target_node_offline");
    const after = await getDb(env.DB)
      .select({ cred: schema.outbound.relayCredential })
      .from(schema.outbound)
      .where(eq(schema.outbound.id, chainId))
      .get();
    expect(after?.cred).toBe(before?.cred);

    src.ws.close();
  });

  it("严格校验全出站类型回环地址、VLESS 组合与路由规则 PATCH 约束", async () => {
    // WireGuard 回环（IPv4 与 RFC 4291 变形 IPv6）
    expect(
      (
        await call("/api/admin/outbounds", {
          method: "POST",
          cookie,
          body: {
            name: "WG-Loop",
            type: "wireguard",
            secretKey: "cF8yMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=",
            peerPublicKey: "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
            endpoint: "[0::1]:51820",
            localAddresses: ["172.16.0.2/32"],
          },
        })
      ).status,
    ).toBe(400);

    // external_vless 回环（IPv4 映射 IPv6 展开写法）与 flow+ws 非法组合
    expect(
      (
        await call("/api/admin/outbounds", {
          method: "POST",
          cookie,
          body: {
            name: "VLESS-Loop",
            type: "external_vless",
            address: "0:0:0:0:0:ffff:127.0.0.1",
            port: 443,
            uuid: "11111111-1111-1111-1111-111111111111",
            transport: { type: "raw" },
            security: { type: "tls", serverName: "example.com" },
          },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await call("/api/admin/outbounds", {
          method: "POST",
          cookie,
          body: {
            name: "VLESS-BadCombo",
            type: "external_vless",
            address: "203.0.113.99",
            port: 443,
            uuid: "11111111-1111-1111-1111-111111111111",
            flow: "xtls-rprx-vision",
            transport: { type: "ws", path: "/ws" },
            security: { type: "tls", serverName: "example.com" },
          },
        })
      ).status,
    ).toBe(400);

    // external_hysteria2 回环
    expect(
      (
        await call("/api/admin/outbounds", {
          method: "POST",
          cookie,
          body: {
            name: "Hy2-Loop",
            type: "external_hysteria2",
            address: "::0001",
            port: 443,
            auth: "secret",
            serverName: "example.com",
          },
        })
      ).status,
    ).toBe(400);

    // 非法正则 / 非法 CIDR 的路由规则拒绝保存
    expect(
      (
        await call("/api/admin/routing-rules", {
          method: "POST",
          cookie,
          body: {
            name: "Bad-Regex",
            enabled: true,
            priority: 10,
            match: { domains: ["regexp:[unclosed"] },
            action: "block",
          },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await call("/api/admin/routing-rules", {
          method: "POST",
          cookie,
          body: {
            name: "Bad-CIDR",
            enabled: true,
            priority: 10,
            match: { ips: ["999.1.1.1/32"] },
            action: "block",
          },
        })
      ).status,
    ).toBe(400);

    // PATCH 全局规则时不允许篡改 nodeId 或注入 inboundIds
    const ruleRes = await call("/api/admin/routing-rules", {
      method: "POST",
      cookie,
      body: {
        name: "Valid-Global",
        enabled: true,
        priority: 10,
        match: { domains: ["domain:valid.example"] },
        action: "direct",
      },
    });
    expect(ruleRes.status).toBe(201);
    const { id: ruleId } = (await ruleRes.json()) as { id: string };
    expect(
      (
        await call(`/api/admin/routing-rules/${ruleId}`, {
          method: "PATCH",
          cookie,
          body: {
            nodeId: "fake-node",
            name: "Valid-Global",
            enabled: true,
            priority: 10,
            match: { inboundIds: ["inb1"] },
            action: "direct",
          },
        })
      ).status,
    ).toBe(400);
  });

  it("禁用通知渠道后队列自动丢弃且缺少 VAPID 不误删推送设备", async () => {
    const db = getDb(env.DB);
    await db.insert(schema.pushDevice).values({
      id: "dev-keep",
      endpoint: "https://push.example/keep",
      p256dh: "p256dh",
      auth: "auth",
      userAgent: "test",
    });
    // 清空 vapid 并开启 push 通知
    await db.delete(schema.setting).where(eq(schema.setting.key, "vapid"));
    await writeSetting(env.DB, "notifications", {
      events: ["node.offline"],
      aggregate: true,
      email: { enabled: false, to: "", from: "" },
      push: { enabled: true },
    });

    await publishEvents(env, [{ type: "node.offline", payload: { nodeId: "n-vapid" } }]);
    await retryNotifications(env);

    // 缺少 VAPID 不得删除合法 push_device
    const stillThere = await db
      .select({ id: schema.pushDevice.id })
      .from(schema.pushDevice)
      .where(eq(schema.pushDevice.id, "dev-keep"))
      .get();
    expect(stillThere?.id).toBe("dev-keep");

    // 关闭 push 渠道后，下次 Cron 丢弃积压队列而不发送
    await writeSetting(env.DB, "notifications", {
      events: ["node.offline"],
      aggregate: true,
      email: { enabled: false, to: "", from: "" },
      push: { enabled: false },
    });
    await retryNotifications(env);
    const remaining = await db
      .select({ id: schema.notificationDelivery.id })
      .from(schema.notificationDelivery)
      .where(eq(schema.notificationDelivery.target, "push:dev-keep"));
    expect(remaining).toHaveLength(0);

    await db.delete(schema.pushDevice).where(eq(schema.pushDevice.id, "dev-keep"));
  });

  it("v1 Agent 升级全链路：零冗余推送并在升级 v2 后平滑接收全部能力", async () => {
    const legacy = await connectedNode(cookie, "Drill-V1-Node", "198.51.100.77");
    const detailBefore = (await (await call(`/api/admin/nodes/${legacy.agent.nodeId}`, { cookie })).json()) as any;
    const revBefore = detailBefore.live.desiredRevision as number;

    // 调整全局 ipLimitPolicy（v2 专属设置）：不递增 v1 Agent 的 revision，不触发推送
    const policyRes = await call("/api/admin/settings/ip-limit", {
      method: "PUT",
      cookie,
      body: { graceSeconds: 90, cooldownSeconds: 120 },
    });
    expect(policyRes.status).toBe(200);
    const detailAfterPolicy = (await (await call(`/api/admin/nodes/${legacy.agent.nodeId}`, { cookie })).json()) as any;
    expect(detailAfterPolicy.live.desiredRevision).toBe(revBefore);

    // 模拟滚动自升级至 v2.0.0 Agent：重连上报完整 capabilities
    legacy.ws.send(
      hello(revBefore, {
        agentVersion: "v2.0.0",
        capabilities: ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"],
      }),
    );
    const synced = await legacy.box.next();
    expect(synced.state.ipLimit).toEqual({ graceSeconds: 90, cooldownSeconds: 120 });

    legacy.ws.close();
  });

  it("Cloudflare 免费套餐预算复核（参考规模：10 节点、200 用户、300 活跃组合）", () => {
    const NODES = 10;
    const ACTIVE_PAIRS = 300;

    // D1 写入行数/天（免费上限 100,000）
    const hourlyUsageWrites = ACTIVE_PAIRS * 24 * 2; // usage_period + usage_hourly
    const thresholdAndRollupWrites = 10_000;
    const userIndexWrites = 7_500;
    const nodeTrafficWrites = NODES * 24 * 2;
    const v2DeltaWrites = 500; // ip_limit_event 10 分钟节流 + 低频出站/路由与批量操作（诊断 0 写入）
    const totalD1WritesPerDay =
      hourlyUsageWrites + thresholdAndRollupWrites + userIndexWrites + nodeTrafficWrites + v2DeltaWrites;
    expect(totalD1WritesPerDay).toBeLessThan(50_000);

    // DO 请求/天（免费上限 100,000）
    // 心跳走 WebSocket AutoResponse（0 请求）；status 每分钟 1 次（非心跳唤醒）+ 落库 + 低频诊断/事件
    const statusRequests = NODES * 60 * 24; // 14,400（不含 auto-response ping）
    const flushAndAdminRequests = 3_000 + 300;
    expect(statusRequests + flushAndAdminRequests).toBeLessThan(30_000);

    // DO 存储写入行数/天（免费上限 100,000）：status + ntMeter 合并单次写入
    const doStorageWritesPerDay = NODES * 60 * 24 + 200; // 约 14,600（远低于 100,000）
    expect(doStorageWritesPerDay).toBeLessThan(40_000);

    // Workers 单次请求子请求上限（50）：批量推送严格限制 <= 40，userLive 合并为每节点 1 次 DO RPC
    expect(BATCH_DO_PUSH_LIMIT).toBeLessThanOrEqual(40);
  });
});
