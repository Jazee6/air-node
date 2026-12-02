# Agent 主动通过 WebSocket 连接控制面

Workers 的出站请求不支持 gRPC，无法直接调用 Xray API；同时让控制面主动连入节点，需要节点开放管理端口，在 NAT 后也无法使用。因此每个节点运行一个 Agent，由它主动向控制面（每个节点对应一个 Durable Object）建立长期 WebSocket 连接：控制面经此下发配置与用户变更，Agent 经此上报流量与状态。Agent 再在本机通过 Xray 的 gRPC API 驱动 Xray。

## Considered Options

- **Agent 定时 HTTP 轮询**：实现最简单，但变更有延迟，请求量随节点数和频率线性增长。
- **控制面直连节点**：需要节点暴露并保护一个管理端点，NAT 后不可用。
