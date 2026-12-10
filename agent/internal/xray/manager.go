package xray

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// Manager 守护 Xray 子进程：入站变化时先用 -test 校验新配置，再替换并重启。
type Manager struct {
	Installer *Installer
	// ConfigPath 是当前生效的配置文件
	ConfigPath string
	Log        *slog.Logger
	// Stdout 接收 Xray 的输出，默认为 os.Stderr（由 journald 收集）
	Stdout io.Writer

	// StartupGrace 是启动后观察进程是否立即退出的时长，默认 1.5 秒
	StartupGrace time.Duration

	// Options 是渲染配置时用到的本节点资源（自签证书）；acme 证书的路径由 Certs 按期望状态填入
	Options Options
	// EnableDiagProbe 为 true 时自动分配每进程随机 127.0.0.1 回环探测入站与 128 位认证凭据（ADR-0014）
	EnableDiagProbe bool
	// Certs 安装控制面签发的证书；为 nil 时不支持 acme 证书
	Certs CertStore

	// API 用于热增删用户；为 nil 时连接 APIListen
	API UserAPI
	// Stats 用于读取按用户统计的流量；为 nil 时连接 APIListen
	Stats StatsAPI

	mu sync.Mutex
	// failedVersion 是切换失败的目标版本：目标不变时不再重试，继续用当前版本运行
	failedVersion string
	failedErr     error
	version       string
	bin           string
	config        []byte
	// base 是去掉用户后的配置：与新状态的 base 相同说明只有用户变化，可以热更新
	base     []byte
	users    []protocol.User
	proc     *process
	ownedAPI *API
	diag     *DiagProbeConfig
	output   ringBuffer
	logs     ringBuffer
}

// CertStore 安装控制面签发的证书（tlscert.ACME）。
type CertStore interface {
	// Install 保存证书链并与本节点上的私钥配对，返回证书与私钥的文件路径
	Install(chainPEM string) (certFile, keyFile string, err error)
	// Prune 删除 keepCert 以外的已安装证书
	Prune(keepCert string)
}

type process struct {
	cmd  *exec.Cmd
	done chan struct{}
	// stopping 为 true 时，进程退出不触发自动重启
	stopping bool
}

// Version 返回当前运行的 Xray 版本，未运行时为 nil。
func (m *Manager) Version() *string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.version == "" {
		return nil
	}
	v := m.version
	return &v
}

// Running 报告 Xray 进程是否在运行。
func (m *Manager) Running() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.proc == nil {
		return false
	}
	select {
	case <-m.proc.done:
		return false
	default:
		return true
	}
}

// VersionError 表示期望状态中除 Xray 版本外的部分已在当前版本上生效，只有切换到目标版本失败。
// Transient 为 true 时失败发生在下载或校验阶段（例如网络问题），稍后可以重试；否则目标版本本身无法运行。
type VersionError struct {
	Version   string
	Current   string
	Transient bool
	Err       error
}

func (e *VersionError) Error() string {
	return fmt.Sprintf("switch xray to %s failed, still running %s: %v", e.Version, e.Current, e.Err)
}

func (e *VersionError) Unwrap() error { return e.Err }

// fetchError 是下载或校验 Xray 失败：现有进程不受影响，可以稍后重试
type fetchError struct{ err error }

func (e *fetchError) Error() string { return e.err.Error() }
func (e *fetchError) Unwrap() error { return e.err }

// Apply 让 Xray 达到期望状态。切换到目标版本失败时，回到当前版本（Agent 刚启动时为上次成功运行的版本）
// 应用其余部分并返回 *VersionError：
//   - 下载或校验失败（Transient）：不影响现有连接，之后的 Apply 会再次尝试；
//   - -test 或启动失败：同一个目标版本在本次运行期间不再重试，以免每次重试都中断现有连接。
func (m *Manager) Apply(ctx context.Context, state protocol.DesiredState) error {
	m.mu.Lock()
	current, failed, failedErr := m.version, m.failedVersion, m.failedErr
	m.mu.Unlock()
	if current == "" {
		// 刚启动：目标版本无法运行时，回到上次成功运行的版本，而不是让节点没有 Xray
		current = m.Installer.LastGood()
	}
	if current == "" || state.XrayVersion == current {
		return m.apply(ctx, state)
	}
	fallback := state
	fallback.XrayVersion = current
	if state.XrayVersion == failed {
		if err := m.apply(ctx, fallback); err != nil {
			return err
		}
		return &VersionError{Version: state.XrayVersion, Current: current, Err: failedErr}
	}
	err := m.apply(ctx, state)
	if err == nil {
		m.mu.Lock()
		m.failedVersion, m.failedErr = "", nil
		m.mu.Unlock()
		// 保留上一个版本以便回滚，清理更早的版本
		m.Installer.Prune(state.XrayVersion, current)
		return nil
	}
	if ferr := m.apply(ctx, fallback); ferr != nil {
		// 当前版本也无法应用：问题在配置本身，而不是版本
		return err
	}
	var fetch *fetchError
	transient := errors.As(err, &fetch)
	m.Log.Error("xray version switch failed, keep running current version",
		"target", state.XrayVersion, "current", current, "transient", transient, "err", err)
	if !transient {
		m.mu.Lock()
		m.failedVersion, m.failedErr = state.XrayVersion, err
		m.mu.Unlock()
	}
	return &VersionError{Version: state.XrayVersion, Current: current, Transient: transient, Err: err}
}

