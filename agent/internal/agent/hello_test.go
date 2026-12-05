package agent

import (
	"testing"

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
