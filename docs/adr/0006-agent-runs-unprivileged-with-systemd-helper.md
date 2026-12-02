# Agent 以非特权用户运行，特权操作交给 systemd 助手

常驻的 Agent 与 Xray 都以专用的非特权用户 `airnode` 运行，只通过 systemd 的 AmbientCapabilities 获得 `CAP_NET_BIND_SERVICE`。需要 root 的操作（节点调优、防火墙随入站联动、Agent 自身升级）由一个 root 所有、只读的 oneshot 助手（同一二进制的 `helper` 子命令）完成。助手由 systemd `.path` 单元触发，只读取 Agent 写下的声明式期望状态文件（端口列表、调优档位、目标版本），并把它当作不可信输入严格校验，然后执行预定义动作。助手不提供任何执行任意命令的通道。

Agent 的二进制与助手都归 root 所有，`airnode` 用户不可写；Agent 自身的升级包由助手用内嵌的 Ed25519 公钥验签后再替换。这样即使 Agent 被攻破，也无法借由替换二进制获得 root。

## Considered Options

- **Agent 以 root 运行、Xray 降权**：实现最简单，但一旦 Agent 被攻破就等于失去整台节点。
- **完全非 root、放弃联动**：调优只能在安装时执行一次，新入站的端口需要管理员手动放行。
