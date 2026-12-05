package agent

import (
	"bytes"
	"os"
	"path/filepath"

	"github.com/Jazee6/air-node/agent/internal/helper"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// syncHelper 由期望状态计算 helper 的期望状态（调优、入站端口、端口跳跃），内容变化时写入
// desired.json，由 systemd .path 单元触发 root helper 执行（ADR-0006）。
func (a *Agent) syncHelper(state protocol.DesiredState) {
	if a.HelperDesired == "" {
		return
	}
	raw := helper.FromState(state).Encode()
	if old, err := os.ReadFile(a.HelperDesired); err == nil && bytes.Equal(old, raw) {
		return
	}
	if err := os.MkdirAll(filepath.Dir(a.HelperDesired), 0o755); err != nil {
		a.Log.Error("create helper dir", "err", err)
		return
	}
	if err := identity.WriteFileAtomic(a.HelperDesired, raw, 0o644); err != nil {
		a.Log.Error("write helper desired state", "err", err)
		return
	}
	a.Log.Info("helper desired state updated")
}

// requestUpgrade 写入升级请求，由 .path 单元触发 helper 下载、验签并替换二进制（ADR-0006）。
// 结果由 helper 写入 status.json，随 status 上报；成功时 Agent 会被重启。
func (a *Agent) requestUpgrade(m *protocol.UpgradeAgent) {
	if a.HelperUpgrade == "" {
		a.Log.Warn("agent upgrade requested but helper is not configured")
		return
	}
	req := helper.UpgradeRequest{Version: m.Version, ID: m.ID}
	if _, err := helper.ParseUpgrade(req.Encode()); err != nil {
		a.Log.Error("reject upgrade request", "err", err)
		return
	}
	if err := os.MkdirAll(filepath.Dir(a.HelperUpgrade), 0o755); err != nil {
		a.Log.Error("create helper dir", "err", err)
		return
	}
	if err := identity.WriteFileAtomic(a.HelperUpgrade, req.Encode(), 0o644); err != nil {
		a.Log.Error("write upgrade request", "err", err)
		return
	}
	a.Log.Info("agent upgrade requested", "version", m.Version)
}
