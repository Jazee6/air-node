import type { TemplateFormat } from "./formats.ts";

/**
 * 内置订阅模板：私网直连、国内直连、其余代理。规则集按需远程拉取，保持模板小巧（Worker CPU 10 ms 限制）。
 *
 * 目标客户端版本基线：
 * - mihomo：1.19+（使用 .mrs、fake-ip-filter-mode: rule、fake-ip-range6、direct-nameserver-follow-policy）
 * - sing-box：1.14+（使用 type: "fakeip" / "local" DNS、http_clients、route.default_http_client、action: "resolve"）
 * - Xray JSON：v2rayNG / Xray-core（v26.4.15+）
 *
 * 注入约定（管理员覆盖模板时同样适用）：
 * - mihomo：代理追加到顶层 proxies；proxy-groups 用 include-all-proxies: true 引用全部代理。
 * - sing-box：代理追加到 outbounds；selector/urltest 的 outbounds 中的 "{all}" 展开为全部代理。
 * - Xray JSON：每个代理生成一份完整配置，代理出站以 tag "proxy" 插入 outbounds 最前面（默认出站）。
 */

const JSDELIVR = "https://fastly.jsdelivr.net/gh";

const mihomo = `mixed-port: 7890
allow-lan: false
mode: rule
log-level: warning
ipv6: true
unified-delay: true
tcp-concurrent: true
profile:
  store-selected: true
  store-fake-ip: true
sniffer:
  enable: true
  force-dns-mapping: true
  parse-pure-ip: true
  sniff:
    HTTP:
      ports: [80, 8080-8880]
      override-destination: true
    TLS:
      ports: [443, 8443]
    QUIC:
      ports: [443, 8443]
dns:
  enable: true
  ipv6: true
  respect-rules: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-range6: fc00::/18
  fake-ip-filter-mode: rule
  fake-ip-filter:
    - RULE-SET,private,real-ip
    - RULE-SET,cn,real-ip
    - DOMAIN-SUFFIX,msftconnecttest.com,real-ip
    - DOMAIN-SUFFIX,msftncsi.com,real-ip
    - DOMAIN-SUFFIX,ntp.org,real-ip
    - DOMAIN-SUFFIX,time.windows.com,real-ip
    - DOMAIN-SUFFIX,time.apple.com,real-ip
    - MATCH,fake-ip
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  proxy-server-nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  direct-nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  direct-nameserver-follow-policy: true
  nameserver:
    - https://1.1.1.1/dns-query
    - https://8.8.8.8/dns-query
  nameserver-policy:
    "rule-set:private":
      - system
    "rule-set:cn":
      - https://dns.alidns.com/dns-query
      - https://doh.pub/dns-query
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
    proxy: DIRECT
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.mrs
    interval: 86400
  private-ip:
    type: http
    behavior: ipcidr
    format: mrs
    proxy: DIRECT
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geoip/private.mrs
    interval: 86400
  cn:
    type: http
    behavior: domain
    format: mrs
    proxy: DIRECT
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.mrs
    interval: 86400
  geolocation-!cn:
    type: http
    behavior: domain
    format: mrs
    proxy: DIRECT
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.mrs
    interval: 86400
  cn-ip:
    type: http
    behavior: ipcidr
    format: mrs
    proxy: DIRECT
    url: ${JSDELIVR}/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.mrs
    interval: 86400
rules:
  - RULE-SET,private,DIRECT
  - RULE-SET,private-ip,DIRECT,no-resolve
  - DST-PORT,853,REJECT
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
      { type: "local", tag: "system" },
      { type: "fakeip", tag: "fakeip", inet4_range: "198.18.0.0/15", inet6_range: "fc00::/18" },
    ],
    rules: [
      { rule_set: ["geosite-private"], server: "system" },
      { rule_set: ["geosite-cn"], server: "local" },
      {
        domain_suffix: ["msftconnecttest.com", "msftncsi.com", "ntp.org", "time.windows.com", "time.apple.com"],
        server: "local",
      },
      { query_type: ["A", "AAAA"], server: "fakeip" },
    ],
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
    {
      type: "urltest",
      tag: "auto",
      outbounds: ["{all}"],
      url: "https://www.gstatic.com/generate_204",
      interval: "5m",
      tolerance: 50,
    },
    { type: "direct", tag: "direct" },
  ],
  route: {
    rules: [
      { action: "sniff" },
      { type: "logical", mode: "or", rules: [{ protocol: "dns" }, { port: 53 }], action: "hijack-dns" },
      { ip_is_private: true, outbound: "direct" },
      { port: 853, action: "reject" },
      { rule_set: ["geosite-private", "geosite-cn"], outbound: "direct" },
      { rule_set: ["geosite-geolocation-!cn"], outbound: "proxy" },
      { action: "resolve", server: "remote" },
      { rule_set: ["geoip-cn"], outbound: "direct" },
    ],
    rule_set: [
      {
        type: "remote",
        tag: "geosite-private",
        format: "binary",
        url: `${JSDELIVR}/MetaCubeX/meta-rules-dat@sing/geo/geosite/private.srs`,
        update_interval: "1d",
      },
      {
        type: "remote",
        tag: "geosite-cn",
        format: "binary",
        url: `${JSDELIVR}/MetaCubeX/meta-rules-dat@sing/geo/geosite/cn.srs`,
        update_interval: "1d",
      },
      {
        type: "remote",
        tag: "geosite-geolocation-!cn",
        format: "binary",
        url: `${JSDELIVR}/MetaCubeX/meta-rules-dat@sing/geo/geosite/geolocation-!cn.srs`,
        update_interval: "1d",
      },
      {
        type: "remote",
        tag: "geoip-cn",
        format: "binary",
        url: `${JSDELIVR}/MetaCubeX/meta-rules-dat@sing/geo/geoip/cn.srs`,
        update_interval: "1d",
      },
    ],
    final: "proxy",
    auto_detect_interface: true,
    default_domain_resolver: "local",
    default_http_client: "direct",
  },
  experimental: {
    cache_file: { enabled: true, store_fakeip: true },
  },
};

const xray = {
  log: { loglevel: "warning" },
  dns: {
    servers: [
      "https://1.1.1.1/dns-query",
      "https://8.8.8.8/dns-query",
      {
        address: "https+local://223.5.5.5/dns-query",
        domains: ["geosite:cn"],
        expectIPs: ["geoip:cn"],
        skipFallback: true,
      },
      {
        address: "localhost",
        domains: ["geosite:private"],
        skipFallback: true,
      },
    ],
    disableFallbackIfMatch: true,
  },
  inbounds: [
    {
      tag: "socks",
      listen: "127.0.0.1",
      port: 10808,
      protocol: "socks",
      settings: { udp: true },
      sniffing: { enabled: true, destOverride: ["http", "tls", "quic"] },
    },
    {
      tag: "http",
      listen: "127.0.0.1",
      port: 10809,
      protocol: "http",
      sniffing: { enabled: true, destOverride: ["http", "tls", "quic"] },
    },
  ],
  outbounds: [
    { tag: "direct", protocol: "freedom", settings: { domainStrategy: "UseIP" } },
    { tag: "dns-out", protocol: "dns" },
    { tag: "block", protocol: "blackhole" },
  ],
  routing: {
    domainStrategy: "IPIfNonMatch",
    rules: [
      { inboundTag: ["socks"], port: 53, outboundTag: "dns-out" },
      { ip: ["geoip:private"], outboundTag: "direct" },
      { port: 853, outboundTag: "block" },
      { domain: ["geosite:private", "geosite:cn"], outboundTag: "direct" },
      { domain: ["geosite:geolocation-!cn"], outboundTag: "proxy" },
      { ip: ["geoip:cn"], outboundTag: "direct" },
    ],
  },
};

export const BUILTIN_TEMPLATES: Record<TemplateFormat, string> = {
  mihomo,
  "sing-box": JSON.stringify(singBox, null, 2),
  xray: JSON.stringify(xray, null, 2),
};
