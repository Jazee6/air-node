import { Hono } from "hono";
import template from "../../../../../scripts/install.sh?raw";
import { AGENT_RELEASE_BASE } from "../constants.ts";
import type { AppEnv } from "../types.ts";

export function renderInstallScript(origin: string): string {
  return template.replaceAll("__AIRNODE_SERVER__", origin).replaceAll("__AIRNODE_RELEASE_BASE__", AGENT_RELEASE_BASE);
}

export const installRoutes = new Hono<AppEnv>().get("/install.sh", (c) =>
  c.body(renderInstallScript(new URL(c.req.url).origin), 200, {
    "content-type": "text/x-shellscript; charset=utf-8",
    "cache-control": "no-store",
  }),
);
