/**
 * 用内置模板渲染各格式的样例订阅，供 CI 用真实客户端校验（.github/workflows/ci.yml 的 clients 任务）。
 *
 *   bun packages/domain/scripts/render-samples.ts <输出目录>
 *
 * 输出 {场景}.mihomo.yaml、{场景}.sing-box.json 与 {场景}.xray-{序号}.json（Xray 订阅是配置数组，逐个校验）。
 * 每种格式只包含能力矩阵允许的代理，与真实订阅一致。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type SubscriptionFormat,
  type SubscriptionProxy,
  type TlsClientSecurity,
  filterForFormat,
  placeholderProxy,
  renderSubscription,
} from "../src/index.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun packages/domain/scripts/render-samples.ts <outdir>");
  process.exit(1);
}

const credential = (n: number) => `c1b2d3e4-0000-4000-8000-00000000000${n}`;

const reality = (name: string, host: string, n: number): SubscriptionProxy => ({
  name,
  host,
  port: 443,
  protocol: "vless",
  credential: credential(n),
  flow: "xtls-rprx-vision",
  transport: { type: "raw" },
  security: {
    type: "reality",
    serverName: "www.example.com",
    publicKey: "yBaw532IIUNuQWDTncozoBaLJmcd1JZzvsHUgVPxMk8",
    shortId: "6ba85179e30d4fc2",
  },
});

// 自签证书：取协议 fixture 中 Agent 上报的证书
const cert = JSON.parse(readFileSync(new URL("../../protocol/fixtures/hello-cert.json", import.meta.url), "utf8"))
  .selfSignedCertificate as { pem: string; serverName: string };
const der = Uint8Array.from(atob(cert.pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", der))]
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");
const pinned: TlsClientSecurity = { type: "tls", serverName: cert.serverName, pin: { sha256, pem: cert.pem } };

const tlsCases: SubscriptionProxy[] = [
  {
    name: "东京 Hysteria2",
    host: "203.0.113.10",
    port: 443,
    protocol: "hysteria2",
    credential: credential(1),
    security: pinned,
  },
  {
    name: "东京 Hysteria2 端口跳跃",
    host: "203.0.113.10",
    port: 8443,
    protocol: "hysteria2",
    credential: credential(1),
    security: pinned,
    hopPorts: { start: 20000, end: 30000 },
  },
  {
    name: "东京 XHTTP",
    host: "203.0.113.10",
    port: 8443,
    protocol: "vless",
    credential: credential(1),
    flow: "",
    transport: { type: "xhttp", path: "/a1b2c3" },
    security: pinned,
  },
  {
    name: "东京 XHTTP CDN",
    host: "tokyo-cdn.example.com",
    port: 443,
    protocol: "vless",
    credential: credential(1),
    flow: "",
    transport: { type: "xhttp", path: "/xhttp", mode: "packet-up" },
    security: { type: "tls", serverName: "tokyo-cdn.example.com", pin: null },
  },
  {
    name: "香港 WS",
    host: "2001:db8::1",
    port: 2053,
    protocol: "vless",
    credential: credential(2),
    flow: "",
    transport: { type: "ws", path: "/ws" },
    security: pinned,
  },
];

const cases: Record<string, SubscriptionProxy[]> = {
  // 多个节点、IPv6 地址与重名节点
  normal: [
    reality("东京 Reality", "203.0.113.10", 1),
    reality("香港 Reality", "2001:db8::1", 2),
    reality("东京 Reality", "203.0.113.11", 3),
  ],
  // 自签证书的 TLS 入站（按指纹或内联 PEM 固定）
  tls: [reality("东京 Reality", "203.0.113.10", 1), ...tlsCases],
  // 用户不可用时的占位节点
  placeholder: [placeholderProxy("已超额")],
};

const only = (proxies: SubscriptionProxy[], format: SubscriptionFormat) => filterForFormat(proxies, format);

mkdirSync(dir, { recursive: true });
for (const [name, proxies] of Object.entries(cases)) {
  writeFileSync(join(dir, `${name}.mihomo.yaml`), renderSubscription("mihomo", only(proxies, "mihomo")));
  writeFileSync(join(dir, `${name}.sing-box.json`), renderSubscription("sing-box", only(proxies, "sing-box")));
  writeFileSync(join(dir, `${name}.links.txt`), renderSubscription("links", only(proxies, "links")));
  const configs = JSON.parse(renderSubscription("xray", only(proxies, "xray"))) as unknown[];
  configs.forEach((config, i) => writeFileSync(join(dir, `${name}.xray-${i}.json`), JSON.stringify(config, null, 2)));
}
console.log(`rendered samples to ${dir}`);
