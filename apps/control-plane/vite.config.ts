import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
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
});
