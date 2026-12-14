// Package protocol 定义 Agent ↔ 控制面的消息，与 packages/protocol（Valibot schema）保持一致。
// 两端用 packages/protocol/fixtures 下的同一批 golden JSON 做契约测试。
package protocol

import (
	"encoding/json"
	"fmt"
	"strconv"
)

const (
	Version = 1

	HeartbeatPing = "ping"
	HeartbeatPong = "pong"

	HeaderNode      = "X-AirNode-Node"
	HeaderTimestamp = "X-AirNode-Timestamp"
	HeaderSignature = "X-AirNode-Signature"

	ConnectPath = "/agent/v1/connect"
	EnrollPath  = "/agent/v1/enroll"
	IPPath      = "/agent/v1/ip"

	// MinXrayVersion 是 Agent 接受的最低 Xray 版本。
	MinXrayVersion = "v26.4.15"

	// v2 Agent 能力标识
	CapabilityOutboundsV2   = "outbounds-v2"
	CapabilityIPLimitV2     = "ip-limit-v2"
	CapabilityDiagnosticsV2 = "diagnostics-v2"
)

// SigningPayload 返回 nodeId|timestamp|path。
func SigningPayload(nodeID string, timestamp int64, path string) string {
	return nodeID + "|" + strconv.FormatInt(timestamp, 10) + "|" + path
}

// ---------------- 期望状态 ----------------

// 入站协议
const (
	ProtocolVless     = "vless"
	ProtocolHysteria2 = "hysteria2"
)

// 传输层：raw（Reality）、xhttp、ws（TLS），以及 hysteria（Hysteria2 固有）
const (
	TransportRaw      = "raw"
	TransportXHTTP    = "xhttp"
	TransportWS       = "ws"
	TransportHysteria = "hysteria"
)

// 安全层
const (
	SecurityReality = "reality"
	SecurityTLS     = "tls"
)

// 证书来源：CertSelfSigned 是 Agent 在本节点生成的自签证书；CertACME 是控制面按本节点 CSR
// 签发的证书（DesiredState.AcmeCertificate），私钥是此前响应 CsrRequest 时生成的。
const (
	CertSelfSigned = "self-signed"
	CertACME       = "acme"
)

type Transport struct {
	Type string `json:"type"`
	// Path 是 xhttp / ws 的 HTTP 路径
	Path string `json:"path,omitempty"`
	// HopPorts 是 hysteria 的 UDP 端口跳跃范围，由 helper 转发到入站端口
	HopPorts *PortRange `json:"hopPorts,omitempty"`
}

// PortRange 是闭区间端口范围。
type PortRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type CertificateRef struct {
	Source string `json:"source"`
}

// Security 是 Reality 或 TLS：按 Type 区分，只有对应类型的字段有值。
type Security struct {
	Type string `json:"type"`
	// Reality
	Target      string   `json:"target,omitempty"`
	ServerNames []string `json:"serverNames,omitempty"`
	PrivateKey  string   `json:"privateKey,omitempty"`
	ShortIDs    []string `json:"shortIds,omitempty"`
	// TLS
	Certificate *CertificateRef `json:"certificate,omitempty"`
}

type Inbound struct {
	Tag       string    `json:"tag"`
	Protocol  string    `json:"protocol"`
	Port      int       `json:"port"`
	Transport Transport `json:"transport"`
	Security  Security  `json:"security"`
	Flow      string    `json:"flow"`
}

type User struct {
	ID         string `json:"id"`
	Credential string `json:"credential"`
	// ExpiresAt 为毫秒时间戳；nil 表示不过期。
	ExpiresAt *int64 `json:"expiresAt"`
	// PeriodStart 是当前重置周期的起点（毫秒时间戳），也是周期标识。
	PeriodStart int64 `json:"periodStart"`
	// FlushThreshold 是落库阈值（实际流量字节）；nil 表示只按小时落库。
	FlushThreshold *int64 `json:"flushThreshold"`
	// MaxOnlineIPs 是单节点在线 IP 上限（IPv6 按 /64 聚合）；nil 表示不限（ADR-0013）。
	MaxOnlineIPs *int `json:"maxOnlineIps,omitempty"`
}

