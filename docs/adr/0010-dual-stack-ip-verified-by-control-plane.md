# 双栈公网地址由控制面凭 cf-connecting-ip 验真

单条 WebSocket 连接只能走 IPv4 或 IPv6 其中之一，控制面无法只凭连接来源同时获知双栈节点的两个公网地址。现在由 Agent 在建连时与在线期间周期性地分别经 `tcp4` 与 `tcp6` 向控制面的签名端点报到，控制面只采信 Cloudflare 注入的 `cf-connecting-ip` 写入对应的 IPv4 或 IPv6 列，绝不信任节点在消息体里自报的任意 IP，以延续 ADR-0002「即使节点被攻破也无法篡改 DNS」的边界。当某一协议族在本机没有默认路由或连续探测失败时，Agent 通知控制面清空该族地址与对应 DNS 记录；未升级的旧版 Agent 仍由 WebSocket 握手的 `cf-connecting-ip` 填充对应地址族。

配置了 Cloudflare DNS Zone 且节点直连 DNS 同步成功后，VLESS-Reality 入站也改用直连域名（同时维护 `A` 与 `AAAA` 记录）；纯 IP 场景（无 Zone、DNS 尚未同步或 ACME 尚未生效的自签 TLS）下，双栈节点在订阅中按 IPv4 与 IPv6 拆为两条代理。

## Considered Options

- **Agent 读取本机网卡地址上报**：AWS、Oracle 等云厂商 VPS 位于 NAT 后，网卡上只有私网 IPv4，拿不到公网地址；同样存在被攻破节点伪造任意 IP 的风险。
- **Agent 请求第三方 IP 回显服务后在 `hello` 中自报**：引入外部依赖，且控制面无法校验自报地址的真实性，会破坏 ADR-0002 的零信任节点边界。
- **仅使用 WebSocket 来源 IP**：双栈节点永远只能感知单侧协议族，另一侧无法写入 DNS 或下发订阅。