// DiagProbe 返回当前生效的内部诊断回环探测入站配置；未启用或尚未初始化时为 nil。
func (m *Manager) DiagProbe() *DiagProbeConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.diag != nil {
		cp := *m.diag
		return &cp
	}
	if m.Options.Diag != nil {
		cp := *m.Options.Diag
		return &cp
	}
	return nil
}

func (m *Manager) resolveDiagProbe(inbounds []protocol.Inbound) (*DiagProbeConfig, bool, error) {
	avoid := make(map[int]bool, len(inbounds))
	for _, in := range inbounds {
		avoid[in.Port] = true
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.Options.Diag != nil {
		return m.Options.Diag, false, nil
	}
	if !m.EnableDiagProbe {
		return nil, false, nil
	}
	if m.diag != nil && !avoid[m.diag.Port] {
		return m.diag, false, nil
	}
	cfg, err := NewDiagProbe(avoid)
	if err != nil {
		return nil, false, err
	}
	// 新分配的探针配置暂不写入 m.diag，待 Xray 启动成功后再提交，防止回滚后与实际监听失步
	return cfg, true, nil
}

func (m *Manager) apply(ctx context.Context, state protocol.DesiredState) (err error) {
	opts := m.Options
	var pendingDiag *DiagProbeConfig
	if diagCfg, isNew, err := m.resolveDiagProbe(state.Inbounds); err != nil {
		return err
	} else if diagCfg != nil {
		opts.Diag = diagCfg
		if isNew {
			pendingDiag = diagCfg
		}
	}
	if state.AcmeCertificate != nil {
		if m.Certs == nil {
			return errors.New("acme certificates are not supported")
		}
		cert, key, err := m.Certs.Install(state.AcmeCertificate.PEM)
		if err != nil {
			return fmt.Errorf("install certificate: %w", err)
		}
		opts.AcmeCert, opts.AcmeKey = cert, key
		// 新证书生效（或无需变化）后再清理旧证书：失败回滚时旧配置仍要用到它们
		defer func() {
			if err == nil {
				m.Certs.Prune(cert)
			}
		}()
	}
	cfg, err := Render(state, opts)
	if err != nil {
		return err
	}
	baseState := state
	baseState.Users = nil
	base, err := Render(baseState, opts)
	if err != nil {
		return err
	}
	bin, err := m.Installer.Ensure(ctx, state.XrayVersion)
	if err != nil {
		return &fetchError{err}
	}

	m.mu.Lock()
	if m.bin == bin && m.aliveLocked() {
		if bytes.Equal(m.config, cfg) {
			m.mu.Unlock()
			return nil
		}
		if bytes.Equal(m.base, base) {
			err := m.alterUsersLocked(ctx, state)
			if err == nil {
				// 同步写入配置文件：进程意外退出后按最新的用户重启；写盘失败时不更新 m.config/m.users，
				// 确保下次 Apply 重新同步磁盘与内存状态
				if err := identity.WriteFileAtomic(m.ConfigPath, cfg, 0o600); err != nil {
					m.Log.Error("write xray config", "err", err)
					m.mu.Unlock()
					return fmt.Errorf("write xray config: %w", err)
				}
				m.config, m.users = cfg, state.Users
				m.mu.Unlock()
				m.Log.Info("xray users updated", "users", len(state.Users))
				return nil
			}
			m.Log.Warn("hot user update failed, restarting xray", "err", err)
		}
	}
	m.mu.Unlock()

	// 在锁外校验候选配置（xray -test 最多耗时 30s），避免阻塞 Running()/Version()/statsAPI() 与同步诊断
	candidate := candidatePath(m.ConfigPath)
	if err := identity.WriteFileAtomic(candidate, cfg, 0o600); err != nil {
		return err
	}
	if err := testConfig(ctx, bin, candidate); err != nil {
		_ = os.Remove(candidate)
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if err := os.Rename(candidate, m.ConfigPath); err != nil {
		_ = os.Remove(candidate)
		return err
	}
	m.stopLocked()
	// -test 不会绑定端口：端口被占用等错误只有启动后才会暴露
	if err := m.startAndWatchLocked(bin); err != nil {
		m.rollbackLocked()
		return err
	}
	if pendingDiag != nil {
		m.diag = pendingDiag
	}
	m.bin, m.config, m.base, m.users, m.version = bin, cfg, base, state.Users, state.XrayVersion
	if err := m.Installer.MarkGood(state.XrayVersion); err != nil {
		m.Log.Warn("record xray version", "err", err)
	}
	m.Log.Info("xray applied", "version", state.XrayVersion, "inbounds", len(state.Inbounds))
	return nil
}

func (m *Manager) sharedAPILocked() (*API, error) {
	if m.ownedAPI == nil {
		a, err := DialAPI(APIListen)
		if err != nil {
			return nil, err
		}
		m.ownedAPI = a
	}
	return m.ownedAPI, nil
}

func (m *Manager) apiLocked() (UserAPI, error) {
	if m.API != nil {
		return m.API, nil
	}
	return m.sharedAPILocked()
}

// UserTraffic 读取并清零自上次读取以来各用户的流量；Xray 未运行时返回空。
func (m *Manager) UserTraffic(ctx context.Context) (map[string]Traffic, error) {
	stats, err := m.statsAPI()
	if stats == nil || err != nil {
		return nil, err
	}
	return stats.QueryUserTraffic(ctx, true)
}

// OnlineIPs 返回各用户（按 email）的在线 IP 数；Xray 未运行时返回空。
func (m *Manager) OnlineIPs(ctx context.Context) (map[string]int, error) {
	stats, err := m.statsAPI()
	if stats == nil || err != nil {
		return nil, err
	}
	return stats.QueryOnlineIPs(ctx)
}

// statsAPI 返回统计接口；Xray 未运行时返回 nil。
// 只在检查进程状态时短暂持有锁，不会被进行中的 Apply（例如下载 Xray）阻塞。
func (m *Manager) statsAPI() (StatsAPI, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.aliveLocked() {
		return nil, nil
	}
	if m.Stats != nil {
		return m.Stats, nil
	}
	if a, ok := m.API.(StatsAPI); ok {
		return a, nil
	}
	return m.sharedAPILocked()
}

// alterUsersLocked 按用户 ID 对比当前与目标用户，在每个入站上先删后加（凭据变化也是先删后加）
func (m *Manager) alterUsersLocked(ctx context.Context, state protocol.DesiredState) error {
	api, err := m.apiLocked()
	if err != nil {
		return err
	}
	remove, add := DiffUsers(m.users, state.Users)
	for _, in := range state.Inbounds {
		for _, u := range remove {
			if err := api.RemoveUser(ctx, in.Tag, UserEmail(u.ID)); err != nil {
				return err
			}
		}
		for _, u := range add {
			var err error
			switch in.Protocol {
			case protocol.ProtocolHysteria2:
				err = api.AddHysteriaUser(ctx, in.Tag, UserEmail(u.ID), u.Credential)
			default:
				err = api.AddVlessUser(ctx, in.Tag, UserEmail(u.ID), u.Credential, in.Flow)
			}
			if err != nil {
				return err
			}
		}
	}
	return nil
}

// DiffUsers 返回需要删除与添加的用户；凭据变化的用户同时出现在两边。
func DiffUsers(current, next []protocol.User) (remove, add []protocol.User) {
	cur := make(map[string]protocol.User, len(current))
	for _, u := range current {
		cur[u.ID] = u
	}
	nxt := make(map[string]protocol.User, len(next))
	for _, u := range next {
		nxt[u.ID] = u
	}
	for _, u := range current {
		if n, ok := nxt[u.ID]; !ok || n.Credential != u.Credential {
			remove = append(remove, u)
		}
	}
	for _, u := range next {
		if c, ok := cur[u.ID]; !ok || c.Credential != u.Credential {
			add = append(add, u)
		}
	}
	return remove, add
}

// Stop 停止 Xray 并关闭内部维护的 gRPC 连接。
func (m *Manager) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopLocked()
	if m.ownedAPI != nil {
		_ = m.ownedAPI.Close()
		m.ownedAPI = nil
	}
	m.version = ""
}

func (m *Manager) aliveLocked() bool {
	if m.proc == nil {
		return false
	}
	select {
	case <-m.proc.done:
		return false
	default:
		return true
	}
}

func assetEnv(bin string) []string {
	return append(os.Environ(), "XRAY_LOCATION_ASSET="+filepath.Dir(bin))
}

func testConfig(ctx context.Context, bin, config string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "run", "-test", "-c", config)
	cmd.Env = assetEnv(bin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("xray -test failed: %s", tail(string(out), 600))
	}
	return nil
}