// IPLimitPolicy 是实例级在线 IP 上限的宽限期与冷却期策略（ADR-0013）。
type IPLimitPolicy struct {
	GraceSeconds    int `json:"graceSeconds"`
	CooldownSeconds int `json:"cooldownSeconds"`
}

type RoutingPolicy struct {
	BlockPrivate    bool `json:"blockPrivate"`
	BlockBittorrent bool `json:"blockBittorrent"`
}

// 自定义出站类型
const (
	OutboundWireGuard = "wireguard"
	OutboundSocks     = "socks"
	OutboundHTTP      = "http"
	OutboundVless     = "vless"
	OutboundHysteria2 = "hysteria2"
)

type OutboundTransport struct {
	Type string `json:"type"`
	Path string `json:"path,omitempty"`
	Host string `json:"host,omitempty"`
	Mode string `json:"mode,omitempty"`
}

type OutboundSecurity struct {
	Type                 string   `json:"type"`
	ServerName           string   `json:"serverName"`
	PublicKey            string   `json:"publicKey,omitempty"`
	ShortID              string   `json:"shortId,omitempty"`
	Fingerprint          string   `json:"fingerprint,omitempty"`
	ALPN                 []string `json:"alpn,omitempty"`
	PinnedPeerCertSha256 string   `json:"pinnedPeerCertSha256,omitempty"`
}

