/** 接入令牌有效期 */
export const ENROLLMENT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** 连接签名的时间窗（秒） */
export const SIGNATURE_WINDOW_SECONDS = 60;

/** 节点上保留的端口：Xray gRPC API 监听 127.0.0.1:10085（与 Agent 渲染的配置一致） */
export const RESERVED_PORTS: readonly number[] = [10085];

/** Agent 发布压缩包的默认下载地址前缀，安装脚本追加 `airnode-agent-linux-<arch>.tar.gz` */
export const AGENT_RELEASE_BASE = "https://github.com/Jazee6/air-node/releases/latest/download";

/** 超过这个时长没有收到心跳或消息，即视为不在线（Agent 每 30 秒发一次心跳） */
export const ONLINE_GRACE_MS = 90 * 1000;

/** 断连（或停止状态上报）超过这个时长记为离线，写入 node.offline（architecture §7.3） */
export const OFFLINE_AFTER_MS = 3 * 60 * 1000;

/** 管理员拉取实时增量时等待 Agent 回复的上限 */
export const LIVE_USAGE_TIMEOUT_MS = 3000;
/** DO 等待 Agent 生成 CSR 的时长（生成 P-256 私钥只需毫秒级，余量留给网络） */
export const CSR_TIMEOUT_MS = 15_000;
/** 同步节点诊断等待 Agent 回复的上限（ADR-0014） */
export const SYNC_DIAGNOSTIC_TIMEOUT_MS = 8_000;
/** 异步节点诊断等待 Agent 确认接收（diagnostic_accepted）的上限 */
export const ASYNC_DIAGNOSTIC_ACCEPT_TIMEOUT_MS = 5_000;
/** 异步节点诊断结果在 DO 存储 diag:current 中的保留时长（10 分钟 TTL） */
export const ASYNC_DIAGNOSTIC_TTL_MS = 10 * 60_000;
/** 异步节点诊断处于 running 状态超过此时长未收到结果即视为超时释放并发锁 */
export const ASYNC_DIAGNOSTIC_STALE_RUNNING_MS = 60_000;
/** 带宽测速要求距节点流量上限的最小余量（200 MiB，ADR-0014） */
export const SPEEDTEST_MIN_REMAINING_BYTES = 200 * 1024 * 1024;

/** 总览中“即将超额”：已用流量达到配额的这个比例 */
export const NEAR_QUOTA_RATIO = 0.8;

/** 总览中“即将到期”：到期时间在这个时长之内 */
export const NEAR_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