// startAndWatchLocked 启动 Xray，并确认它在 StartupGrace 内没有退出
func (m *Manager) startAndWatchLocked(bin string) error {
	m.output.Reset()
	if err := m.startLocked(bin); err != nil {
		return err
	}
	grace := m.StartupGrace
	if grace == 0 {
		grace = 1500 * time.Millisecond
	}
	p := m.proc
	select {
	case <-p.done:
		// 让 wait() 不再自动重启这个进程
		m.proc = nil
		return fmt.Errorf("xray exited right after start: %s", tail(m.output.String(), 600))
	case <-time.After(grace):
		return nil
	}
}

// rollbackLocked 恢复上一份可用的配置与版本，让原有入站继续服务
func (m *Manager) rollbackLocked() {
	if m.config == nil || m.bin == "" {
		m.version = ""
		return
	}
	if err := identity.WriteFileAtomic(m.ConfigPath, m.config, 0o600); err != nil {
		m.Log.Error("restore previous xray config", "err", err)
		return
	}
	if err := m.startLocked(m.bin); err != nil {
		m.Log.Error("restart previous xray", "err", err)
	}
}

func (m *Manager) startLocked(bin string) error {
	cmd := exec.Command(bin, "run", "-c", m.ConfigPath)
	cmd.Env = assetEnv(bin)
	var out io.Writer = os.Stderr
	if m.Stdout != nil {
		out = m.Stdout
	}
	out = io.MultiWriter(out, &m.output, &m.logs)
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start xray: %w", err)
	}
	p := &process{cmd: cmd, done: make(chan struct{})}
	m.proc = p
	go m.wait(p, bin)
	return nil
}

