package xray

import (
	"context"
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
			Security: protocol.RealitySecurity{Type: "reality", Target: "a.com:443", ServerNames: []string{"a.com"}, PrivateKey: "k"},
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

func TestManagerFirstStartFailure(t *testing.T) {
	m := newTestManager(t)
	if err := m.Apply(context.Background(), stateWithPort(9999)); err == nil {
		t.Fatal("expected error")
	}
	if m.Running() || m.Version() != nil {
		t.Fatal("nothing should be running")
	}
}
