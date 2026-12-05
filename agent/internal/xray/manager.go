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
	// Certs 安装控制面签发的证书；为 nil 时不支持 acme 证书
	Certs CertStore

	// API 用于热增删用户；为 nil 时连接 APIListen
	API UserAPI
	// Stats 用于读取按用户统计的流量；为 nil 时连接 APIListen
	Stats StatsAPI

	mu      sync.Mutex
	version string
	bin     string
	config  []byte
	// base 是去掉用户后的配置：与新状态的 base 相同说明只有用户变化，可以热更新
	base   []byte
	users  []protocol.User
	proc   *process
	output ringBuffer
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

// Apply 让 Xray 达到期望状态。配置与版本都未变化且进程在运行时不做任何事；
// 只有用户变化时经 HandlerService.AlterInbound 热增删，不重启 Xray。
func (m *Manager) Apply(ctx context.Context, state protocol.DesiredState) (err error) {
	opts := m.Options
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
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.bin == bin && m.aliveLocked() {
		if bytes.Equal(m.config, cfg) {
			return nil
		}
		if bytes.Equal(m.base, base) {
			err := m.alterUsersLocked(ctx, state)
			if err == nil {
				// 同步写入配置文件：进程意外退出后按最新的用户重启
				if err := identity.WriteFileAtomic(m.ConfigPath, cfg, 0o600); err != nil {
					m.Log.Error("write xray config", "err", err)
				}
				m.config, m.users = cfg, state.Users
				m.Log.Info("xray users updated", "users", len(state.Users))
				return nil
			}
			m.Log.Warn("hot user update failed, restarting xray", "err", err)
		}
	}

	candidate := candidatePath(m.ConfigPath)
	if err := identity.WriteFileAtomic(candidate, cfg, 0o600); err != nil {
		return err
	}
	if err := testConfig(ctx, bin, candidate); err != nil {
		_ = os.Remove(candidate)
		return err
	}
	if err := os.Rename(candidate, m.ConfigPath); err != nil {
		return err
	}
	m.stopLocked()
	// -test 不会绑定端口：端口被占用等错误只有启动后才会暴露
	if err := m.startAndWatchLocked(bin); err != nil {
		m.rollbackLocked()
		return err
	}
	m.bin, m.config, m.base, m.users, m.version = bin, cfg, base, state.Users, state.XrayVersion
	m.Log.Info("xray applied", "version", state.XrayVersion, "inbounds", len(state.Inbounds))
	return nil
}

func (m *Manager) api() (UserAPI, error) {
	if m.API == nil {
		a, err := DialAPI(APIListen)
		if err != nil {
			return nil, err
		}
		m.API = a
	}
	return m.API, nil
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
	if m.Stats == nil {
		if a, ok := m.API.(*API); ok {
			m.Stats = a
		} else if a, err := DialAPI(APIListen); err == nil {
			m.Stats = a
		} else {
			return nil, err
		}
	}
	return m.Stats, nil
}

// alterUsersLocked 按用户 ID 对比当前与目标用户，在每个入站上先删后加（凭据变化也是先删后加）
func (m *Manager) alterUsersLocked(ctx context.Context, state protocol.DesiredState) error {
	api, err := m.api()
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

// Stop 停止 Xray。
func (m *Manager) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopLocked()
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
	out = io.MultiWriter(out, &m.output)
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
	time.Sleep(3 * time.Second)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.proc != p {
		return
	}
	if err := m.startLocked(bin); err != nil {
		m.Log.Error("restart xray", "err", err)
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
	return "…" + s[len(s)-n:]
}

// ringBuffer 保留 Xray 最近的输出，用于在 ack 中报告启动失败的原因
type ringBuffer struct {
	mu  sync.Mutex
	buf []byte
}

const ringSize = 4096

func (r *ringBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = append(r.buf, p...)
	if len(r.buf) > ringSize {
		r.buf = append([]byte(nil), r.buf[len(r.buf)-ringSize:]...)
	}
	return len(p), nil
}

func (r *ringBuffer) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return string(r.buf)
}

func (r *ringBuffer) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = nil
}

// candidatePath 返回待测试配置的路径。Xray 按扩展名判断配置格式，必须保留 .json 后缀。
func candidatePath(configPath string) string {
	return strings.TrimSuffix(configPath, ".json") + ".next.json"
}
