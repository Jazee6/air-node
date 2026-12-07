package helper

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/release"
)

// upgradeRunner 把“运行新二进制”替换为读取文件内容（测试中的二进制内容就是它的 version 输出）
type upgradeRunner struct {
	fakeRunner
}

func (r *upgradeRunner) Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error) {
	if strings.Contains(filepath.Base(name), ".airnode-agent-") {
		r.calls = append(r.calls, "<new> "+strings.Join(args, " "))
		raw, err := os.ReadFile(name)
		return string(raw), err
	}
	return r.fakeRunner.Run(ctx, stdin, name, args...)
}

type releaseServer struct {
	*httptest.Server
	files map[string][]byte
}

func makeTarGz(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range entries {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// newRelease 发布 version：清单、签名与 amd64 压缩包（内含 airnode-agent，内容为 "airnode-agent <version>"）
func newRelease(t *testing.T, key ed25519.PrivateKey, version string) *releaseServer {
	t.Helper()
	return newReleaseArchive(t, key, version, makeTarGz(t, map[string][]byte{
		release.BinaryName: []byte("airnode-agent " + version + "\n"),
	}))
}

func newReleaseArchive(t *testing.T, key ed25519.PrivateKey, version string, archiveRaw []byte) *releaseServer {
	t.Helper()
	dir := t.TempDir()
	archive := filepath.Join(dir, "airnode-agent-linux-amd64.tar.gz")
	if err := os.WriteFile(archive, archiveRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := release.Build(version, []string{archive})
	if err != nil {
		t.Fatal(err)
	}
	raw := m.Encode()
	rs := &releaseServer{files: map[string][]byte{
		"/" + version + "/manifest.json":                    raw,
		"/" + version + "/manifest.json.sig":                release.Sign(key, raw),
		"/" + version + "/airnode-agent-linux-amd64.tar.gz": archiveRaw,
	}}
	rs.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := rs.files[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(rs.Close)
	return rs
}

type upgradeEnv struct {
	h   *Helper
	run *upgradeRunner
	bin string
	pub ed25519.PublicKey
	key ed25519.PrivateKey
}

func newUpgradeEnv(t *testing.T, rs func(ed25519.PrivateKey) *releaseServer) (*upgradeEnv, *releaseServer) {
	t.Helper()
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	root := t.TempDir()
	binDir := filepath.Join(root, "usr/local/bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(binDir, "airnode-agent")
	if err := os.WriteFile(bin, []byte("airnode-agent v1.0.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	srv := rs(key)
	run := &upgradeRunner{fakeRunner{responses: map[string]fakeResponse{}}}
	h := &Helper{
		Root:        root,
		DesiredPath: "/var/lib/airnode/helper/desired.json",
		UpgradePath: "/var/lib/airnode/helper/upgrade.json",
		Run:         run,
		Upgrader: &Upgrader{
			Binary: bin, CurrentVersion: "v1.0.0", ReleaseBase: srv.URL, Client: srv.Client(),
			Keys: []ed25519.PublicKey{pub}, GOARCH: "amd64",
		},
	}
	return &upgradeEnv{h: h, run: run, bin: bin, pub: pub, key: key}, srv
}

func (e *upgradeEnv) request(t *testing.T, req UpgradeRequest) {
	t.Helper()
	p := e.h.path(e.h.UpgradePath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, req.Encode(), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (e *upgradeEnv) apply(t *testing.T) *protocol.AgentUpgrade {
	t.Helper()
	// 先写入一份期望状态，status.json 才会存在
	d := validDesired()
	d.Tuning = protocol.Tuning{}
	d.Hops = []protocol.HopRule{}
	p := e.h.path(e.h.DesiredPath)
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	_ = os.WriteFile(p, d.Encode(), 0o644)
	e.run.responses["ufw status"] = fakeResponse{err: os.ErrNotExist}
	e.run.responses["firewall-cmd --state"] = fakeResponse{err: os.ErrNotExist}
	e.run.responses["nft -j list ruleset"] = fakeResponse{out: `{"nftables":[]}`}
	if err := e.h.Apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	st, err := ReadStatus(filepath.Join(e.h.statusDir(), StatusFile))
	if err != nil {
		t.Fatal(err)
	}
	return st.Upgrade
}

func (e *upgradeEnv) installed(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(e.bin)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(raw))
}

func TestUpgradeSucceeds(t *testing.T) {
	var srv *releaseServer
	e, srv := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { srv = newRelease(t, k, "v1.1.0"); return srv })
	e.h.Upgrader.HealthDelay = 1
	e.run.responses["systemctl show -p NRestarts --value airnode-agent.service"] = fakeResponse{out: "0\n"}
	e.request(t, UpgradeRequest{Version: "v1.1.0", ID: "req1"})
	up := e.apply(t)
	if up == nil || up.State != protocol.UpgradeSucceeded || up.ID != "req1" || up.Version != "v1.1.0" {
		t.Fatalf("upgrade = %+v", up)
	}
	if got := e.installed(t); got != "airnode-agent v1.1.0" {
		t.Fatal(got)
	}
	if raw, _ := os.ReadFile(e.bin + ".old"); strings.TrimSpace(string(raw)) != "airnode-agent v1.0.0" {
		t.Fatalf("old binary = %q", raw)
	}
	if !e.run.called("systemctl restart airnode-agent.service") {
		t.Fatal(e.run.calls)
	}
	// 同一请求不会重复处理（定时器每 15 分钟执行一次），结果仍保留在 status.json 中
	e.run.calls = nil
	if up := e.apply(t); up == nil || up.ID != "req1" {
		t.Fatalf("upgrade = %+v", up)
	}
	if e.run.called("systemctl restart airnode-agent.service") {
		t.Fatal("upgraded twice")
	}
	// 临时文件没有残留
	entries, _ := os.ReadDir(filepath.Dir(e.bin))
	for _, en := range entries {
		if strings.HasPrefix(en.Name(), ".airnode-agent-") {
			t.Fatal("temp file left:", en.Name())
		}
	}
}

func TestUpgradeRejects(t *testing.T) {
	cases := map[string]struct {
		version string
		tamper  func(e *upgradeEnv, rs *releaseServer)
		want    string
	}{
		"bad signature": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			_, other, _ := ed25519.GenerateKey(rand.Reader)
			rs.files["/v1.1.0/manifest.json.sig"] = release.Sign(other, rs.files["/v1.1.0/manifest.json"])
		}, "signature does not match"},
		"tampered manifest": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			rs.files["/v1.1.0/manifest.json"] = []byte(strings.Replace(string(rs.files["/v1.1.0/manifest.json"]), "\"size\"", "\"size\" ", 1))
		}, "signature does not match"},
		"wrong version in manifest": {"v1.2.0", func(e *upgradeEnv, rs *releaseServer) {
			for _, f := range []string{"manifest.json", "manifest.json.sig", "airnode-agent-linux-amd64.tar.gz"} {
				rs.files["/v1.2.0/"+f] = rs.files["/v1.1.0/"+f]
			}
		}, "manifest is for v1.1.0"},
		"checksum mismatch": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			raw := append([]byte(nil), rs.files["/v1.1.0/airnode-agent-linux-amd64.tar.gz"]...)
			raw[len(raw)-1] ^= 0xff
			rs.files["/v1.1.0/airnode-agent-linux-amd64.tar.gz"] = raw
		}, "checksum does not match"},
		"oversize archive": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			rs.files["/v1.1.0/airnode-agent-linux-amd64.tar.gz"] = append(rs.files["/v1.1.0/airnode-agent-linux-amd64.tar.gz"], "extra"...)
		}, "does not match the manifest"},
		"downgrade": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			e.h.Upgrader.CurrentVersion = "v1.1.0"
		}, "downgrades are refused"},
		"no trusted keys": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			e.h.Upgrader.Keys = nil
			e.h.Upgrader.TrustedKeys = func() ([]ed25519.PublicKey, error) { return nil, nil } // 内嵌的 trusted_keys.txt 为空
		}, "no trusted release keys"},
		"plain http": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			e.h.Upgrader.ReleaseBase = "http://example.com"
		}, "must be https"},
		"new binary does not run": {"v1.1.0", func(e *upgradeEnv, rs *releaseServer) {
			e.h.Run = &fakeRunner{responses: map[string]fakeResponse{"ufw status": {err: os.ErrNotExist}, "firewall-cmd --state": {err: os.ErrNotExist}}}
		}, "new binary reports"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			var srv *releaseServer
			e, srv := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { srv = newRelease(t, k, "v1.1.0"); return srv })
			c.tamper(e, srv)
			e.request(t, UpgradeRequest{Version: c.version, ID: "req1"})
			up := e.apply(t)
			if up == nil || up.State == protocol.UpgradeSucceeded || !strings.Contains(up.Message, c.want) {
				t.Fatalf("upgrade = %+v", up)
			}
			if name == "no trusted keys" && up.State != protocol.UpgradeUnsupported {
				t.Fatalf("state = %s", up.State)
			}
			if got := e.installed(t); got != "airnode-agent v1.0.0" {
				t.Fatal("binary replaced:", got)
			}
			if run, ok := e.h.Run.(*upgradeRunner); ok && run.called("systemctl restart airnode-agent.service") {
				t.Fatal("restarted")
			}
		})
	}
}

