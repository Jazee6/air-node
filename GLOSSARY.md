# AirNode

AirNode 是部署在 Cloudflare 上的开源控制面，由一名管理员集中管理多台 VPS 上的 Xray，为小团队的用户提供订阅与流量配额。

## 角色

**管理员 (Admin)**:
部署并运营一个 AirNode 实例的人，管理节点、用户与配额。
_Avoid_: 站长、Owner、运营者

**用户 (User)**:
使用订阅连接节点的团队成员，拥有自己的流量配额与到期时间。
_Avoid_: 客户、会员、Account、Client

**用户状态 (User Status)**:
由禁用标记、已用流量、流量配额与到期时间推导出的用户当前状态，取值为 启用 / 超额 / 到期 / 禁用 之一；它从不被单独存储。
_Avoid_: 停用、冻结、封禁

**禁用 (Disabled)**:
管理员手动关闭某个用户的状态，优先于其他所有状态，只能由管理员解除。
_Avoid_: 封禁、Ban、停用

**超额 (Over Quota)**:
用户在当前重置周期内的已用流量达到流量配额时的状态，在配额提高或周期重置时自动解除。
_Avoid_: 停用、流量用尽

**到期 (Expired)**:
当前时刻已超过用户到期时间时的状态，在续期后自动解除。
_Avoid_: 过期、失效

**代理凭据 (Proxy Credential)**:
用户在所有入站上共用的身份秘密（VLESS 的 UUID、Hysteria2 的密码），总是与订阅令牌一起轮换。
_Avoid_: UUID、密码、Key

## 基础设施

**控制面 (Control Plane)**:
运行在 Cloudflare 上的 AirNode 本体，是用户、节点与配额的唯一事实来源。
_Avoid_: 面板、后台、Master

**节点 (Node)**:
一台被 AirNode 管理、运行着 Agent 与 Xray 的 VPS。
_Avoid_: 服务器、Server、VPS、机器

**接入令牌 (Enrollment Token)**:
管理员创建节点时生成的一次性秘密，Agent 用它完成首次登记后即失效。
_Avoid_: 安装令牌、Join Key、Node Secret

**节点域名 (Node Domain)**:
控制面在 DNS 区域下为节点自动分配并维护的域名，用于直连入站、证书签发与经 CDN 转发，区别于节点操作系统自身的主机名。
_Avoid_: Hostname、主机名、解析域名

**节点流量上限 (Node Traffic Cap)**:
管理员为一个节点设定的、在该节点的重置周期内允许消耗的节点流量上限，用来对齐 VPS 商提供的流量额度；未设置表示不限。
_Avoid_: 节点配额、节点额度、Node Quota、Limit

**节点流量 (Node Traffic)**:
节点公网出口网卡在该节点当前重置周期内、按该节点计费方向统计的全部流量，包括非代理流量，不乘流量倍率。
_Avoid_: 节点用量、节点已用流量、Node Usage

**节点超限 (Node Over Cap)**:
节点流量达到节点流量上限时由规则推导出的节点状态；此时节点对所有用户停止服务，在周期重置或上限提高后自动解除。
_Avoid_: 节点停用、节点超额、节点禁用

**管理路径 (Admin Path)**:
管理员自定义的、打开管理界面的秘密 URL 路径，默认为 /admin；不知道它的人只会看到与不存在的页面相同的 404。
_Avoid_: 后台地址、安全入口、Secret Path

**初始化令牌 (Setup Token)**:
管理员首次初始化实例以及遗忘管理路径时用于找回或重置路径的密钥。
_Avoid_: 安装密钥、初始密码、Bootstrap Token

**节点调优 (Node Tuning)**:
AirNode 对节点操作系统施加的一组预定义优化（网络栈、防火墙、Swap 与资源上限、时间同步），可随时重新应用与还原。
_Avoid_: VPS 优化、系统优化、加速

**路由策略 (Routing Policy)**:
决定节点上的代理流量应被阻断或交由哪个出站转发的整体策略，包含基础屏蔽开关与有序路由规则，支持全局默认与按节点覆盖。
_Avoid_: ACL、黑名单、分流表

**路由规则 (Routing Rule)**:
路由策略中按优先级依次匹配的单条规则，由匹配条件与目标动作（直连、阻断或指定出站）组成。
_Avoid_: 分流规则、Rule Set

