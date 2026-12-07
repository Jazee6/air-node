// Package enroll 用一次性接入令牌向控制面登记本节点。
package enroll

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

type Options struct {
	Server   string
	Token    string
	StateDir string
	OS       string
	// Tuning 表示安装时是否执行节点调优，作为该节点调优开关的初始值上报
	Tuning bool
	Client *http.Client
}

// Run 生成新的 Ed25519 密钥对，登记后写入 identity.json。
func Run(ctx context.Context, opts Options) (*identity.Identity, error) {
	server := strings.TrimRight(opts.Server, "/")
	if !strings.HasPrefix(server, "https://") && !strings.HasPrefix(server, "http://") {
		return nil, fmt.Errorf("invalid server %q", opts.Server)
	}
	key, err := identity.NewKey()
	if err != nil {
		return nil, err
	}
	hostname, _ := os.Hostname()
	body, _ := json.Marshal(protocol.EnrollRequest{
		Token:     opts.Token,
		PublicKey: identity.PublicKeyString(key),
		Hostname:  hostname,
		OS:        truncateUTF8(opts.OS, 64),
		Arch:      runtime.GOARCH,
		Tuning:    &opts.Tuning,
	})
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server+protocol.EnrollPath, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := opts.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if err != nil {
		return nil, fmt.Errorf("read enroll response: %w", err)
	}
	if res.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("enrollment token is invalid, expired or already used")
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("enroll failed: HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out protocol.EnrollResponse
	if err := json.Unmarshal(raw, &out); err != nil || out.NodeID == "" {
		return nil, fmt.Errorf("unexpected enroll response: %s", raw)
	}
	id := &identity.Identity{Server: server, NodeID: out.NodeID, PrivateKey: key}
	if err := id.Save(opts.StateDir); err != nil {
		return nil, err
	}
	return id, nil
}

// truncateUTF8 将字符串截断到不超过 maxBytes 字节且不破坏 UTF-8 字符边界（协议 OS 上限为 64）。
func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
