package xray

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// 损坏的版本：-test 总是失败
const brokenXray = `#!/bin/sh
echo "Failed to start: broken build"
exit 1
`

func installFake(t *testing.T, in *Installer, version, script string) {
	t.Helper()
	bin := in.Binary(version)
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestManagerKeepsCurrentVersionWhenSwitchFails(t *testing.T) {
	m := newTestManager(t)
	api := &fakeAPI{}
	m.API = api
	ctx := context.Background()
	if err := m.Apply(ctx, stateWithPort(443)); err != nil {
		t.Fatal(err)
	}
	installFake(t, m.Installer, "v26.12.1", brokenXray)
	pid := m.pid()

	target := stateWithPort(443)
	target.XrayVersion = "v26.12.1"
	target.Users = []protocol.User{{ID: "u1", Credential: "c1"}}
	err := m.Apply(ctx, target)
	var verr *VersionError
	if !errors.As(err, &verr) || verr.Version != "v26.12.1" || verr.Current != "v26.11.9" {
		t.Fatalf("expected version error, got %v", err)
	}
	if v := m.Version(); v == nil || *v != "v26.11.9" || !m.Running() || m.pid() != pid {
		t.Fatalf("version %v running %v pid %d→%d", v, m.Running(), pid, m.pid())
	}
	// 其余部分（用户）已在当前版本上热更新
	if len(api.calls) != 1 || !strings.HasPrefix(api.calls[0], "add in1 ") {
		t.Fatalf("%v", api.calls)
	}

	// 同一个目标版本不再重试：之后的应用不重启 Xray
	target.Users = nil
	if err := m.Apply(ctx, target); !errors.As(err, &verr) {
		t.Fatalf("expected version error, got %v", err)
	}
	if m.pid() != pid {
		t.Fatal("xray restarted while retrying a failed version")
	}

	// Agent 重启：新的 Manager 先尝试目标版本，失败后回到上次成功运行的版本，而不是让节点没有 Xray
	fresh := &Manager{
		Installer: m.Installer, ConfigPath: m.ConfigPath, Log: m.Log, Stdout: m.Stdout,
		StartupGrace: m.StartupGrace, API: &fakeAPI{},
	}
	t.Cleanup(fresh.Stop)
	m.Stop()
	err = fresh.Apply(ctx, target)
	if !errors.As(err, &verr) || verr.Current != "v26.11.9" || verr.Transient {
		t.Fatalf("expected version error after restart, got %v", err)
	}
	if v := fresh.Version(); v == nil || *v != "v26.11.9" || !fresh.Running() {
		t.Fatalf("after restart: version %v running %v", v, fresh.Running())
	}
	fresh.Stop()

	// 下载失败是暂时的：报告 Transient，之后的 Apply 会再次尝试
	m.Installer.ReleaseBase = "http://127.0.0.1:1"
	if err := m.Apply(ctx, stateWithPort(443)); err != nil {
		t.Fatal(err)
	}
	missing := stateWithPort(443)
	missing.XrayVersion = "v26.12.9"
	for range 2 {
		if err := m.Apply(ctx, missing); !errors.As(err, &verr) || !verr.Transient {
			t.Fatalf("expected transient version error, got %v", err)
		}
	}

	// 目标换成可用的版本后切换成功，并清理更早的版本
	installFake(t, m.Installer, "v26.12.2", fakeXray)
	installFake(t, m.Installer, "v26.4.15", fakeXray)
	target.XrayVersion = "v26.12.2"
	if err := m.Apply(ctx, target); err != nil {
		t.Fatal(err)
	}
	if v := m.Version(); v == nil || *v != "v26.12.2" {
		t.Fatalf("version %v", v)
	}
	for v, want := range map[string]bool{"v26.12.2": true, "v26.11.9": true, "v26.12.1": false, "v26.4.15": false} {
		if _, err := os.Stat(m.Installer.Binary(v)); (err == nil) != want {
			t.Fatalf("%s kept=%v, want %v", v, err == nil, want)
		}
	}
}
