package agent

import (
	"context"
	"crypto/ed25519"
	"io"
	"log/slog"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

type fakeMeter struct {
	mu sync.Mutex
	tx uint64
}

func (m *fakeMeter) Read() (nodetraffic.Sample, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return nodetraffic.Sample{Interface: "eth0", BootID: "b1", Tx: m.tx}, nil
}

func (m *fakeMeter) set(tx uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.tx = tx
}

func TestAgentStopsXrayOverNodeTrafficCap(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 16), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()
	defer close(cp.send)

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	dir := t.TempDir()
	meter := &fakeMeter{}
	xr := &fakeXray{}
	a := &Agent{
		ID:       &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir: dir,
		Xray:     xr,
		Log:      log,

		NodeTraffic:         nodetraffic.Open(filepath.Join(dir, "nt.json"), meter, log),
		NodeTrafficInterval: 20 * time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()
	next(t, cp.recv, "hello")

	capBytes := int64(1000)
	st := state(443)
	st.NodeTraffic = &protocol.NodeTraffic{CapBytes: &capBytes, Direction: protocol.DirectionOut, PeriodStart: 1}
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: st}
	if ack := next(t, cp.recv, "ack"); ack["ok"] != true {
		t.Fatalf("ack = %v", ack)
	}

	// 达到上限：停止 Xray
	meter.set(1000)
	waitFor(t, func() bool { return !xr.Running() })
	if r, _ := a.NodeTraffic.Report(); r == nil || !r.OverCap || r.Tx != 1000 {
		t.Fatalf("report = %+v", r)
	}

	// 超限期间应用新的期望状态：照常确认，但不启动 Xray
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", PeriodStart: 1}}
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d2", Revision: 2, State: st}
	if ack := next(t, cp.recv, "ack"); ack["ok"] != true || ack["revision"].(float64) != 2 {
		t.Fatalf("ack = %v", ack)
	}
	if xr.Running() {
		t.Fatal("xray started while over cap")
	}

	// 管理员提高上限：重新启动 Xray
	raised := int64(5000)
	st.NodeTraffic.CapBytes = &raised
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d3", Revision: 3, State: st}
	next(t, cp.recv, "ack")
	waitFor(t, xr.Running)
	xr.mu.Lock()
	last := xr.applied[len(xr.applied)-1]
	xr.mu.Unlock()
	if len(last.Users) != 1 {
		t.Fatalf("restarted with %+v", last)
	}
}
