package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// Runner 执行一个预定义的系统命令，返回合并后的输出。测试中替换为假实现以断言参数。
type Runner interface {
	Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error)
}

// ExecRunner 是真实的 Runner。
type ExecRunner struct{}

func (ExecRunner) Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C"}
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return string(out), &ExitError{Code: exit.ExitCode(), Output: strings.TrimSpace(string(out))}
		}
		return string(out), err
	}
	return string(out), nil
}

// ExitError 是命令以非零状态退出。
type ExitError struct {
	Code   int
	Output string
}

func (e *ExitError) Error() string {
	if e.Output == "" {
		return fmt.Sprintf("exit status %d", e.Code)
	}
	return fmt.Sprintf("exit status %d: %s", e.Code, tail(e.Output, 300))
}

// Helper 执行期望状态。Root 是文件系统前缀（生产为 "/"，测试为临时目录）。
type Helper struct {
	Root string
	// DesiredPath 是 desired.json 的绝对路径（不含 Root 前缀，由 Root 拼接）
	DesiredPath string
	// UpgradePath 是 upgrade.json 的绝对路径（不含 Root 前缀）；Upgrader 为 nil 时不处理升级
	UpgradePath string
	Upgrader    *Upgrader
	Run         Runner
	Log         *slog.Logger
	Now         func() time.Time
}

func (h *Helper) path(p string) string { return filepath.Join(h.Root, p) }

func (h *Helper) statusDir() string { return h.path(StatusDir) }

func (h *Helper) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

func (h *Helper) logger() *slog.Logger {
	if h.Log != nil {
		return h.Log
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// record 是 helper 记住的、由它做出的改动；还原时只撤销这些改动。保存在 root 专属目录中。
type record struct {
	// SysctlBackup 是首次应用网络调优前的原值；非空表示网络调优已应用
	SysctlBackup map[string]string `json:"sysctlBackup,omitempty"`
	// Swapfile 为 true 表示 swapfile 由 helper 创建
	Swapfile bool `json:"swapfile,omitempty"`
	// Limits 为 true 表示资源上限的 drop-in 由 helper 写入
	Limits bool `json:"limits,omitempty"`
	// FirewalldZone 是加入了 airnode service 的 zone
	FirewalldZone string `json:"firewalldZone,omitempty"`
	// Nft 是最近一次写入的 nftables 规则的描述（nftFingerprint），用于跳过未变化的同步
	Nft string `json:"nft,omitempty"`
	// UpgradeID 是最近处理过的升级请求；Upgrade 是其结果
	UpgradeID string                 `json:"upgradeId,omitempty"`
	Upgrade   *protocol.AgentUpgrade `json:"upgrade,omitempty"`
}

const recordFile = "record.json"

func (h *Helper) loadRecord() (record, error) {
	var r record
	raw, err := os.ReadFile(filepath.Join(h.statusDir(), recordFile))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r, nil
		}
		h.logger().Error("read record", "err", err)
		return r, fmt.Errorf("read %s: %w", recordFile, err)
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		h.logger().Error("corrupt record", "err", err)
		return record{}, fmt.Errorf("corrupt %s: %w", recordFile, err)
	}
	return r, nil
}

func (h *Helper) saveRecord(r record) error {
	raw, _ := json.MarshalIndent(r, "", "  ")
	return identity.WriteFileAtomic(filepath.Join(h.statusDir(), recordFile), raw, 0o600)
}

func (h *Helper) ensureStatusDir() error {
	dir := h.statusDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return os.Chmod(dir, 0o755)
}

// Apply 读取 desired.json 并执行，然后处理新的升级请求。desired.json 在执行期间被改写时再执行一次
// （.path 单元在服务运行期间不会再次触发）。总是写回 status.json，错误只记录在其中，不让服务失败
// （否则 .path 单元的触发次数限制可能让它停止工作）。
func (h *Helper) Apply(ctx context.Context) error {
	if err := h.ensureStatusDir(); err != nil {
		return err
	}
	if err := h.applyDesired(ctx); err != nil {
		return err
	}
	return h.applyUpgrade(ctx)
}

// applyUpgrade 处理升级请求，把结果写入 record 与 status.json（升级会重启 Agent，放在最后）
func (h *Helper) applyUpgrade(ctx context.Context) error {
	if h.UpgradePath == "" || h.Upgrader == nil {
		return nil
	}
	rec, err := h.loadRecord()
	if err != nil {
		// record.json 损坏时拒绝执行升级且不覆盖记录；错误已由 loadRecord 记录并写入 status.json，
		// 不让 oneshot 服务返回非零退出码触发 .path 限流。
		return nil
	}
	res := h.upgrade(ctx, &rec)
	if res == nil {
		return nil
	}
	if err := h.saveRecord(rec); err != nil {
		h.logger().Error("save record", "err", err)
	}
	// 还没有 status.json（尚未收到期望状态）时只记入 record，下次执行时随状态写出
	raw, err := os.ReadFile(filepath.Join(h.statusDir(), StatusFile))
	if err != nil {
		return nil
	}
	var st protocol.HelperStatus
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil
	}
	st.Upgrade = res
	return h.writeStatus(st)
}

