import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../src/worker/db/index.ts";
import { toBase64Url } from "../src/worker/lib/crypto.ts";
import {
  MAX_EMAIL_AGGREGATED_ITEMS,
  MAX_PUSH_AGGREGATED_LINES,
  MAX_PUSH_PAYLOAD_BYTES,
  type MessageContext,
  type NotificationEventInput,
  foldNotificationEvents,
  renderEmailPayload,
  renderPushPayload,
  renderTestEmailPayload,
} from "../src/worker/notification-format.ts";
import { DELIVERY_GIVE_UP_MS, publishEvents, retryNotifications } from "../src/worker/notifications.ts";
import { readNotificationSettings, writeSetting } from "../src/worker/settings.ts";
import { call, setupAdmin } from "./helpers.ts";

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

beforeEach(async () => {
  const db = getDb(env.DB);
  await db.delete(schema.notificationDelivery);
  await db.delete(schema.pushDevice);
});

const allPushes = async () =>
  (
    (await (await fetch("http://upstreams.test/state")).json()) as {
      pushes: { path: string; authorization: string; encoding: string }[];
    }
  ).pushes;

const pushes = async () => (await allPushes()).filter((x) => x.path.endsWith(`-${run}`));

/** 生成一个浏览器订阅：p256dh 为 P-256 公钥，auth 为 16 字节随机数 */
async function subscription(path: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  return {
    endpoint: `https://push.test${path}`,
    keys: { p256dh: toBase64Url(raw), auth: toBase64Url(crypto.getRandomValues(new Uint8Array(16))) },
  };
}

async function saveSettings(body: unknown) {
  return call("/api/admin/settings/notifications", { method: "PUT", body, cookie });
}

const ALL_EVENTS = [
  "node.offline",
  "node.online",
  "node.over_cap",
  "node.cap_restored",
  "node.traffic_warning",
  "certificate.failed",
  "user.ip_limit_exceeded",
];

const IMMEDIATE_PUSH = {
  events: ALL_EVENTS,
  aggregate: false,
  email: { enabled: false, to: "", from: "" },
  push: { enabled: true },
};

const AGGREGATE_PUSH = {
  events: ALL_EVENTS,
  aggregate: true,
  email: { enabled: false, to: "", from: "" },
  push: { enabled: true },
};

/** 每个测试使用独立的推送路径：假推送服务的状态在所有测试文件之间共享，不能清空 */
let run = "";
beforeEach(() => {
  run = crypto.randomUUID().slice(0, 8);
});
const p = (path: string) => `${path}-${run}`;

