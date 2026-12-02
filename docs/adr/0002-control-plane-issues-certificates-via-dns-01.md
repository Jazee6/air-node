# 由控制面通过 DNS-01 签发节点证书

Hysteria2 等需要 TLS 证书的入站，其证书由控制面在 Worker 内完成 ACME DNS-01 签发：控制面用管理员授权的 Cloudflare API 令牌在其托管的 Zone 中为节点创建 DNS 记录与验证记录，证书私钥由 Agent 在节点上生成，控制面只接收 CSR，签发后把证书经 WebSocket 推送给 Agent，并由 Cron 负责续期。这样节点无需开放 80 端口，也不必持有 Cloudflare 令牌——即使节点被攻破，也无法篡改 DNS。

自定义域名是可选的：没有 Cloudflare Zone 的部署，由 Agent 生成自签证书并把指纹上报给控制面，订阅中下发指纹做证书固定；对不支持指纹固定的客户端格式，直接剔除该入站，绝不降级为 insecure。

## Considered Options

- **Agent 本地 HTTP-01**：要求域名已解析到节点且 80 端口空闲，证书逻辑分散在每个节点。
- **允许 insecure**：兼容性最好，但会把用户暴露给中间人攻击。
