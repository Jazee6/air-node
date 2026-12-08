import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../src/worker/db/index.ts";
import { publishEvents, retryNotifications, DELIVERY_GIVE_UP_MS } from "../src/worker/notifications.ts";
import { toBase64Url } from "../src/worker/lib/crypto.ts";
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

const ALL_PUSH = {
  events: [
    "node.offline",
    "node.online",
    "node.over_cap",
    "node.cap_restored",
    "node.traffic_warning",
    "certificate.failed",
    "user.ip_limit_exceeded",
  ],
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

describe("通知（ADR-0009）", () => {
  it("默认选中全部事件，所有渠道关闭", async () => {
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    expect(view.settings.events).toHaveLength(7);
    expect(view.settings.email.enabled).toBe(false);
    expect(view.settings.push.enabled).toBe(false);
    expect(view.status).toEqual({ email: null, push: null });
  });

  it("启用邮件时必须填写收件与发件地址", async () => {
    const res = await saveSettings({ ...ALL_PUSH, email: { enabled: true, to: "", from: "" } });
    expect(res.status).toBe(400);
    const bad = await saveSettings({ ...ALL_PUSH, email: { enabled: false, to: "not-an-email", from: "" } });
    expect(bad.status).toBe(400);
  });

  it("选中的事件立即推送到每个设备，送达后不再保留", async () => {
    expect((await saveSettings(ALL_PUSH)).status).toBe(200);
    await addDevice("/ok-1");
    await addDevice("/ok-2");
    await publishEvents(env, [{ type: "node.offline", payload: { nodeId: "n1" } }]);
    const sent = await pushes();
    expect(sent.map((x) => x.path).sort()).toEqual([p("/ok-1"), p("/ok-2")]);
    expect(sent[0]!.encoding).toBe("aes128gcm");
    expect(sent[0]!.authorization).toMatch(/^vapid t=.+, k=.+$/);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("未选中的事件与用户事件不发送", async () => {
    await saveSettings({ ...ALL_PUSH, events: ["node.over_cap"] });
    await addDevice("/ok");
    await publishEvents(env, [
      { type: "node.offline", payload: { nodeId: "n1" } },
      { type: "user.restored", payload: { userId: "u1" } },
    ]);
    expect(await pushes()).toHaveLength(0);
  });

  it("推送服务注销的设备被移除", async () => {
    await saveSettings(ALL_PUSH);
    await addDevice("/gone");
    await publishEvents(env, [{ type: "node.online", payload: { nodeId: "n1" } }]);
    expect(await getDb(env.DB).select().from(schema.pushDevice)).toHaveLength(0);
    expect(await getDb(env.DB).select().from(schema.notificationDelivery)).toHaveLength(0);
  });

  it("失败的通知由 Cron 重试，1 小时后放弃，并记录渠道最近一次失败", async () => {
    await saveSettings(ALL_PUSH);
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

  it("测试通知：没有设备时报错，有设备时送达并清除渠道失败", async () => {
    await saveSettings(ALL_PUSH);
    const none = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "push" }, cookie });
    expect(none.status).toBe(502);
    expect(((await none.json()) as any).detail).toBe("no_push_devices");

    await addDevice("/ok");
    const ok = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "push" }, cookie });
    expect(ok.status).toBe(200);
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
    await saveSettings({ ...ALL_PUSH, email: { enabled: true, to: "admin@example.com", from: "airnode@example.com" } });
    const res = await call("/api/admin/notifications/test", { method: "POST", body: { channel: "email" }, cookie });
    // 本地模拟的 send_email 可能接受或拒绝：只要求结果与渠道状态一致
    const view = (await (await call("/api/admin/settings/notifications", { cookie })).json()) as any;
    if (res.status === 200) expect(view.status.email).toBeNull();
    else expect(view.status.email.error).toBeTruthy();
  });
});
