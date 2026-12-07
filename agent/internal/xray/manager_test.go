package xray

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// 用 shell 脚本冒充 xray：配置文件（最后一个参数）须以 .json 结尾，与真实 Xray 按扩展名识别格式一致；
// -test 总是通过；运行时若配置里有 9999 端口就立即退出（模拟端口被占用）
const fakeXray = `#!/bin/sh
for config; do :; done
case "$config" in *.json) ;; *) echo "Failed to get format of $config"; exit 1 ;; esac
if [ "$2" = "-test" ]; then exit 0; fi
if grep -q '"port": 9999' "$config"; then echo "listen tcp :9999: bind: address already in use"; exit 1; fi
exec sleep 60
`

func newTestManager(t *testing.T) *Manager {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs /bin/sh")
	}
	dir := t.TempDir()
	in := &Installer{Dir: filepath.Join(dir, "xray"), GOARCH: "amd64"}
	bin := in.Binary("v26.11.9")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte(fakeXray), 0o755); err != nil {
		t.Fatal(err)
	}
	m := &Manager{
		Installer:    in,
		ConfigPath:   filepath.Join(dir, "config.json"),
		Log:          slog.New(slog.NewTextHandler(io.Discard, nil)),
		Stdout:       io.Discard,
		StartupGrace: 300 * time.Millisecond,
	}
	t.Cleanup(m.Stop)
	return m
}

func stateWithPort(port int) protocol.DesiredState {
	return protocol.DesiredState{
		XrayVersion: "v26.11.9",
		Routing:     protocol.RoutingPolicy{BlockPrivate: true},
		Inbounds: []protocol.Inbound{{
			Tag: "in1", Protocol: "vless", Port: port, Transport: protocol.Transport{Type: "raw"},
			Security: protocol.Security{Type: "reality", Target: "a.com:443", ServerNames: []string{"a.com"}, PrivateKey: "k"},
			Flow:     "xtls-rprx-vision",
		}},
		Users: []protocol.User{},
	}
}

func TestManagerRollsBackWhenXrayExitsOnStart(t *testing.T) {
	m := newTestManager(t)
	ctx := context.Background()
	if err := m.Apply(ctx, stateWithPort(443)); err != nil {
		t.Fatal(err)
	}
	if !m.Running() {
		t.Fatal("xray should be running")
	}
	good, _ := os.ReadFile(m.ConfigPath)

	err := m.Apply(ctx, stateWithPort(9999))
	if err == nil || !strings.Contains(err.Error(), "address already in use") {
		t.Fatalf("expected startup error with xray output, got %v", err)
	}
	// 回滚到上一份配置并继续运行
	now, _ := os.ReadFile(m.ConfigPath)
	if string(now) != string(good) {
		t.Fatal("config was not restored")
	}
	time.Sleep(100 * time.Millisecond)
	if !m.Running() {
		t.Fatal("previous xray should be running again")
	}
	// 同样的期望状态再次应用不会重启
	if err := m.Apply(ctx, stateWithPort(443)); err != nil {
		t.Fatal(err)
	}
}

type fakeAPI struct {
	calls []string
	fail  bool
}

func (f *fakeAPI) AddVlessUser(_ context.Context, tag, email, id, flow string) error {
	if f.fail {
		return errors.New("api down")
	}
	f.calls = append(f.calls, "add "+tag+" "+email+" "+id+" "+flow)
	return nil
}

func (f *fakeAPI) AddHysteriaUser(_ context.Context, tag, email, auth string) error {
	if f.fail {
		return errors.New("api down")
	}
	f.calls = append(f.calls, "add-hy2 "+tag+" "+email+" "+auth)
	return nil
}

func (f *fakeAPI) RemoveUser(_ context.Context, tag, email string) error {
	if f.fail {
		return errors.New("api down")
	}
	f.calls = append(f.calls, "remove "+tag+" "+email)
	return nil
}

func (m *Manager) pid() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.proc.cmd.Process.Pid
}

