package agent

import (
	"io"
	"log/slog"
	"path/filepath"
	"testing"

	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

func TestHelloRequestsFullSyncForLegacyAppliedState(t *testing.T) {
	a := &Agent{Xray: &fakeXray{}}
	if a.hello().Revision != 0 {
		t.Fatal("fresh agent must report revision 0")
	}

	st := state(443)
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", PeriodStart: 1000}}
	a.applied = applied{Revision: 7, State: &st}
	if got := a.hello().Revision; got != 7 {
		t.Fatalf("revision = %d, want 7", got)
	}

	// M2 Agent 保存的状态没有 periodStart：请求全量同步
	legacy := state(443)
	legacy.Users = []protocol.User{{ID: "u1", Credential: "c1"}}
	a.applied = applied{Revision: 7, State: &legacy}
	if got := a.hello().Revision; got != 0 {
		t.Fatalf("revision = %d, want 0", got)
	}
}

func TestHelloRequestsFullSyncWithoutNodeTraffic(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	a := &Agent{Xray: &fakeXray{}, NodeTraffic: nodetraffic.Open(filepath.Join(t.TempDir(), "nt.json"), &fakeMeter{}, log)}
	// 自升级前的 Agent 保存的状态没有 nodeTraffic：请求全量同步，否则上限不会生效
	st := state(443)
	a.applied = applied{Revision: 7, State: &st}
	if got := a.hello().Revision; got != 0 {
		t.Fatalf("revision = %d, want 0", got)
	}
	st.NodeTraffic = &protocol.NodeTraffic{Direction: protocol.DirectionOut, PeriodStart: 1}
	if got := a.hello().Revision; got != 7 {
		t.Fatalf("revision = %d, want 7", got)
	}
}

func TestHelloReportsCapabilities(t *testing.T) {
	a := &Agent{Xray: &fakeXray{}}
	caps := a.hello().Capabilities
	if len(caps) != 3 || caps[0] != protocol.CapabilityOutboundsV2 || caps[1] != protocol.CapabilityIPLimitV2 || caps[2] != protocol.CapabilityDiagnosticsV2 {
		t.Fatalf("capabilities = %v, want [%q %q %q]", caps, protocol.CapabilityOutboundsV2, protocol.CapabilityIPLimitV2, protocol.CapabilityDiagnosticsV2)
	}
}
