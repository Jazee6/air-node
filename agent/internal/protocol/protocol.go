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

	// MinXrayVersion 是 Agent 接受的最低 Xray 版本（docs/verification.md §1）。
	MinXrayVersion = "v26.4.15"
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
}

type RoutingPolicy struct {
	BlockPrivate    bool `json:"blockPrivate"`
	BlockBittorrent bool `json:"blockBittorrent"`
}

type DesiredState struct {
	XrayVersion string        `json:"xrayVersion"`
	Routing     RoutingPolicy `json:"routing"`
	Inbounds    []Inbound     `json:"inbounds"`
	Users       []User        `json:"users"`
	// AcmeCertificate 在有入站引用 acme 证书时提供
	AcmeCertificate *AcmeCertificate `json:"acmeCertificate,omitempty"`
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
	// OnlineIPs 是每个用户的在线 IP 数（只含有在线 IP 的用户）
	OnlineIPs map[string]int `json:"onlineIps,omitempty"`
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

type EnrollRequest struct {
	Token     string `json:"token"`
	PublicKey string `json:"publicKey"`
	Hostname  string `json:"hostname"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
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
	default:
		return nil, fmt.Errorf("unknown message type %q", env.Type)
	}
}
