# 登录挑战采用无状态 HMAC Cookie，验签通过后记录防重放

Passkey 登录起点 `POST /api/auth/login/options` 必须对未认证访问者开放。若像初始化（`/api/setup/options`）或新增 Passkey（`/api/admin/passkeys/options`）那样每次调用都向 D1 `auth_challenge` 写入一行，外部只需约 5 万次未认证请求就能耗尽 Cloudflare 免费套餐 10 万行/天的 D1 写入配额，连带阻断全站流量记账与管理操作。

因此，登录挑战改为由 Worker 签发一条 `HttpOnly; SameSite=Strict; Path=/api/auth` 的短时效（5 分钟）签名 Cookie（以 `SETUP_TOKEN` 派生 HMAC-SHA256 密钥；若部署方在初始化后移除 `SETUP_TOKEN`，则回退到 `setting` 表中按需生成一次的随机密钥），响应体仍返回 `challengeId` 以保持接口与前端流程不变。`POST /api/auth/login/verify` 先在内存中核验 Cookie 签名、过期时间与 `challengeId` 绑定，再校验 Passkey 签名；只有全部验签通过后，才在创建会话的同一个 D1 batch 中把 `challengeId` 写入 `auth_challenge` 作为一次性防重放标记（重复提交触发主键冲突而被拒绝）。由此实现未认证登录请求 0 次 D1 写入，同时保留严格的防重放保障。

初始化（需先校验 `SETUP_TOKEN`）与新增 Passkey（需已登录会话）本身受认证保护，继续直接复用 D1 `auth_challenge` 表，不额外引入 Cookie 状态。

## Considered Options

- **保留 D1 写入，仅靠文档建议用户配置 Cloudflare WAF 限流**：免费套餐开箱即暴露配额耗尽面，且要求用户额外维护 WAF 规则。
- **纯无状态签名 Cookie，不记录防重放**：实现更简单，但在 5 分钟有效期内同一份已签名的 WebAuthn assertion 若被截获，可在过期前重复换取新会话。
- **把签名载荷直接拼进 `challengeId` 而不用 `HttpOnly` Cookie**：少了 `SameSite=Strict` 与 `Path=/api/auth` Cookie 绑定，与会话 Cookie 的防护口径不一致。
