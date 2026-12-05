import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_CF_TOKEN, upstreams } from "./vitest.upstreams.ts";

function fakeAssets(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === "/")
    return new Response("<!doctype html><html><head></head><body></body></html>", {
      headers: { "content-type": "text/html" },
    });
  if (pathname === "/favicon.svg") return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
  return new Response("Not Found", { status: 404 });
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "../../wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, SETUP_TOKEN: "test-setup-token", DNS_API_TOKEN: TEST_CF_TOKEN },
          // 测试中没有构建产物：用一个只有首页与 favicon 的假 Static Assets
          serviceBindings: { ASSETS: fakeAssets as never },
          // Cloudflare API 与 ACME 由 Node 中的假服务应答（vitest.upstreams.ts）
          outboundService: (request: unknown) => upstreams(request as Request) as never,
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