func TestUpgradeRequestValidation(t *testing.T) {
	for name, raw := range map[string]string{
		"unknown field":  `{"version":"v1.1.0","id":"a","url":"https://evil"}`,
		"bad version":    `{"version":"v1.1.0; rm -rf /","id":"a"}`,
		"bad id":         `{"version":"v1.1.0","id":"../a"}`,
		"trailing obj":   `{"version":"v1.1.0","id":"a"}{}`,
		"trailing brace": `{"version":"v1.1.0","id":"a"}}`,
		"trailing brack": `{"version":"v1.1.0","id":"a"}]`,
	} {
		if _, err := ParseUpgrade([]byte(raw)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// 非法请求只记录一次失败，不下载
	var srv *releaseServer
	e, srv := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { srv = newRelease(t, k, "v1.1.0"); return srv })
	p := e.h.path(e.h.UpgradePath)
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	_ = os.WriteFile(p, []byte(`{"version":"v1.1.0","id":"a","url":"https://evil"}`), 0o644)
	if up := e.apply(t); up == nil || up.State != protocol.UpgradeFailed || !strings.Contains(up.Message, "unknown field") {
		t.Fatalf("upgrade = %+v", up)
	}
	// 符号链接被拒绝
	_ = os.Remove(p)
	if err := os.Symlink("/etc/passwd", p); err != nil {
		t.Fatal(err)
	}
	if _, err := readUntrusted(p, maxUpgradeSize); err == nil {
		t.Fatal("followed a symlink")
	}
	// 父目录符号链接被拒绝
	extDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(extDir, "upgrade.json"), []byte(`{"version":"v1.1.0","id":"a"}`), 0o644)
	stateDir := t.TempDir()
	linkDir := filepath.Join(stateDir, "helper")
	if err := os.Symlink(extDir, linkDir); err != nil {
		t.Fatal(err)
	}
	if _, err := readUntrusted(filepath.Join(linkDir, "upgrade.json"), maxUpgradeSize); err == nil {
		t.Fatal("followed parent directory symlink")
	}
}

