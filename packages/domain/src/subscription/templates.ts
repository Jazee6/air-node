import type { TemplateFormat } from "./formats.ts";

/**
 * 内置订阅模板：国内直连、其余代理。规则集按需远程拉取，保持模板小巧（Worker CPU 10 ms 限制）。
 *
 * 注入约定（管理员覆盖模板时同样适用）：
 * - mihomo：代理追加到顶层 proxies；proxy-groups 用 include-all-proxies: true 引用全部代理。
 * - sing-box：代理追加到 outbounds；selector/urltest 的 outbounds 中的 "{all}" 展开为全部代理。
 * - Xray JSON：每个代理生成一份完整配置，代理出站以 tag "proxy" 插入 outbounds 最前面（默认出站）。
 */

const JSDELIVR = "https://testingcf.jsdelivr.net/gh";

const mihomo = `mixed-port: 7890
allow-lan: false
mode: rule
log-level: warning
ipv6: true
unified-delay: true
tcp-concurrent: true
dns:
  enable: true
  ipv6: true
  enhanced-mode: fake-ip
  fake-ip-filter:
    - "+.lan"
    - "+.local"
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  nameserver-policy:
    "rule-set:geolocation-!cn":
      - https://1.1.1.1/dns-query
      - https://8.8.8.8/dns-query
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - AUTO
    include-all-proxies: true
  - name: AUTO
    type: url-test
    include-all-proxies: true
    url: https://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
rule-providers:
  private:
    type: http
    behavior: domain
    format: mrs
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.mrs
    interval: 86400
  cn:
    type: http
    behavior: domain
    format: mrs
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.mrs
    interval: 86400
  geolocation-!cn:
    type: http
    behavior: domain
    format: mrs
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.mrs
    interval: 86400
  cn-ip:
    type: http
    behavior: ipcidr
    format: mrs
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.mrs
    interval: 86400
rules:
  - RULE-SET,private,DIRECT
  - RULE-SET,cn,DIRECT
  - RULE-SET,geolocation-!cn,PROXY
  - RULE-SET,cn-ip,DIRECT
  - MATCH,PROXY
`;

const singBox = {
  log: { level: "warn" },
  dns: {
    servers: [
      { type: "https", tag: "remote", server: "1.1.1.1", detour: "proxy" },
      { type: "https", tag: "local", server: "223.5.5.5" },
    ],
    rules: [{ rule_set: ["geosite-cn"], server: "local" }],
    final: "remote",
    strategy: "prefer_ipv4",
  },
  inbounds: [
    {
      type: "tun",
      tag: "tun-in",
      address: ["172.19.0.1/30", "fdfe:dcba:9876::1/126"],
      auto_route: true,
      strict_route: true,
    },
    { type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: 2080 },
  ],
  // 规则集直接下载，不经代理（sing-box 1.14+）
  http_clients: [{ tag: "direct" }],
  outbounds: [
    { type: "selector", tag: "proxy", outbounds: ["auto", "{all}"] },
    { type: "urltest", tag: "auto", outbounds: ["{all}"] },
    { type: "direct", tag: "direct" },
  ],
  route: {
    rules: [
      { action: "sniff" },
      { protocol: "dns", action: "hijack-dns" },
      { ip_is_private: true, outbound: "direct" },
      { rule_set: ["geosite-cn", "geoip-cn"], outbound: "direct" },
    ],
    rule_set: [
      {
        type: "remote",
        tag: "geosite-cn",
        format: "binary",
        url: JSDELIVR + "/SagerNet/sing-geosite@rule-set/geosite-cn.srs",
      },
      {
        type: "remote",
        tag: "geoip-cn",
        format: "binary",
        url: JSDELIVR + "/SagerNet/sing-geoip@rule-set/geoip-cn.srs",
      },
    ],
    final: "proxy",
    auto_detect_interface: true,
    default_domain_resolver: "local",
    default_http_client: "direct",
  },
};

const xray = {
  log: { loglevel: "warning" },
  dns: {
    servers: ["1.1.1.1", "8.8.8.8", { address: "223.5.5.5", domains: ["geosite:cn"], expectIPs: ["geoip:cn"] }],
  },
  inbounds: [
    {
      tag: "socks",
      listen: "127.0.0.1",
      port: 10808,
      protocol: "socks",
      settings: { udp: true },
      sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true },
    },
    {
      tag: "http",
      listen: "127.0.0.1",
      port: 10809,
      protocol: "http",
      sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true },
    },
  ],
  outbounds: [
    { tag: "direct", protocol: "freedom" },
    { tag: "block", protocol: "blackhole" },
  ],
  routing: {
    domainStrategy: "IPIfNonMatch",
    rules: [
      { ip: ["geoip:private"], outboundTag: "direct" },
      { domain: ["geosite:private", "geosite:cn"], outboundTag: "direct" },
      { ip: ["geoip:cn"], outboundTag: "direct" },
    ],
  },
};

export const BUILTIN_TEMPLATES: Record<TemplateFormat, string> = {
  mihomo,
  "sing-box": JSON.stringify(singBox, null, 2),
  xray: JSON.stringify(xray, null, 2),
};