func (h *Helper) applyDesired(ctx context.Context) error {
	var lastHash string
	for range 3 {
		d, hash, err := ReadDesired(h.path(h.DesiredPath))
		if errors.Is(err, os.ErrNotExist) {
			// Agent 尚未写入期望状态：不做任何改动
			h.logger().Info("no desired state yet")
			return nil
		}
		if err != nil {
			h.logger().Error("reject desired state", "err", err)
			st := rejected(err, h.now())
			if rec, rerr := h.loadRecord(); rerr == nil {
				st.Upgrade = rec.Upgrade
			}
			return h.writeStatus(st)
		}
		if hash == lastHash {
			return nil
		}
		lastHash = hash
		st := h.apply(ctx, *d)
		if err := h.writeStatus(st); err != nil {
			return err
		}
	}
	return nil
}

func rejected(err error, now time.Time) protocol.HelperStatus {
	item := protocol.HelperItem{State: protocol.ItemFailed, Message: tail(err.Error(), 1000)}
	return protocol.HelperStatus{
		At:              now.UnixMilli(),
		Items:           protocol.HelperItems{Network: item, Resources: item, TimeSync: item, Firewall: item},
		FirewallBackend: protocol.FirewallNone,
		Hops:            []protocol.HopRule{},
		HopError:        item.Message,
	}
}

func (h *Helper) apply(ctx context.Context, d Desired) protocol.HelperStatus {
	rec, err := h.loadRecord()
	if err != nil {
		st := rejected(err, h.now())
		st.Generation = d.Tuning.Generation
		return st
	}
	st := protocol.HelperStatus{Generation: d.Tuning.Generation, Hops: []protocol.HopRule{}}
	st.Items.Network = h.network(ctx, &rec, d.Tuning.Network)
	st.Items.Resources = h.resources(ctx, &rec, d.Tuning.Resources)
	st.Items.TimeSync = h.timeSync(ctx, d.Tuning.TimeSync)
	st.FirewallBackend, st.Items.Firewall = h.firewall(ctx, &rec, d)
	if hops, err := h.hops(ctx, d.Hops); err != nil {
		st.HopError = tail(err.Error(), 1000)
	} else {
		st.Hops = hops
	}
	if err := h.saveRecord(rec); err != nil {
		h.logger().Error("save record", "err", err)
	}
	st.Upgrade = rec.Upgrade
	st.At = h.now().UnixMilli()
	h.logger().Info("helper applied", "generation", st.Generation, "firewall", st.FirewallBackend,
		"network", st.Items.Network.State, "resources", st.Items.Resources.State,
		"timeSync", st.Items.TimeSync.State, "firewallItem", st.Items.Firewall.State, "hops", len(st.Hops))
	return st
}

func (h *Helper) writeStatus(st protocol.HelperStatus) error {
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	// status.json 位于 root 所有的目录：airnode 用户只能读取
	return identity.WriteFileAtomic(filepath.Join(h.statusDir(), StatusFile), raw, 0o644)
}

// RevertAll 还原 helper 做过的所有改动（卸载时调用）：网络、资源上限与 swap、防火墙规则、端口跳跃转发。
func (h *Helper) RevertAll(ctx context.Context) error {
	rec, err := h.loadRecord()
	if err != nil {
		return err
	}
	var errs []string
	if it := h.network(ctx, &rec, false); it.State == protocol.ItemFailed {
		errs = append(errs, "network: "+it.Message)
	}
	if it := h.resources(ctx, &rec, false); it.State == protocol.ItemFailed {
		errs = append(errs, "resources: "+it.Message)
	}
	if _, it := h.firewall(ctx, &rec, Desired{}); it.State == protocol.ItemFailed {
		errs = append(errs, "firewall: "+it.Message)
	}
	if _, err := h.hops(ctx, nil); err != nil {
		errs = append(errs, "hops: "+err.Error())
	}
	if len(errs) > 0 {
		_ = h.saveRecord(rec)
		return errors.New(strings.Join(errs, "; "))
	}
	return os.RemoveAll(h.statusDir())
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	start := len(s) - n
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return "…" + s[start:]
}

func on(msg string) protocol.HelperItem {
	return protocol.HelperItem{State: protocol.ItemOn, Message: msg}
}
func off() protocol.HelperItem { return protocol.HelperItem{State: protocol.ItemOff} }
func unsupported(msg string) protocol.HelperItem {
	return protocol.HelperItem{State: protocol.ItemUnsupported, Message: tail(msg, 1000)}
}
func failed(err error) protocol.HelperItem {
	return protocol.HelperItem{State: protocol.ItemFailed, Message: tail(err.Error(), 1000)}
}
