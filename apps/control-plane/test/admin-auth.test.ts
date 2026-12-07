import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getDb, schema } from "../src/worker/db/index.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const ORIGIN = "https://airnode.test";
const SETUP_TOKEN = "test-setup-token";

function call(path: string, init: { method?: string; body?: unknown; cookie?: string; origin?: string } = {}) {
  const headers = new Headers();
  if (init.body !== undefined) headers.set("content-type", "application/json");
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.method && init.method !== "GET") headers.set("origin", init.origin ?? ORIGIN);
  return exports.default.fetch(
    new Request(ORIGIN + path, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

function extractCookie(res: Response, name: string): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = raw.match(new RegExp(`${name}=([^;]+)`));
  if (!match) throw new Error(`no ${name} cookie in ` + raw);
  return `${name}=${match[1]}`;
}

function sessionCookie(res: Response): string {
  return extractCookie(res, "airnode_session");
}

async function loginOptions() {
  const res = await call("/api/auth/login/options", { method: "POST" });
  return {
    opts: (await res.json()) as any,
    challengeCookie: extractCookie(res, "airnode_login_challenge"),
  };
}

async function login(auth: SoftAuthenticator) {
  const { opts, challengeCookie } = await loginOptions();
  const response = await auth.authenticate(opts.options, ORIGIN);
  const res = await call("/api/auth/login/verify", {
    method: "POST",
    cookie: challengeCookie,
    body: { challengeId: opts.challengeId, response },
  });
  return res;
}

// 同一个测试文件共享 D1 状态，按顺序覆盖“初始化 → 登录 → 会话管理”的完整流程
describe("管理员认证", () => {
  const passkey = new SoftAuthenticator();
  let cookie = "";

  it("未初始化时，state 报告 initialized=false", async () => {
    const res = await call("/api/auth/state");
    expect(await res.json()).toEqual({ initialized: false, authenticated: false });
  });

  it("错误的 SETUP_TOKEN 被拒绝", async () => {
    const res = await call("/api/setup/options", { method: "POST", body: { setupToken: "wrong" } });
    expect(res.status).toBe(403);
  });

  it("用 SETUP_TOKEN 注册 Passkey 后完成初始化并登录", async () => {
    const opts = (await (
      await call("/api/setup/options", { method: "POST", body: { setupToken: SETUP_TOKEN } })
    ).json()) as any;
    expect(opts.options.rp.id).toBe("airnode.test");
    const response = await passkey.register(opts.options, ORIGIN);
    const res = await call("/api/setup/verify", {
      method: "POST",
      body: { setupToken: SETUP_TOKEN, challengeId: opts.challengeId, name: "Laptop", response },
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Secure/i);
    cookie = sessionCookie(res);

    const state = await call("/api/auth/state", { cookie });
    expect(await state.json()).toEqual({ initialized: true, authenticated: true });
  });

  it("初始化后 /api/setup 的初始化接口返回 404，/setup 只用于找回管理路径", async () => {
    const page = await call("/setup");
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("airnode-admin-path");
    const res = await call("/api/setup/options", { method: "POST", body: { setupToken: SETUP_TOKEN } });
    expect(res.status).toBe(404);
  });

  it("未认证的 login/options 不写入 D1，挑战只能使用一次", async () => {
    const before = (await getDb(env.DB).select().from(schema.authChallenge)).length;
    const { opts, challengeCookie } = await loginOptions();
    expect((await getDb(env.DB).select().from(schema.authChallenge)).length).toBe(before);
    const response = await passkey.authenticate(opts.options, ORIGIN);
    const body = { challengeId: opts.challengeId, response };
    // 缺少签名 Cookie 时被拒绝
    expect((await call("/api/auth/login/verify", { method: "POST", body })).status).toBe(400);
    expect((await call("/api/auth/login/verify", { method: "POST", cookie: challengeCookie, body })).status).toBe(200);
    // 重放同一签名挑战与 Cookie 被拒绝
    expect((await call("/api/auth/login/verify", { method: "POST", cookie: challengeCookie, body })).status).toBe(400);
  });

  it("未知的 Passkey 无法登录", async () => {
    const stranger = new SoftAuthenticator();
    const { opts, challengeCookie } = await loginOptions();
    await stranger.register(
      {
        rp: { id: "airnode.test", name: "x" },
        user: { id: "eA", name: "x", displayName: "x" },
        challenge: "AA",
        pubKeyCredParams: [],
      },
      ORIGIN,
    );
    const response = await stranger.authenticate(opts.options, ORIGIN);
    const res = await call("/api/auth/login/verify", {
      method: "POST",
      cookie: challengeCookie,
      body: { challengeId: opts.challengeId, response },
    });
    expect(res.status).toBe(401);
  });

  it("吊销会话后，该会话立即失去访问权限", async () => {
    const other = sessionCookie(await login(passkey));
    const own = (await (await call("/api/admin/sessions", { cookie: other })).json()) as any[];
    const otherId = own.find((s) => s.current).id;

    expect((await call(`/api/admin/sessions/${otherId}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call("/api/admin/settings", { cookie: other })).status).toBe(401);
    expect((await call("/api/admin/settings", { cookie })).status).toBe(200);
  });

  it("登出后 Cookie 失效", async () => {
    const c = sessionCookie(await login(passkey));
    expect((await call("/api/auth/logout", { method: "POST", cookie: c })).status).toBe(200);
    expect((await call("/api/admin/settings", { cookie: c })).status).toBe(401);
  });

  it("可以添加第二个 Passkey，并用它登录；不能删除最后一个", async () => {
    const second = new SoftAuthenticator();
    const opts = (await (await call("/api/admin/passkeys/options", { method: "POST", cookie })).json()) as any;
    expect(opts.options.excludeCredentials.map((c: any) => c.id)).toContain(passkey.id);
    const response = await second.register(opts.options, ORIGIN);
    const add = await call("/api/admin/passkeys/verify", {
      method: "POST",
      cookie,
      body: { challengeId: opts.challengeId, name: "Phone", response },
    });
    expect(add.status).toBe(200);
    expect((await login(second)).status).toBe(200);

    expect((await call(`/api/admin/passkeys/${second.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/passkeys/${passkey.id}`, { method: "DELETE", cookie })).status).toBe(409);
  });

  it("未登录访问管理 API 返回 401", async () => {
    expect((await call("/api/admin/settings")).status).toBe(401);
  });
  it("跨站来源的写请求被拒绝", async () => {
    const res = await call("/api/auth/logout", { method: "POST", cookie, origin: "https://evil.test" });
    expect(res.status).toBe(403);
  });

  it("设置：读取默认值、保存、拒绝非法时区", async () => {
    expect(await (await call("/api/admin/settings", { cookie })).json()).toEqual({
      timezone: "Asia/Shanghai",
      defaultLocale: "zh",
      xrayVersion: "v26.11.9",
    });
    const bad = await call("/api/admin/settings", {
      method: "PUT",
      cookie,
      body: { timezone: "Mars/Olympus", defaultLocale: "en", xrayVersion: "v26.11.9" },
    });
    expect(bad.status).toBe(400);
    const ok = await call("/api/admin/settings", {
      method: "PUT",
      cookie,
      body: { timezone: "Europe/Berlin", defaultLocale: "en", xrayVersion: "v26.11.9" },
    });
    expect(ok.status).toBe(200);
    expect(await (await call("/api/public/settings")).json()).toEqual({ defaultLocale: "en" });
  });
});