**出站 (Outbound)**:
节点将代理流量发往目的地址的转发通道定义（如直连、阻断、WireGuard/WARP、SOCKS/HTTP、受管节点链式或外部代理），可被路由策略引用；区别于节点诊断中探测到的出口 IP。
_Avoid_: 出口、落地、中转、Upstream

**中继凭据 (Relay Credential)**:
控制面为受管节点链式出站自动生成的内部代理凭据，注入目标节点的入站，不归属于任何用户，也不计入任何用户的流量配额。
_Avoid_: 转发密码、内部用户、Chain Key

**节点诊断 (Node Diagnostic)**:
管理员按需向节点发起的一组预定义只读检查与连通性、流媒体解锁或测速探测，不提供任意命令执行能力。
_Avoid_: 远程终端、SSH、排错脚本、健康检查

**节点组 (Node Group)**:
节点的命名集合，是向用户授予节点使用权的唯一单位。
_Avoid_: 分组、线路、Tag、Plan

**入站 (Inbound)**:
节点上一个对外提供服务的协议端点（例如某端口上的 VLESS-Reality 或 Hysteria2），归属于唯一一个节点。
_Avoid_: 线路、Listener、服务、Proxy

**Agent**:
运行在节点上的 AirNode 进程，代表控制面驱动该节点上的 Xray。
_Avoid_: 客户端、Daemon、Slave

## 流量

**流量配额 (Quota)**:
一个用户在一个重置周期内允许消耗的计费流量上限。
_Avoid_: 套餐、额度、Limit

**重置周期 (Reset Cycle)**:
用户已用流量或节点流量清零的时间规律，例如每月 1 日或每 30 天；用户与节点各自设定，互不相关。
_Avoid_: 账期、Billing Cycle

**到期时间 (Expiry)**:
用户可使用服务的截止时刻，与流量配额相互独立。
_Avoid_: 有效期、过期日

**在线 IP 上限 (Online IP Limit)**:
一个用户在单个节点上允许同时活跃的来源 IP 数量上限（IPv6 按 `/64` 聚合计数）；未设置表示不限。
_Avoid_: 设备数限制、连接数限制、并发数、IP Limit

**流量倍率 (Traffic Multiplier)**:
节点上的实际流量折算为计费流量时乘以的系数。
_Avoid_: 费率、Rate

**已用流量 (Usage)**:
用户在当前重置周期内、经流量倍率折算后的计费流量之和。
_Avoid_: 用量、消耗、Traffic

## 订阅

**订阅 (Subscription)**:
用户导入客户端、用于获取其可用节点连接信息的一个 URL。
_Avoid_: 订阅链接、Sub、配置链接

**订阅令牌 (Subscription Token)**:
嵌在订阅中、标识用户身份的不可猜测的秘密，是用户访问订阅与用户门户的唯一凭据，可被管理员重置。
_Avoid_: Key、UUID、密码

**订阅模板 (Subscription Template)**:
某一客户端格式的完整配置骨架（含分流规则），AirNode 向其中注入用户可用的入站后生成订阅内容。
_Avoid_: 规则模板、Profile、配置模板

**用户门户 (User Portal)**:
用户凭订阅令牌打开的只读页面，展示自己的已用流量、到期时间、可用节点状态与订阅。
_Avoid_: 用户中心、前台、Dashboard

## 通知

**通知 (Notification)**:
控制面把管理员选定的事件告知管理员的一条消息；只发给管理员，从不发给用户。
_Avoid_: 告警、提醒、Alert、消息推送

**通知渠道 (Notification Channel)**:
通知送达管理员的一种方式，目前为邮件与浏览器推送；各渠道互相独立，可分别启用。
_Avoid_: 通知方式、Provider、Sender

**推送设备 (Push Device)**:
管理员登记过、可接收浏览器推送通知的一个浏览器；可登记多个，随时移除。
_Avoid_: 订阅、Push Subscription、终端

**聚合通知 (Aggregated Notification)**:
开启后，控制面将 5 分钟窗口内发往同一通知渠道的多个事件按实体与类型折叠合并后发给管理员的一条通知。
_Avoid_: 通知摘要、消息合并、Digest
