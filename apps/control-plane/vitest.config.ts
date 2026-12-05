import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_CF_TOKEN, upstreams } from "./vitest.upstreams.ts";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "../../wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, SETUP_TOKEN: "test-setup-token", DNS_API_TOKEN: TEST_CF_TOKEN },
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