// DesiredOutbound 是下发到节点的自定义出站定义（受管链式由控制面合成为 vless 或 hysteria2）。
type DesiredOutbound struct {
	Tag  string `json:"tag"`
	Type string `json:"type"`
	// WireGuard
	SecretKey      string   `json:"secretKey,omitempty"`
	PeerPublicKey  string   `json:"peerPublicKey,omitempty"`
	Endpoint       string   `json:"endpoint,omitempty"`
	LocalAddresses []string `json:"localAddresses,omitempty"`
	Reserved       []int    `json:"reserved,omitempty"`
	MTU            int      `json:"mtu,omitempty"`
	// SOCKS / HTTP / VLESS / Hysteria2
	Address  string `json:"address,omitempty"`
	Port     int    `json:"port,omitempty"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	// HTTP TLS
	TLS                  bool   `json:"tls,omitempty"`
	ServerName           string `json:"serverName,omitempty"`
	PinnedPeerCertSha256 string `json:"pinnedPeerCertSha256,omitempty"`
	// VLESS
	UUID      string             `json:"uuid,omitempty"`
	Flow      string             `json:"flow,omitempty"`
	Transport *OutboundTransport `json:"transport,omitempty"`
	Security  *OutboundSecurity  `json:"security,omitempty"`
	// Hysteria2
	Auth        string `json:"auth,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// DesiredRoutingRule 是下发到节点的第 3/4 层生效路由规则。
type DesiredRoutingRule struct {
	Domains     []string `json:"domains,omitempty"`
	IPs         []string `json:"ips,omitempty"`
	Ports       string   `json:"ports,omitempty"`
	Protocols   []string `json:"protocols,omitempty"`
	InboundTags []string `json:"inboundTags,omitempty"`
	OutboundTag string   `json:"outboundTag"`
}

// RelayCredential 是注入目标落地入站的中继凭据（ADR-0012）。
type RelayCredential struct {
	ID         string `json:"id"`
	InboundTag string `json:"inboundTag"`
	Credential string `json:"credential"`
}

type DesiredState struct {
	XrayVersion string        `json:"xrayVersion"`
	Routing     RoutingPolicy `json:"routing"`
	Inbounds    []Inbound     `json:"inbounds"`
	Users       []User        `json:"users"`
	// AcmeCertificate 在有入站引用 acme 证书时提供
	AcmeCertificate *AcmeCertificate `json:"acmeCertificate,omitempty"`
	// Tuning 是节点调优；旧版控制面不下发，视为全部关闭
	Tuning *Tuning `json:"tuning,omitempty"`
	// NodeTraffic 是节点流量（ADR-0007）；旧版控制面不下发，此时不统计也不执行上限
	NodeTraffic *NodeTraffic `json:"nodeTraffic,omitempty"`
	// Outbounds 是本节点实际引用的自定义出站（outbounds-v2）
	Outbounds []DesiredOutbound `json:"outbounds,omitempty"`
	// RoutingRules 是第 3/4 层生效自定义路由规则（outbounds-v2）
	RoutingRules []DesiredRoutingRule `json:"routingRules,omitempty"`
	// DefaultOutbound 是节点默认出站 tag，空或 direct 表示内置直连（outbounds-v2）
	DefaultOutbound string `json:"defaultOutbound,omitempty"`
	// RelayCredentials 是注入落地入站的中继凭据（outbounds-v2，ADR-0012）
	RelayCredentials []RelayCredential `json:"relayCredentials,omitempty"`
	// IPLimit 是在线 IP 上限的宽限期与冷却期（ip-limit-v2，ADR-0013）
	IPLimit *IPLimitPolicy `json:"ipLimit,omitempty"`
}

// 计费方向
const (
	DirectionOut  = "out"
	DirectionBoth = "both"
	DirectionMax  = "max"
)

// NodeTraffic 是节点流量上限的配置（ADR-0007）：Agent 在本地累计公网出口网卡的流量，达到上限时停止 Xray。
type NodeTraffic struct {
	// CapBytes 是节点流量上限；nil 表示不限（只统计）
	CapBytes  *int64 `json:"capBytes"`
	Direction string `json:"direction"`
	// PeriodStart 是节点当前重置周期的起点（毫秒时间戳），也是周期标识
	PeriodStart int64 `json:"periodStart"`
	// PeriodEnd 是下一次重置的时刻；nil 表示不重置。断连时 Agent 也按此在本地清零
	PeriodEnd   *int64                  `json:"periodEnd"`
	Calibration *NodeTrafficCalibration `json:"calibration,omitempty"`
}

// NodeTrafficCalibration 是管理员对本周期节点流量的校准：同一个 ID 只应用一次，周期不符时忽略。
type NodeTrafficCalibration struct {
	ID          string `json:"id"`
	PeriodStart int64  `json:"periodStart"`
	Bytes       int64  `json:"bytes"`
}

// Tuning 是节点调优的四项开关（ADR-0006）；Generation 在“重新应用”时递增。
type Tuning struct {
	Network    bool  `json:"network"`
	Resources  bool  `json:"resources"`
	TimeSync   bool  `json:"timeSync"`
	Firewall   bool  `json:"firewall"`
	Generation int64 `json:"generation"`
}

// AcmeCertificate 是控制面签发的证书链（PEM，叶子证书在前）。
type AcmeCertificate struct {
	PEM string `json:"pem"`
}

// ---------------- 消息 ----------------

type Hello struct {
	Type            string  `json:"type"`
	ID              string  `json:"id"`
	ProtocolVersion int     `json:"protocolVersion"`
	AgentVersion    string  `json:"agentVersion"`
	XrayVersion     *string `json:"xrayVersion"`
	Revision        int64   `json:"revision"`
	OS              string  `json:"os"`
	Arch            string  `json:"arch"`
	Hostname        string  `json:"hostname"`
	// SelfSignedCertificate 是本节点自签证书的公开部分，控制面据此生成订阅中的证书固定
	SelfSignedCertificate *SelfSignedCertificate `json:"selfSignedCertificate,omitempty"`
	// Capabilities 是 v2 Agent 声明的能力集合；v1 Agent 省略
	Capabilities []string `json:"capabilities,omitempty"`
}

type SelfSignedCertificate struct {
	PEM        string `json:"pem"`
	ServerName string `json:"serverName"`
}

type DesiredStateMessage struct {
	Type     string       `json:"type"`
	ID       string       `json:"id"`
	Revision int64        `json:"revision"`
	State    DesiredState `json:"state"`
}

type PatchOp struct {
	Op     string `json:"op"`
	User   *User  `json:"user,omitempty"`
	UserID string `json:"userId,omitempty"`
}

type Patch struct {
	Type         string    `json:"type"`
	ID           string    `json:"id"`
	BaseRevision int64     `json:"baseRevision"`
	Revision     int64     `json:"revision"`
	Ops          []PatchOp `json:"ops"`
}

type AckError struct {
	Item    string `json:"item"`
	Message string `json:"message"`
}

type Ack struct {
	Type     string     `json:"type"`
	ID       string     `json:"id"`
	Revision int64      `json:"revision"`
	OK       bool       `json:"ok"`
	Errors   []AckError `json:"errors"`
}

type Memory struct {
	Total uint64 `json:"total"`
	Used  uint64 `json:"used"`
}

type Net struct {
	RxBps float64 `json:"rxBps"`
	TxBps float64 `json:"txBps"`
}

type XrayStatus struct {
	Running bool    `json:"running"`
	Version *string `json:"version"`
}

// IPLimitedUser 是当前处于在线 IP 上限冷却暂停中的用户摘要（ADR-0013）。
type IPLimitedUser struct {
	UserID    string `json:"userId"`
	Until     int64  `json:"until"`
	ActiveIPs int    `json:"activeIps"`
	Limit     int    `json:"limit"`
}

// IPLimitEvent（A→C）在 Agent 本地触发在线 IP 上限冷却暂停时上报（10 分钟节流，ADR-0013）。
type IPLimitEvent struct {
	Type            string `json:"type"`
	ID              string `json:"id"`
	UserID          string `json:"userId"`
	ActiveIPs       int    `json:"activeIps"`
	Limit           int    `json:"limit"`
	CooldownSeconds int    `json:"cooldownSeconds"`
	At              int64  `json:"at"`
}

type Status struct {
	Type   string     `json:"type"`
	ID     string     `json:"id"`
	At     int64      `json:"at"`
	CPU    float64    `json:"cpu"`
	Memory Memory     `json:"memory"`
	Load   [3]float64 `json:"load"`
	Net    Net        `json:"net"`
	Uptime float64    `json:"uptime"`
	Xray   XrayStatus `json:"xray"`
	// OnlineIPs 是每个用户的在线 IP 数（只含有在线 IP 的用户）；
	// nil 表示未采集或查询失败（序列化时省略），指向空 map 表示当前无在线 IP（序列化为 {}）。
	OnlineIPs *map[string]int `json:"onlineIps,omitempty"`
	// IPLimitedUsers 是当前处于在线 IP 上限冷却暂停中的用户摘要（ip-limit-v2）
	IPLimitedUsers []IPLimitedUser `json:"ipLimitedUsers,omitempty"`
	// Helper 是 helper 最近一次执行的结果；helper 从未运行时为 nil
	Helper *HelperStatus `json:"helper,omitempty"`
	// NodeTraffic 是本节点的节点流量；未统计时为 nil
	NodeTraffic *NodeTrafficReport `json:"nodeTraffic,omitempty"`
	// NodeTrafficError 是无法统计节点流量的原因（此时不执行上限）
	NodeTrafficError string `json:"nodeTrafficError,omitempty"`
}

// NodeTrafficReport 是 Agent 统计的节点流量。
type NodeTrafficReport struct {
	// Epoch 是节点流量账本的纪元：TotalRx/TotalTx 只在同一纪元内单调递增
	Epoch       string `json:"epoch"`
	PeriodStart int64  `json:"periodStart"`
	// Rx、Tx 是本周期网卡入站、出站字节数
	Rx int64 `json:"rx"`
	Tx int64 `json:"tx"`
	// Offset 是校准偏移：节点流量 = max(0, Offset + 按计费方向折算的 Rx/Tx)
	Offset int64 `json:"offset"`
	// TotalRx、TotalTx 是本纪元内的累计字节数（跨周期）
	TotalRx   int64  `json:"totalRx"`
	TotalTx   int64  `json:"totalTx"`
	Interface string `json:"interface"`
	// OverCap 表示 Agent 因节点超限停止了 Xray
	OverCap bool `json:"overCap"`
}

// helper 每一项的执行结果
const (
	ItemOn          = "on"
	ItemOff         = "off"
	ItemUnsupported = "unsupported"
	ItemFailed      = "failed"
)

// 防火墙后端
const (
	FirewallUFW       = "ufw"
	FirewallFirewalld = "firewalld"
	FirewallNftables  = "nftables"
	FirewallIptables  = "iptables"
	FirewallNone      = "none"
)

type HelperItem struct {
	State   string `json:"state"`
	Message string `json:"message,omitempty"`
}

type HelperItems struct {
	Network   HelperItem `json:"network"`
	Resources HelperItem `json:"resources"`
	TimeSync  HelperItem `json:"timeSync"`
	Firewall  HelperItem `json:"firewall"`
}

// HopRule 是一条已生效的端口跳跃转发：UDP Start–End → Port。
type HopRule struct {
	Start int `json:"start"`
	End   int `json:"end"`
	Port  int `json:"port"`
}

// HelperStatus 是 helper（root）写回的执行结果，Agent 原样随 status 上报。
type HelperStatus struct {
	At              int64       `json:"at"`
	Generation      int64       `json:"generation"`
	Items           HelperItems `json:"items"`
	FirewallBackend string      `json:"firewallBackend"`
	Hops            []HopRule   `json:"hops"`
	HopError        string      `json:"hopError,omitempty"`
	// Upgrade 是最近一次 Agent 自升级的结果
	Upgrade *AgentUpgrade `json:"upgrade,omitempty"`
}

// Agent 自升级的结果
const (
	UpgradeSucceeded   = "succeeded"
	UpgradeFailed      = "failed"
	UpgradeUnsupported = "unsupported"
)

// AgentUpgrade 是 helper 处理一次升级请求的结果。
type AgentUpgrade struct {
	// ID 是触发升级的 upgrade_agent 消息的 id
	ID      string `json:"id"`
	Version string `json:"version"`
	State   string `json:"state"`
	Message string `json:"message,omitempty"`
	At      int64  `json:"at"`
}

// UpgradeAgent（C→A）请 Agent 升级到 Version：Agent 写入 helper 的升级请求，由 helper 验签后替换二进制。
type UpgradeAgent struct {
	Type    string `json:"type"`
	ID      string `json:"id"`
	Version string `json:"version"`
}

// UsageEntry 是 (用户, 周期) 在当前账本纪元下的累计流量。
type UsageEntry struct {
	UserID      string `json:"userId"`
	PeriodStart int64  `json:"periodStart"`
	RawUp       int64  `json:"rawUp"`
	RawDown     int64  `json:"rawDown"`
}

// 落库原因
const (
	FlushHourly    = "hourly"
	FlushThreshold = "threshold"
	FlushPeriodEnd = "period_end"
	FlushReconnect = "reconnect"
)

// UsageFlush（A→C）携带累计值，重发是幂等的（ADR-0005）。
type UsageFlush struct {
	Type        string       `json:"type"`
	ID          string       `json:"id"`
	LedgerEpoch string       `json:"ledgerEpoch"`
	Reason      string       `json:"reason"`
	Entries     []UsageEntry `json:"entries"`
}

// UsageFlushAck（C→A）是已落库的累计值。
type UsageFlushAck struct {
	Type        string       `json:"type"`
	ID          string       `json:"id"`
	LedgerEpoch string       `json:"ledgerEpoch"`
	Entries     []UsageEntry `json:"entries"`
}

// RequestLiveUsage 请求这些用户未落库的实时增量。
type RequestLiveUsage struct {
	Type    string   `json:"type"`
	ID      string   `json:"id"`
	UserIDs []string `json:"userIds"`
}

// LiveUsage 回复 RequestLiveUsage；RawUp/RawDown 是尚未被确认的原始增量。
type LiveUsage struct {
	Type      string       `json:"type"`
	ID        string       `json:"id"`
	RequestID string       `json:"requestId"`
	Entries   []UsageEntry `json:"entries"`
}

// CsrRequest（C→A）请 Agent 生成新私钥与包含 Hostnames 的 CSR。
type CsrRequest struct {
	Type      string   `json:"type"`
	ID        string   `json:"id"`
	Hostnames []string `json:"hostnames"`
}

// Csr（A→C）回复 CsrRequest。
type Csr struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	RequestID string `json:"requestId"`
	CSR       string `json:"csr"`
}

