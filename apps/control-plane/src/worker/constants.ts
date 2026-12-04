/** M1 固定的 Xray 版本（≥ MIN_XRAY_VERSION）；M5 起可在实例设置中修改 */
export const XRAY_VERSION = "v26.11.9";

/** 接入令牌有效期 */
export const ENROLLMENT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** 连接签名的时间窗（秒） */
export const SIGNATURE_WINDOW_SECONDS = 60;

/** 节点上保留的端口：Xray gRPC API 监听 127.0.0.1:10085（与 Agent 渲染的配置一致） */
export const RESERVED_PORTS: readonly number[] = [10085];

/** Agent 二进制的默认下载地址前缀，安装脚本追加 `airnode-agent-linux-<arch>` */
export const AGENT_RELEASE_BASE = "https://github.com/Jazee6/air-node/releases/latest/download";

/** 超过这个时长没有收到心跳或消息，即视为不在线（Agent 每 30 秒发一次心跳） */
export const ONLINE_GRACE_MS = 90 * 1000;
