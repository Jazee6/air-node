import { execFileSync } from "node:child_process";
import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function resolveAppVersion(): string {
  try {
    return execFileSync("git", ["describe", "--tags", "--always"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.env.WORKERS_CI_COMMIT_SHA?.slice(0, 7) || "dev";
  }
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(resolveAppVersion()),
  },
  plugins: [
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: "./src/web/routes",
      generatedRouteTree: "./src/web/routeTree.gen.ts",
    }),
    react(),
    tailwindcss(),
    paraglideVitePlugin({
      project: "./project.inlang",
      outdir: "./src/web/paraglide",
      emitTsDeclarations: true,
      strategy: ["custom-user", "custom-instance", "preferredLanguage", "baseLocale"],
    }),
    cloudflare({ configPath: "../../wrangler.jsonc" }),
  ],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src/web") },
  },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  name: "paraglide",
                  test: /paraglide/,
                },
              ],
            },
          },
        },
      },
    },
  },
});
