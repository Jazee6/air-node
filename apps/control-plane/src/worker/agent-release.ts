import { AgentVersion } from "@airnode/protocol";
import * as v from "valibot";

import { AGENT_RELEASE_BASE } from "./constants.ts";

/** 最新发布的缓存时长：管理界面打开节点详情时读取，避免每次都请求 GitHub */
const CACHE_TTL_SECONDS = 600;
const CACHE_KEY = "https://airnode.internal/agent-release/latest";

const Manifest = v.object({ version: AgentVersion });

/**
 * 最新发布的 Agent 版本（读取 latest 发布的 manifest.json）；不可用时为 null。
 * 这里不验签：helper 会用内嵌公钥验证它实际安装的清单（ADR-0006）。
 */
export async function latestAgentVersion(): Promise<string | null> {
  const cache = caches.default;
  const cached = await cache.match(CACHE_KEY).catch(() => undefined);
  if (cached) return ((await cached.json()) as { version: string | null }).version;
  let version: string | null = null;
  try {
    const res = await fetch(`${AGENT_RELEASE_BASE}/manifest.json`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const parsed = v.safeParse(Manifest, await res.json());
      if (parsed.success) version = parsed.output.version;
    }
  } catch (e) {
    console.error("fetch agent release manifest failed", e);
  }
  const body = new Response(JSON.stringify({ version }), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${version ? CACHE_TTL_SECONDS : 60}` },
  });
  await cache.put(CACHE_KEY, body).catch(() => undefined);
  return version;
}