// crashLoopRunner 模拟崩溃循环：每次读取 NRestarts 都比上次多 1，is-active 恰好成功
type crashLoopRunner struct {
	upgradeRunner
	n int
}

func (r *crashLoopRunner) Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error) {
	if name == "systemctl" && len(args) > 0 && args[0] == "show" {
		r.n++
		return strings.Repeat("1", r.n), nil
	}
	return r.upgradeRunner.Run(ctx, stdin, name, args...)
}

func TestUpgradeRollsBackOnCrashLoop(t *testing.T) {
	var srv *releaseServer
	e, srv := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { srv = newRelease(t, k, "v1.1.0"); return srv })
	e.h.Upgrader.HealthDelay = 1
	e.h.Run = &crashLoopRunner{upgradeRunner: *e.run}
	e.request(t, UpgradeRequest{Version: "v1.1.0", ID: "req1"})
	up := e.apply(t)
	if up == nil || up.State != protocol.UpgradeFailed || !strings.Contains(up.Message, "rolled back") {
		t.Fatalf("upgrade = %+v", up)
	}
	if got := e.installed(t); got != "airnode-agent v1.0.0" {
		t.Fatal("not rolled back:", got)
	}
}

func TestUpgradeRollsBackWhenAgentFails(t *testing.T) {
	var srv *releaseServer
	e, srv := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { srv = newRelease(t, k, "v1.1.0"); return srv })
	e.h.Upgrader.HealthDelay = 1
	e.run.responses["systemctl is-active --quiet airnode-agent.service"] = fakeResponse{err: errors.New("inactive")}
	e.request(t, UpgradeRequest{Version: "v1.1.0", ID: "req1"})
	up := e.apply(t)
	if up == nil || up.State != protocol.UpgradeFailed || !strings.Contains(up.Message, "rolled back") {
		t.Fatalf("upgrade = %+v", up)
	}
	if got := e.installed(t); got != "airnode-agent v1.0.0" {
		t.Fatal("not rolled back:", got)
	}
}