// ---------------- 节点诊断（ADR-0014） ----------------

const (
	DiagnosticXrayLogs        = "xray_logs"
	DiagnosticAgentLogs       = "agent_logs"
	DiagnosticSelfCheck       = "self_check"
	DiagnosticOutboundPing    = "outbound_ping"
	DiagnosticStreamingUnlock = "streaming_unlock"
	DiagnosticSpeedtest       = "speedtest"

	UnlockNative      = "native"
	UnlockDNS         = "dns"
	UnlockUnavailable = "unavailable"
	UnlockFailed      = "failed"

	MaxDiagnosticLogBytes    = 32 * 1024
	MaxDiagnosticResultBytes = 64 * 1024
)

// RunDiagnostic（C→A）同步节点诊断请求。
type RunDiagnostic struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	OutboundTag string `json:"outboundTag,omitempty"`
	SentAt      *int64 `json:"sentAt,omitempty"`
}

// StartDiagnostic（C→A）异步节点诊断请求。
type StartDiagnostic struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	JobID       string `json:"jobId"`
	Kind        string `json:"kind"`
	OutboundTag string `json:"outboundTag,omitempty"`
}

// DiagnosticAccepted（A→C）确认接收异步诊断任务或拒绝原因。
type DiagnosticAccepted struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	JobID string `json:"jobId"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// DiagnosticResult（A→C）同步与异步节点诊断结果，整体 JSON 不超过 64 KiB。
type DiagnosticResult struct {
	Type        string          `json:"type"`
	ID          string          `json:"id"`
	RequestID   string          `json:"requestId,omitempty"`
	JobID       string          `json:"jobId,omitempty"`
	OK          bool            `json:"ok"`
	Kind        string          `json:"kind"`
	OutboundTag string          `json:"outboundTag,omitempty"`
	DurationMs  int64           `json:"durationMs"`
	Data        json.RawMessage `json:"data,omitempty"`
	Error       string          `json:"error,omitempty"`
}

type LogsDiagnosticData struct {
	Lines     string `json:"lines"`
	Truncated bool   `json:"truncated"`
	Bytes     int    `json:"bytes"`
}

type SelfCheckInbound struct {
	Tag       string `json:"tag"`
	Protocol  string `json:"protocol"`
	Port      int    `json:"port"`
	Network   string `json:"network"`
	Listening bool   `json:"listening"`
	Error     string `json:"error,omitempty"`
}

type SelfCheckCertInfo struct {
	DNSNames          []string `json:"dnsNames"`
	FingerprintSha256 string   `json:"fingerprintSha256"`
	NotAfter          int64    `json:"notAfter"`
}

type SelfCheckConfigSummary struct {
	InboundsCount         int    `json:"inboundsCount"`
	OutboundsCount        int    `json:"outboundsCount"`
	RoutingRulesCount     int    `json:"routingRulesCount"`
	UsersCount            int    `json:"usersCount"`
	RelayCredentialsCount int    `json:"relayCredentialsCount"`
	DefaultOutbound       string `json:"defaultOutbound"`
	DomainStrategy        string `json:"domainStrategy"`
	BlockPrivate          bool   `json:"blockPrivate"`
	BlockBittorrent       bool   `json:"blockBittorrent"`
}

type SelfCheckXray struct {
	Running       bool                   `json:"running"`
	Version       *string                `json:"version"`
	ConfigSummary SelfCheckConfigSummary `json:"configSummary"`
}

type SelfCheckCertificates struct {
	SelfSigned *SelfCheckCertInfo `json:"selfSigned,omitempty"`
	ACME       *SelfCheckCertInfo `json:"acme,omitempty"`
}

type SelfCheckNodeTraffic struct {
	OverCap        bool   `json:"overCap"`
	UsedBytes      int64  `json:"usedBytes"`
	CapBytes       *int64 `json:"capBytes"`
	RemainingBytes *int64 `json:"remainingBytes"`
	Interface      string `json:"interface"`
}

type SelfCheckDiagnosticData struct {
	CheckedAt     int64                 `json:"checkedAt"`
	ClockOffsetMs *int64                `json:"clockOffsetMs,omitempty"`
	Xray          SelfCheckXray         `json:"xray"`
	Inbounds      []SelfCheckInbound    `json:"inbounds"`
	Certificates  SelfCheckCertificates `json:"certificates"`
	Helper        *HelperStatus         `json:"helper,omitempty"`
	NodeTraffic   *SelfCheckNodeTraffic `json:"nodeTraffic,omitempty"`
}

type OutboundPingDiagnosticData struct {
	Target     string `json:"target"`
	Reachable  bool   `json:"reachable"`
	ConnectMs  *int64 `json:"connectMs,omitempty"`
	TTFBMs     *int64 `json:"ttfbMs,omitempty"`
	StatusCode *int   `json:"statusCode,omitempty"`
	ExitIP     string `json:"exitIp,omitempty"`
	Error      string `json:"error,omitempty"`
}

type StreamingUnlockItem struct {
	Platform  string `json:"platform"`
	Status    string `json:"status"`
	Region    string `json:"region,omitempty"`
	Detail    string `json:"detail,omitempty"`
	LatencyMs int64  `json:"latencyMs"`
}

type StreamingUnlockDiagnosticData struct {
	ExitIP string                `json:"exitIp,omitempty"`
	Items  []StreamingUnlockItem `json:"items"`
}

type SpeedtestDiagnosticData struct {
	Provider      string  `json:"provider"`
	ExitIP        string  `json:"exitIp,omitempty"`
	DownloadBytes int64   `json:"downloadBytes"`
	DownloadMs    int64   `json:"downloadMs"`
	DownloadBps   float64 `json:"downloadBps"`
	UploadBytes   int64   `json:"uploadBytes"`
	UploadMs      int64   `json:"uploadMs"`
	UploadBps     float64 `json:"uploadBps"`
	TotalBytes    int64   `json:"totalBytes"`
	Error         string  `json:"error,omitempty"`
}

type EnrollRequest struct {
	Token     string `json:"token"`
	PublicKey string `json:"publicKey"`
	Hostname  string `json:"hostname"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
	// Tuning 表示安装时是否执行节点调优（安装脚本的 --no-tune 为 false）
	Tuning *bool `json:"tuning,omitempty"`
}

type EnrollResponse struct {
	NodeID string `json:"nodeId"`
}

// DecodeControl 解析控制面发来的消息，返回 *DesiredStateMessage、*Patch 或 *UsageFlushAck。
func DecodeControl(data []byte) (any, error) {
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, err
	}
	switch env.Type {
	case "desired_state":
		var m DesiredStateMessage
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "patch":
		var m Patch
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "usage_flush_ack":
		var m UsageFlushAck
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "request_live_usage":
		var m RequestLiveUsage
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "csr_request":
		var m CsrRequest
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "upgrade_agent":
		var m UpgradeAgent
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "run_diagnostic":
		var m RunDiagnostic
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case "start_diagnostic":
		var m StartDiagnostic
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	default:
		return nil, fmt.Errorf("unknown message type %q", env.Type)
	}
}
