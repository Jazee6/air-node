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

type Transport struct {
	Type string `json:"type"`
}

type RealitySecurity struct {
	Type        string   `json:"type"`
	Target      string   `json:"target"`
	ServerNames []string `json:"serverNames"`
	PrivateKey  string   `json:"privateKey"`
	ShortIDs    []string `json:"shortIds"`
}

type Inbound struct {
	Tag            string          `json:"tag"`
	Protocol       string          `json:"protocol"`
	Port           int             `json:"port"`
	Transport      Transport       `json:"transport"`
	Security       RealitySecurity `json:"security"`
	Flow           string          `json:"flow"`
	TestCredential string          `json:"testCredential,omitempty"`
}

type User struct {
	ID         string `json:"id"`
	Credential string `json:"credential"`
	// ExpiresAt 为毫秒时间戳；nil 表示不过期。
	ExpiresAt *int64 `json:"expiresAt"`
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

// DecodeControl 解析控制面发来的消息，返回 *DesiredStateMessage 或 *Patch。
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
	default:
		return nil, fmt.Errorf("unknown message type %q", env.Type)
	}
}