// wait 在进程意外退出时按退避重启
func (m *Manager) wait(p *process, bin string) {
	err := p.cmd.Wait()
	close(p.done)
	m.mu.Lock()
	stopping := p.stopping || m.proc != p
	m.mu.Unlock()
	if stopping {
		return
	}
	m.Log.Error("xray exited unexpectedly, restarting", "err", err)
	delay := 3 * time.Second
	for {
		time.Sleep(delay)
		m.mu.Lock()
		if m.proc != p {
			m.mu.Unlock()
			return
		}
		err := m.startLocked(bin)
		m.mu.Unlock()
		if err == nil {
			return
		}
		m.Log.Error("restart xray failed, retrying", "err", err, "retry_in", delay)
		delay = min(delay*2, 30*time.Second)
	}
}

func (m *Manager) stopLocked() {
	p := m.proc
	if p == nil {
		return
	}
	p.stopping = true
	m.proc = nil
	_ = p.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		_ = p.cmd.Process.Kill()
		<-p.done
	}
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

// Logs 返回 Xray 最近 32 KiB 的内存日志尾部及是否发生过截断（跨重启保留）。
func (m *Manager) Logs() (string, bool) {
	return m.logs.Snapshot()
}

// ringBuffer 保留 Xray 最近的输出，用于启动失败报告与诊断日志尾部
type ringBuffer struct {
	mu        sync.Mutex
	buf       []byte
	truncated bool
}

const ringSize = protocol.MaxDiagnosticLogBytes

func (r *ringBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(p) >= ringSize {
		r.buf = append(r.buf[:0], p[len(p)-ringSize:]...)
		r.truncated = true
		return len(p), nil
	}
	r.buf = append(r.buf, p...)
	if len(r.buf) > ringSize {
		drop := len(r.buf) - ringSize
		copy(r.buf, r.buf[drop:])
		r.buf = r.buf[:ringSize]
		r.truncated = true
	}
	return len(p), nil
}

func (r *ringBuffer) String() string {
	s, _ := r.Snapshot()
	return s
}

func (r *ringBuffer) Snapshot() (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.buf
	truncated := r.truncated
	for len(b) > 0 && !utf8.RuneStart(b[0]) {
		b = b[1:]
		truncated = true
	}
	return string(b), truncated
}

func (r *ringBuffer) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = nil
	r.truncated = false
}

// candidatePath 返回待测试配置的路径。Xray 按扩展名判断配置格式，必须保留 .json 后缀。
func candidatePath(configPath string) string {
	return strings.TrimSuffix(configPath, ".json") + ".next.json"
}
