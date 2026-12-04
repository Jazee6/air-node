/**
 * 用内置模板渲染各格式的样例订阅，供 CI 用真实客户端校验（.github/workflows/ci.yml 的 clients 任务）。
 *
 *   bun packages/domain/scripts/render-samples.ts <输出目录>
 *
 * 输出 {场景}.mihomo.yaml、{场景}.sing-box.json 与 {场景}.xray-{序号}.json（Xray 订阅是配置数组，逐个校验）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type SubscriptionProxy, placeholderProxy, renderSubscription } from "../src/index.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun packages/domain/scripts/render-samples.ts <outdir>");
  process.exit(1);
}

const proxy = (name: string, host: string, n: number): SubscriptionProxy => ({
  name,
  host,
  port: 443,
  protocol: "vless",
  credential: `c1b2d3e4-0000-4000-8000-00000000000${n}`,
  flow: "xtls-rprx-vision",
  security: {
    type: "reality",
    serverName: "www.example.com",
    publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
    shortId: "6ba85179e30d4fc2",
  },
  requires: ["vless-reality"],
});

const cases: Record<string, SubscriptionProxy[]> = {
  // 多个节点、IPv6 地址与重名节点
  normal: [
    proxy("东京 Reality", "203.0.113.10", 1),
    proxy("香港 Reality", "2001:db8::1", 2),
    proxy("东京 Reality", "203.0.113.11", 3),
  ],
  // 用户不可用时的占位节点
  placeholder: [placeholderProxy("流量已用尽")],
};

mkdirSync(dir, { recursive: true });
for (const [name, proxies] of Object.entries(cases)) {
  writeFileSync(join(dir, `${name}.mihomo.yaml`), renderSubscription("mihomo", proxies));
  writeFileSync(join(dir, `${name}.sing-box.json`), renderSubscription("sing-box", proxies));
  const configs = JSON.parse(renderSubscription("xray", proxies)) as unknown[];
  configs.forEach((config, i) => writeFileSync(join(dir, `${name}.xray-${i}.json`), JSON.stringify(config, null, 2)));
}
console.log(`rendered samples to ${dir}`);
