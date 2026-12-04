import { exports } from "cloudflare:workers";
import { SoftAuthenticator } from "./soft-authenticator.ts";

export const ORIGIN = "https://airnode.test";
export const SETUP_TOKEN = "test-setup-token";

export function call(
  path: string,
  init: { method?: string; body?: unknown; cookie?: string; origin?: string; headers?: Record<string, string> } = {},
) {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.method && init.method !== "GET" && path.startsWith("/api/")) headers.set("origin", init.origin ?? ORIGIN);
  return exports.default.fetch(
    new Request(ORIGIN + path, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

export function sessionCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = raw.match(/airnode_session=([^;]+)/);
  if (!match) throw new Error("no session cookie in " + raw);
  return `airnode_session=${match[1]}`;
}

/** 完成初始化并返回管理员会话 Cookie */
export async function setupAdmin(): Promise<string> {
  const passkey = new SoftAuthenticator();
  const opts = (await (
    await call("/api/setup/options", { method: "POST", body: { setupToken: SETUP_TOKEN } })
  ).json()) as any;
  const response = await passkey.register(opts.options, ORIGIN);
  const res = await call("/api/setup/verify", {
    method: "POST",
    body: { setupToken: SETUP_TOKEN, challengeId: opts.challengeId, name: "Test", response },
  });
  if (res.status !== 200) throw new Error("setup failed: " + res.status);
  return sessionCookie(res);
}
