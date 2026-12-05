package agent

import (
	"context"
	"crypto/ed25519"
	"errors"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/helper"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

func TestAgentWritesHelperDesiredAndReportsStatus(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 16), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()
	defer close(cp.send)

	dir := t.TempDir()
	statusPath := filepath.Join(dir, "helper-status.json")
	_ = os.WriteFile(statusPath, []byte(`{"at":1,"generation":2,"items":{"network":{"state":"on"},"resources":{"state":"off"},"timeSync":{"state":"on"},"firewall":{"state":"on"}},"firewallBackend":"ufw","hops":[]}`), 0o644)
	xr := &fakeXray{err: &xray.VersionError{Version: "v26.12.1", Current: "v26.11.9", Err: errors.New("broken")}}
	a := &Agent{
		ID:            &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir:      dir,
		Xray:          xr,
		Log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		HelperDesired: filepath.Join(dir, "helper", "desired.json"),
		HelperStatus:  statusPath,
		HelperUpgrade: filepath.Join(dir, "helper", "upgrade.json"),
		RetryInterval: 100 * time.Millisecond,

		VersionRetryInterval: 300 * time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()
	next(t, cp.recv, "hello")

	st := state(443)
	st.XrayVersion = "v26.12.1"
	st.Inbounds = append(st.Inbounds, protocol.Inbound{Tag: "hy", Protocol: "hysteria2", Port: 443,
		Transport: protocol.Transport{Type: "hysteria", HopPorts: &protocol.PortRange{Start: 20000, End: 30000}}})
	st.Tuning = &protocol.Tuning{Network: true, Firewall: true, Generation: 2}
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: st}

	// Xray 版本切换失败：其余部分已生效，revision 前进，只报告 xray_version
	ack := next(t, cp.recv, "ack")
	errs := ack["errors"].([]any)
	if ack["ok"] != false || ack["revision"].(float64) != 1 || len(errs) != 1 ||
		errs[0].(map[string]any)["item"] != "xray_version" {
		t.Fatalf("ack = %v", ack)
	}
	// 不重试：不会再收到 ack
	select {
	case m := <-cp.recv:
		if m["type"] == "ack" {
			t.Fatalf("retried: %v", m)
		}
	case <-time.After(400 * time.Millisecond):
	}

	// 下载失败是暂时的：按 VersionRetryInterval 重试
	xr.mu.Lock()
	xr.err = &xray.VersionError{Version: "v26.12.2", Current: "v26.11.9", Transient: true, Err: errors.New("dial tcp: timeout")}
	xr.mu.Unlock()
	st.XrayVersion = "v26.12.2"
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d2", Revision: 2, State: st}
	if ack := next(t, cp.recv, "ack"); ack["revision"].(float64) != 2 || ack["ok"] != false {
		t.Fatalf("ack = %v", ack)
	}
	xr.mu.Lock()
	xr.err = nil
	xr.mu.Unlock()
	if ack := next(t, cp.recv, "ack"); ack["revision"].(float64) != 2 || ack["ok"] != true {
		t.Fatalf("retry ack = %v", ack)
	}

	d, _, err := helper.ReadDesired(a.HelperDesired)
	if err != nil {
		t.Fatal(err)
	}
	if !d.Tuning.Network || !d.Tuning.Firewall || d.Tuning.Generation != 2 || len(d.TCPPorts) != 1 ||
		len(d.UDPPorts) != 1 || len(d.Hops) != 1 || d.Hops[0].Port != 443 {
		t.Fatalf("%+v", d)
	}

	status := next(t, cp.recv, "status")
	hs, ok := status["helper"].(map[string]any)
	if !ok || hs["firewallBackend"] != "ufw" || hs["generation"].(float64) != 2 {
		t.Fatalf("status = %v", status)
	}

	// upgrade_agent：写入 helper 的升级请求；非法版本被忽略
	cp.send <- protocol.UpgradeAgent{Type: "upgrade_agent", ID: "u0", Version: "v1.2.0; reboot"}
	cp.send <- protocol.UpgradeAgent{Type: "upgrade_agent", ID: "u1", Version: "v1.2.0"}
	deadline := time.Now().Add(2 * time.Second)
	for {
		raw, err := os.ReadFile(a.HelperUpgrade)
		if err == nil {
			req, err := helper.ParseUpgrade(raw)
			if err != nil || req.ID != "u1" || req.Version != "v1.2.0" {
				t.Fatalf("upgrade request = %s, %v", raw, err)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("upgrade request not written")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