async function addDevice(path: string) {
  await call("/api/admin/notifications/vapid", { method: "POST", cookie });
  const res = await call("/api/admin/notifications/push-devices", {
    method: "POST",
    body: await subscription(p(path)),
    cookie,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

describe("聚合通知折叠与卡片式邮件模板（纯函数单元测试）", () => {
  const ctx: MessageContext = {
    locale: "zh",
    timezone: "Asia/Shanghai",
    origin: "https://airnode.example",
    adminPath: "/admin",
    nodeNames: new Map([
      ["n1", "HK-1"],
      ["n2", "JP-1"],
    ]),
    userNames: new Map([
      ["u1", "Alice"],
      ["u2", "Bob"],
    ]),
  };

  it("窗口内仅 1 条事件时直接退化为普通单条通知，并渲染卡片式 HTML 邮件", () => {
    const events: NotificationEventInput[] = [
      { id: "e1", type: "node.offline", payload: { nodeId: "n1" }, createdAt: 1796700000000 },
    ];
    const folded = foldNotificationEvents(events, ctx);
    expect(folded.kind).toBe("single");
    expect(folded.title).toBe("节点 HK-1 已离线");
    expect(folded.url).toBe("https://airnode.example/admin/nodes/n1");

    const push = renderPushPayload(events, ctx);
    expect(push.title).toBe("节点 HK-1 已离线");
    expect(push.url).toBe("https://airnode.example/admin/nodes/n1");

    const email = renderEmailPayload(events, ctx);
    expect(email.subject).toBe("节点 HK-1 已离线");
    expect(email.text).toContain("节点 HK-1 已离线");
    expect(email.text).toContain("https://airnode.example/admin/nodes/n1");
    expect(email.html).toContain("#ffffff");
    expect(email.html).toContain("#e4e4e7");
    expect(email.html).toContain("#dc2626");
    expect(email.html).toContain("https://airnode.example/admin/nodes/n1");
  });

  it("同节点离线+恢复折叠展示不静默抵消，同用户多次触发在线 IP 上限合并计数", () => {
    const events: NotificationEventInput[] = [
      { id: "e1", type: "node.offline", payload: { nodeId: "n1" }, createdAt: 1796700000000 },
      { id: "e2", type: "node.online", payload: { nodeId: "n1" }, createdAt: 1796700060000 },
      {
        id: "e3",
        type: "user.ip_limit_exceeded",
        payload: { userId: "u1", nodeId: "n1", activeIps: 3, limit: 2, cooldownSeconds: 60 },
        createdAt: 1796700120000,
      },
      {
        id: "e4",
        type: "user.ip_limit_exceeded",
        payload: { userId: "u1", nodeId: "n1", activeIps: 4, limit: 2, cooldownSeconds: 60 },
        createdAt: 1796700180000,
      },
    ];
    const folded = foldNotificationEvents(events, ctx);
    expect(folded.kind).toBe("aggregated");
    if (folded.kind !== "aggregated") throw new Error("expected aggregated");
    expect(folded.totalCount).toBe(4);
    expect(folded.items).toHaveLength(2);
    expect(folded.items[0]!.summary).toBe("节点 HK-1 离线后已恢复（离线 1 次，恢复 1 次）");
    expect(folded.items[0]!.severity).toBe("warning");
    expect(folded.items[1]!.summary).toContain("用户 Alice 在节点 HK-1 触发在线 IP 上限 ×2");
    expect(folded.items[1]!.url).toBe("https://airnode.example/admin/users/u1");
    // 同节点 n1（所有事件都归属 n1，非全单一用户事件）→ 跳转节点详情页
    expect(folded.url).toBe("https://airnode.example/admin/nodes/n1");

    const email = renderEmailPayload(events, ctx);
    expect(email.subject).toBe("AirNode 聚合通知（4 条事件）");
    expect(email.html).toContain("https://airnode.example/admin/nodes/n1");
    expect(email.html).toContain("https://airnode.example/admin/users/u1");
    expect(email.text).toContain("离线后已恢复");
    expect(email.text).toContain("×2");
  });

  it("同实体与跨实体主跳转链接推导：全同用户跳用户页、全同节点跳节点页、跨实体跳总览页", () => {
    const sameUser: NotificationEventInput[] = [
      { id: "e1", type: "user.ip_limit_exceeded", payload: { userId: "u1", nodeId: "n1" }, createdAt: 1000 },
      { id: "e2", type: "user.ip_limit_exceeded", payload: { userId: "u1", nodeId: "n2" }, createdAt: 2000 },
    ];
    expect(foldNotificationEvents(sameUser, ctx).url).toBe("https://airnode.example/admin/users/u1");

    const sameNode: NotificationEventInput[] = [
      { id: "e1", type: "node.over_cap", payload: { nodeId: "n1" }, createdAt: 1000 },
      { id: "e2", type: "node.cap_restored", payload: { nodeId: "n1" }, createdAt: 2000 },
    ];
    expect(foldNotificationEvents(sameNode, ctx).url).toBe("https://airnode.example/admin/nodes/n1");

    const crossEntity: NotificationEventInput[] = [
      { id: "e1", type: "node.offline", payload: { nodeId: "n1" }, createdAt: 1000 },
      { id: "e2", type: "node.offline", payload: { nodeId: "n2" }, createdAt: 2000 },
    ];
    expect(foldNotificationEvents(crossEntity, ctx).url).toBe("https://airnode.example/admin");
  });

  it("邮件 50 条截断与浏览器推送 5 行截断（且负载严格 ≤ 4 KiB），测试邮件使用卡片模板", () => {
    const events: NotificationEventInput[] = Array.from({ length: 65 }, (_, i) => ({
      id: `e-${String(i).padStart(3, "0")}`,
      type: "node.offline",
      payload: { nodeId: `node-${i}` },
      createdAt: 1796700000000 + i * 1000,
    }));

    const email = renderEmailPayload(events, ctx);
    expect(email.html).toContain(`以及其余 ${65 - MAX_EMAIL_AGGREGATED_ITEMS} 项`);
    expect(email.text).toContain(`以及其余 ${65 - MAX_EMAIL_AGGREGATED_ITEMS} 项`);
    expect(email.html).toContain("/admin/nodes/node-0");
    expect(email.html).toContain("/admin/nodes/node-49");
    expect(email.html).not.toContain("/admin/nodes/node-50");

    const push = renderPushPayload(events, ctx);
    const lines = push.body.split("\n");
    expect(lines).toHaveLength(MAX_PUSH_AGGREGATED_LINES + 1);
    expect(lines.at(-1)).toBe(`以及其余 ${65 - MAX_PUSH_AGGREGATED_LINES} 项`);
    expect(new TextEncoder().encode(JSON.stringify(push)).byteLength).toBeLessThanOrEqual(MAX_PUSH_PAYLOAD_BYTES);

    // 超长节点名仍严格受 4 KiB 上限保护
    const longCtx: MessageContext = {
      ...ctx,
      nodeNames: new Map(Array.from({ length: 5 }, (_, i) => [`long-${i}`, "超长节点名称".repeat(200)])),
    };
    const longEvents: NotificationEventInput[] = Array.from({ length: 5 }, (_, i) => ({
      id: `l-${i}`,
      type: "node.offline",
      payload: { nodeId: `long-${i}` },
      createdAt: 1796700000000 + i * 1000,
    }));
    const longPush = renderPushPayload(longEvents, longCtx);
    expect(new TextEncoder().encode(JSON.stringify(longPush)).byteLength).toBeLessThanOrEqual(MAX_PUSH_PAYLOAD_BYTES);

    const testEmail = renderTestEmailPayload(ctx, 1796700000000);
    expect(testEmail.subject).toBe("AirNode 测试通知");
    expect(testEmail.html).toContain("#ffffff");
    expect(testEmail.html).toContain("#16a34a");
    expect(testEmail.html).toContain("/admin/settings/notifications");
    expect(testEmail.text).toContain("AirNode 测试通知");
  });
});

describe("通知（ADR-0009）", () => {
  it("默认选中全部事件、开启聚合通知，所有渠道关闭；v1 升级缺省值自动回填 aggregate=true", async () => {
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    expect(view.settings.events).toHaveLength(7);
    expect(view.settings.aggregate).toBe(true);
    expect(view.settings.email.enabled).toBe(false);
    expect(view.settings.push.enabled).toBe(false);
    expect(view.status).toEqual({ email: null, push: null });

    // 模拟 v1.0.0 升级前落库的设置（缺少 aggregate 字段）
    await writeSetting(env.DB, "notifications", {
      events: ["node.offline"],
      email: { enabled: false, to: "", from: "" },
      push: { enabled: true },
    });
    const migrated = await readNotificationSettings(env.DB);
    expect(migrated.aggregate).toBe(true);
  });

  it("启用邮件时必须填写收件与发件地址", async () => {
    const res = await saveSettings({ ...IMMEDIATE_PUSH, email: { enabled: true, to: "", from: "" } });
    expect(res.status).toBe(400);
    const bad = await saveSettings({ ...IMMEDIATE_PUSH, email: { enabled: false, to: "not-an-email", from: "" } });
    expect(bad.status).toBe(400);
  });

  it("关闭聚合时：选中的事件立即推送到每个设备，送达后不再保留", async () => {
    expect((await saveSettings(IMMEDIATE_PUSH)).status).toBe(200);
    await addDevice("/ok-1");
    await addDevice("/ok-2");
    await publishEvents(env, [{ type: "node.offline", payload: { nodeId: "n1" } }]);
    const sent = await pushes();
    expect(sent.map((x) => x.path).sort()).toEqual([p("/ok-1"), p("/ok-2")]);
    expect(sent[0]!.encoding).toBe("aes128gcm");
    expect(sent[0]!.authorization).toMatch(/^vapid t=.+, k=.+$/);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("开启聚合时（默认）：事件仅入队不立即发送，Cron 到点按目标合并为 1 条发送并整批删除", async () => {
    expect((await saveSettings(AGGREGATE_PUSH)).status).toBe(200);
    await addDevice("/agg-1");
    await addDevice("/agg-2");

    await publishEvents(env, [
      { type: "node.offline", payload: { nodeId: "n1" } },
      { type: "node.online", payload: { nodeId: "n1" } },
      { type: "node.traffic_warning", payload: { nodeId: "n2" } },
    ]);
    // 聚合模式下 publishEvents 不立即发出外部推送
    expect(await pushes()).toHaveLength(0);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(6);

    // Cron 运行后每个目标仅发送 1 条聚合推送，并清空全部待发记录
    await retryNotifications(env);
    const sent = await pushes();
    expect(sent.map((x) => x.path).sort()).toEqual([p("/agg-1"), p("/agg-2")]);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("聚合投递失败后保留队列并与下窗口新事件动态再聚合重试，超过 1 小时放弃", async () => {
    expect((await saveSettings(AGGREGATE_PUSH)).status).toBe(200);
    await addDevice("/fail-agg");

    await publishEvents(env, [{ type: "node.offline", payload: { nodeId: "n1" } }]);
    await retryNotifications(env);
    let pending = await getDb(env.DB).select().from(schema.notificationDelivery);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.attempts).toBe(1);
    expect(pending[0]!.lastError).toContain("503");

    // 下个窗口又来了新事件，与旧失败事件一起在 Cron 中动态再聚合（仅 1 次推送尝试）
    await publishEvents(env, [{ type: "node.online", payload: { nodeId: "n1" } }]);
    await retryNotifications(env);
    expect(await pushes()).toHaveLength(2); // 两次 Cron 共仅 2 次请求（非 3 次）
    pending = await getDb(env.DB).select().from(schema.notificationDelivery);
    expect(pending).toHaveLength(2);
    expect(pending.map((x) => x.attempts).sort()).toEqual([1, 2]);

    // 超过 1 小时放弃清理
    await retryNotifications(env, Date.now() + DELIVERY_GIVE_UP_MS + 1000);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("聚合投递遇到 410 Gone 时移除设备及其全部待发记录", async () => {
    expect((await saveSettings(AGGREGATE_PUSH)).status).toBe(200);
    await addDevice("/gone-agg");
    await publishEvents(env, [
      { type: "node.offline", payload: { nodeId: "n1" } },
      { type: "node.online", payload: { nodeId: "n1" } },
    ]);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(2);

    await retryNotifications(env);
    expect(await getDb(env.DB).select().from(schema.pushDevice)).toHaveLength(0);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("动态切换聚合 ↔ 即时开关无缝衔接且无事件丢失", async () => {
    await addDevice("/toggle");
    // 1. 聚合开启期间入队 2 条事件
    await saveSettings(AGGREGATE_PUSH);
    await publishEvents(env, [
      { type: "node.offline", payload: { nodeId: "n1" } },
      { type: "node.online", payload: { nodeId: "n1" } },
    ]);
    expect(await pushes()).toHaveLength(0);

    // 2. 切换为即时模式后，下次 Cron（超过 30s 宽限期）逐条发完历史排队记录
    await saveSettings(IMMEDIATE_PUSH);
    await retryNotifications(env, Date.now() + 60_000);
    expect(await pushes()).toHaveLength(2);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("未选中的事件与用户事件不发送", async () => {
    await saveSettings({ ...IMMEDIATE_PUSH, events: ["node.over_cap"] });
    await addDevice("/ok");
    await publishEvents(env, [
      { type: "node.offline", payload: { nodeId: "n1" } },
      { type: "user.restored", payload: { userId: "u1" } },
    ]);
    expect(await pushes()).toHaveLength(0);
  });

  it("即时模式推送服务注销的设备被移除", async () => {
    await saveSettings(IMMEDIATE_PUSH);
    await addDevice("/gone");
    await publishEvents(env, [{ type: "node.online", payload: { nodeId: "n1" } }]);
    expect(await getDb(env.DB).select().from(schema.pushDevice)).toHaveLength(0);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("即时模式失败的通知由 Cron 重试，1 小时后放弃，并记录渠道最近一次失败", async () => {
    await saveSettings(IMMEDIATE_PUSH);
    await addDevice("/fail");
    await publishEvents(env, [{ type: "node.over_cap", payload: { nodeId: "n1" } }]);
    const [pending] = await getDb(env.DB).select().from(schema.notificationDelivery);
    expect(pending!.attempts).toBe(1);
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    expect(view.status.push.error).toContain("503");

    await retryNotifications(env);
    expect((await getDb(env.DB).select().from(schema.notificationDelivery))[0]!.attempts).toBe(2);

    await retryNotifications(env, Date.now() + DELIVERY_GIVE_UP_MS + 1000);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("测试通知在聚合开启时仍绕过聚合立即送达并清除渠道失败", async () => {
    await saveSettings(AGGREGATE_PUSH);
    const none = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "push" }, cookie });
    expect(none.status).toBe(502);
    expect(((await none.json()) as any).detail).toBe("no_push_devices");

    await addDevice("/ok-test");
    const ok = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "push" }, cookie });
    expect(ok.status).toBe(200);
    expect(await pushes()).toHaveLength(1);
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    expect(view.status.push).toBeNull();
  });

  it("移除推送设备，且列表不暴露原始 endpoint、拒绝非公网推送端点", async () => {
    const id = await addDevice("/ok");
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    expect(view.devices).toHaveLength(1);
    expect(view.devices[0].endpoint).toBeUndefined();
    expect(view.devices[0].endpointHash).toMatch(/^[0-9a-f]{64}$/);

    const base = await subscription("/ok");
    for (const badEndpoint of ["https://127.0.0.1/push", "https://localhost/push", "https://[::1]/push"]) {
      const bad = await call("/api/admin/notifications/push-devices", {
        method: "POST",
        body: { ...base, endpoint: badEndpoint },
        cookie,
      });
      expect(bad.status, badEndpoint).toBe(400);
    }

    expect((await call(`/api/admin/notifications/push-devices/${id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/notifications/push-devices/${id}`, { method: "DELETE", cookie })).status).toBe(404);
  });

  it("邮件测试通知：发送失败时返回错误原因", async () => {
    await saveSettings({
      ...AGGREGATE_PUSH,
      email: { enabled: true, to: "admin@example.com", from: "airnode@example.com" },
    });
    const res = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "email" }, cookie });
    // 本地模拟的 send_email 可能接受或拒绝：只要求结果与渠道状态一致
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    if (res.status === 200) expect(view.status.email).toBeNull();
    else expect(view.status.email.error).toBeTruthy();
  });
});