func TestUpgradeRejectsMissingBinaryInArchive(t *testing.T) {
	e, _ := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer {
		return newReleaseArchive(t, k, "v1.1.0", makeTarGz(t, map[string][]byte{"other-file": []byte("hello")}))
	})
	e.request(t, UpgradeRequest{Version: "v1.1.0", ID: "req1"})
	up := e.apply(t)
	if up == nil || up.State != protocol.UpgradeFailed || !strings.Contains(up.Message, "does not contain airnode-agent") {
		t.Fatalf("upgrade = %+v", up)
	}
	if got := e.installed(t); got != "airnode-agent v1.0.0" {
		t.Fatal("binary replaced:", got)
	}
}

func TestUpgraderRejectsNonHTTPSRedirect(t *testing.T) {
	u := &Upgrader{}
	c := u.client()
	req := &http.Request{URL: &url.URL{Scheme: "http", Host: "evil.example.com", Path: "/manifest.json"}}
	if err := c.CheckRedirect(req, []*http.Request{{}}); err == nil || !strings.Contains(err.Error(), "non-https") {
		t.Fatalf("expected non-https redirect error, got %v", err)
	}
	httpsReq := &http.Request{URL: &url.URL{Scheme: "https", Host: "objects.githubusercontent.com", Path: "/manifest.json"}}
	if err := c.CheckRedirect(httpsReq, []*http.Request{{}}); err != nil {
		t.Fatalf("unexpected error for https redirect: %v", err)
	}
}

func TestUpgradeRollsBackOnContextCancelDuringHealthDelay(t *testing.T) {
	e, _ := newUpgradeEnv(t, func(k ed25519.PrivateKey) *releaseServer { return newRelease(t, k, "v1.1.0") })
	e.h.Upgrader.HealthDelay = 5 * time.Second
	ctx, cancel := context.WithCancel(context.Background())
	// 拦截第一次 systemctl restart 后立即取消 ctx，模拟健康检查等待期间收到 SIGTERM
	base := e.run
	e.h.Run = &cancelOnRestartRunner{upgradeRunner: base, cancel: cancel}
	res := e.h.Upgrader.Install(ctx, e.h.Run, "v1.1.0")
	if res.State != protocol.UpgradeFailed || !strings.Contains(res.Message, "rolled back") {
		t.Fatalf("upgrade = %+v", res)
	}
	if got := e.installed(t); got != "airnode-agent v1.0.0" {
		t.Fatalf("binary not rolled back on cancel: %q", got)
	}
}

type cancelOnRestartRunner struct {
	*upgradeRunner
	cancel   context.CancelFunc
	canceled bool
}

func (r *cancelOnRestartRunner) Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error) {
	out, err := r.upgradeRunner.Run(ctx, stdin, name, args...)
	if !r.canceled && name == "systemctl" && len(args) > 0 && args[0] == "restart" {
		r.canceled = true
		r.cancel()
	}
	return out, err
}
