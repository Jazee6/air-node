import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORIGIN, SETUP_TOKEN, call, setupAdmin } from "./helpers.ts";

let cookie = "";
beforeAll(async () => {
  cookie = await setupAdmin();
});

const adminMeta = async (res: Response) =>
  (await res.text()).match(/<meta name="airnode-admin-path" content="([^"]*)">/)?.[1] ?? null;

describe("管理路径（ADR-0008）", () => {
  it("默认为 /admin：根路径跳转，管理页面带管理路径，其他页面不带", async () => {
    const root = await exports.default.fetch(new Request(ORIGIN + "/", { redirect: "manual" }));
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/admin");

    const admin = await call("/admin/settings");
    expect(admin.status).toBe(200);
    expect(admin.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(admin.headers.get("x-frame-options")).toBe("DENY");
    expect(admin.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await adminMeta(admin)).toBe("/admin");

    const portal = await call("/u/some-token");
    expect(portal.status).toBe(200);
    expect(await adminMeta(portal)).toBeNull();

    expect((await call("/favicon.svg")).status).toBe(200);
    expect((await call("/nope")).status).toBe(404);
    expect((await call("/index.html")).status).toBe(404);
    expect((await call("/%69ndex.html")).status).toBe(404);
  });

  it("拒绝无效或与其他功能冲突的路径", async () => {
    for (const adminPath of ["", "/", "api", "/api", "/u", "/cdn-cgi", "/a/b", "/a.b", "/" + "x".repeat(70)]) {
      const res = await call("/api/admin/settings/admin-path", { method: "PUT", body: { adminPath }, cookie });
      expect(res.status, adminPath).toBe(400);
    }
  });

  it("自定义后 /admin 与根路径都返回 404，新路径可用，公开接口不泄露路径", async () => {
    const res = await call("/api/admin/settings/admin-path", {
      method: "PUT",
      body: { adminPath: "/hidden-x7" },
      cookie,
    });
    expect(await res.json()).toEqual({ adminPath: "/hidden-x7" });

    expect((await call("/admin")).status).toBe(404);
    expect((await call("/admin/login")).status).toBe(404);
    expect((await call("/")).status).toBe(404);

    const page = await call("/hidden-x7/login");
    expect(page.status).toBe(200);
    expect(await adminMeta(page)).toBe("/hidden-x7");

    const manifest = (await (await call("/hidden-x7/manifest.webmanifest")).json()) as { start_url: string };
    expect(manifest.start_url).toBe("/hidden-x7");

    for (const path of ["/api/public/settings", "/api/auth/state", "/setup", "/u/x"]) {
      expect(await (await call(path)).text(), path).not.toContain("hidden-x7");
    }
    const authed = (await (await call("/api/admin/settings/admin-path", { cookie })).json()) as { adminPath: string };
    expect(authed.adminPath).toBe("/hidden-x7");
  });

  it("凭初始化令牌在 /setup 找回或重置管理路径", async () => {
    const wrong = await call("/api/setup/recover", { method: "POST", body: { setupToken: "wrong" } });
    expect(wrong.status).toBe(403);

    const found = await call("/api/setup/recover", { method: "POST", body: { setupToken: SETUP_TOKEN } });
    expect(await found.json()).toEqual({ adminPath: "/hidden-x7" });

    const reset = await call("/api/setup/recover", { method: "POST", body: { setupToken: SETUP_TOKEN, reset: true } });
    expect(await reset.json()).toEqual({ adminPath: "/admin" });
    expect((await call("/admin")).status).toBe(200);
    expect((await call("/hidden-x7")).status).toBe(404);
  });
});