func TestManagerHotUpdatesHysteriaUsers(t *testing.T) {
	m := newTestManager(t)
	m.Options = Options{SelfSignedCert: "/c.pem", SelfSignedKey: "/k.pem"}
	api := &fakeAPI{}
	m.API = api
	ctx := context.Background()
	s := stateWithPort(443)
	s.Inbounds = append(s.Inbounds, protocol.Inbound{
		Tag: "hy", Protocol: protocol.ProtocolHysteria2, Port: 443,
		Transport: protocol.Transport{Type: protocol.TransportHysteria},
		Security:  protocol.Security{Type: protocol.SecurityTLS, Certificate: &protocol.CertificateRef{Source: protocol.CertSelfSigned}},
	})
	s.Users = []protocol.User{{ID: "u1", Credential: "c1"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	pid := m.pid()
	s.Users = []protocol.User{{ID: "u1", Credential: "c1"}, {ID: "u2", Credential: "c2"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() != pid {
		t.Fatal("xray was restarted")
	}
	want := []string{"add in1 u2 c2 xtls-rprx-vision", "add-hy2 hy u2 c2"}
	if strings.Join(api.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls = %v", api.calls)
	}
}

func TestManagerHotUpdatesUsers(t *testing.T) {
	m := newTestManager(t)
	api := &fakeAPI{}
	m.API = api
	ctx := context.Background()
	s := stateWithPort(443)
	s.Users = []protocol.User{{ID: "u1", Credential: "c1"}, {ID: "u2", Credential: "c2"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	pid := m.pid()

	// u1 轮换凭据、u2 移除、u3 新增：先删后加，不重启
	s.Users = []protocol.User{{ID: "u1", Credential: "c1b"}, {ID: "u3", Credential: "c3"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() != pid {
		t.Fatal("xray was restarted")
	}
	want := []string{
		"remove in1 u1", "remove in1 u2",
		"add in1 u1 c1b xtls-rprx-vision", "add in1 u3 c3 xtls-rprx-vision",
	}
	if strings.Join(api.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls = %v", api.calls)
	}
	// 配置文件同步更新，意外重启后不会恢复旧用户
	cfg, _ := os.ReadFile(m.ConfigPath)
	if !strings.Contains(string(cfg), "c1b") || strings.Contains(string(cfg), "\"c2\"") {
		t.Fatalf("config not updated: %s", cfg)
	}

	// 入站变化仍然重启
	api.calls = nil
	s.Inbounds[0].Port = 8443
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() == pid || len(api.calls) != 0 {
		t.Fatal("inbound change should restart xray without API calls")
	}

	// API 失败时退回到重启
	pid = m.pid()
	api.fail = true
	s.Users = []protocol.User{{ID: "u4", Credential: "c4"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() == pid {
		t.Fatal("should restart when API fails")
	}
	cfg, _ = os.ReadFile(m.ConfigPath)
	if !strings.Contains(string(cfg), "c4") {
		t.Fatal("config not updated after fallback")
	}
}

func TestDiffUsers(t *testing.T) {
	rm, add := DiffUsers(
		[]protocol.User{{ID: "a", Credential: "1"}, {ID: "b", Credential: "2"}},
		[]protocol.User{{ID: "a", Credential: "1"}, {ID: "b", Credential: "3"}, {ID: "c", Credential: "4"}},
	)
	if len(rm) != 1 || rm[0].ID != "b" || len(add) != 2 || add[0].Credential != "3" || add[1].ID != "c" {
		t.Fatalf("rm=%v add=%v", rm, add)
	}
}

func TestManagerFirstStartFailure(t *testing.T) {
	m := newTestManager(t)
	if err := m.Apply(context.Background(), stateWithPort(9999)); err == nil {
		t.Fatal("expected error")
	}
	if m.Running() || m.Version() != nil {
		t.Fatal("nothing should be running")
	}
}

type fakeCerts struct {
	installed []string
	pruned    []string
}

func (f *fakeCerts) Install(chain string) (string, string, error) {
	f.installed = append(f.installed, chain)
	name := "/tls/acme-" + strings.TrimSpace(chain)
	return name + ".crt", name + ".key", nil
}

func (f *fakeCerts) Prune(keep string) { f.pruned = append(f.pruned, keep) }

// 续期后证书内容变化：文件名随之变化，配置变化使 Xray 重启加载新证书；生效后清理旧证书
func TestManagerRestartsOnRenewedCertificate(t *testing.T) {
	m := newTestManager(t)
	certs := &fakeCerts{}
	m.Certs = certs
	ctx := context.Background()
	s := stateWithPort(443)
	s.Inbounds = append(s.Inbounds, protocol.Inbound{
		Tag: "hy", Protocol: protocol.ProtocolHysteria2, Port: 443,
		Transport: protocol.Transport{Type: protocol.TransportHysteria},
		Security:  protocol.Security{Type: protocol.SecurityTLS, Certificate: &protocol.CertificateRef{Source: protocol.CertACME}},
	})
	s.AcmeCertificate = &protocol.AcmeCertificate{PEM: "one"}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(m.config), "/tls/acme-one.crt") {
		t.Fatalf("config = %s", m.config)
	}
	pid := m.pid()
	s.AcmeCertificate = &protocol.AcmeCertificate{PEM: "two"}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() == pid {
		t.Fatal("xray was not restarted for the new certificate")
	}
	if strings.Join(certs.pruned, "|") != "/tls/acme-one.crt|/tls/acme-two.crt" {
		t.Fatalf("pruned = %v", certs.pruned)
	}

	// 不支持 acme 证书的 Manager 拒绝应用
	m.Certs = nil
	if err := m.Apply(ctx, s); err == nil {
		t.Fatal("expected error without cert store")
	}
}

func TestManagerHotUpdateWriteFailureDoesNotCommitState(t *testing.T) {
	m := newTestManager(t)
	api := &fakeAPI{}
	m.API = api
	ctx := context.Background()
	s := stateWithPort(443)
	s.Users = []protocol.User{{ID: "u1", Credential: "c1"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	// 让配置目录不可写，模拟热更新后写盘失败
	cfgDir := filepath.Dir(m.ConfigPath)
	if err := os.Chmod(cfgDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(cfgDir, 0o755) })
	next := stateWithPort(443)
	next.Users = []protocol.User{{ID: "u1", Credential: "c1"}, {ID: "u2", Credential: "c2"}}
	if err := m.Apply(ctx, next); err == nil {
		t.Fatal("expected config write failure")
	}
	if len(m.users) != 1 || m.users[0].ID != "u1" {
		t.Fatalf("m.users mutated on write failure: %+v", m.users)
	}
	// 恢复目录权限后再次 Apply 应成功写盘并更新状态
	if err := os.Chmod(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := m.Apply(ctx, next); err != nil {
		t.Fatal(err)
	}
	if len(m.users) != 2 {
		t.Fatalf("m.users = %+v, want 2", m.users)
	}
}

func TestManagerRelayCredentialsAndLandingOnlyNode(t *testing.T) {
	m := newTestManager(t)
	api := &fakeAPI{}
	m.API = api
	ctx := context.Background()

	// 仅落地节点：0 个用户，仅含中继凭据，仍正常启动 Xray
	s := stateWithPort(443)
	s.Users = []protocol.User{}
	s.RelayCredentials = []protocol.RelayCredential{
		{ID: "out1", InboundTag: "in1", Credential: "relay-uuid-1"},
	}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if !m.Running() {
		t.Fatal("landing-only xray should be running")
	}
	pid := m.pid()

	// 热增删普通用户时只操作用户 email，不触碰中继凭据，也不重启 Xray
	s.Users = []protocol.User{{ID: "u1", Credential: "c1"}}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() != pid {
		t.Fatal("xray restarted on user add")
	}
	if strings.Join(api.calls, "|") != "add in1 u1 c1 xtls-rprx-vision" {
		t.Fatalf("calls = %v", api.calls)
	}
	cfg, _ := os.ReadFile(m.ConfigPath)
	if !strings.Contains(string(cfg), "relay:out1") || !strings.Contains(string(cfg), "relay-uuid-1") {
		t.Fatalf("relay credential lost from config after hot update: %s", cfg)
	}

	// 移除普通用户回到仅落地节点：不触碰中继凭据
	api.calls = nil
	s.Users = []protocol.User{}
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() != pid || strings.Join(api.calls, "|") != "remove in1 u1" {
		t.Fatalf("unexpected restart or calls: pid=%d calls=%v", m.pid(), api.calls)
	}

	// 轮换中继凭据触发配置重载（base 变化），不走热用户路径
	api.calls = nil
	s.RelayCredentials[0].Credential = "relay-uuid-2"
	if err := m.Apply(ctx, s); err != nil {
		t.Fatal(err)
	}
	if m.pid() == pid || len(api.calls) != 0 {
		t.Fatalf("expected restart on relay credential rotation: pid=%d calls=%v", m.pid(), api.calls)
	}
}
