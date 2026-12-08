package agent

import (
	"context"
	"crypto/ed25519"
	"io"
	"log/slog"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

func intPtr(n int) *int       { return &n }
func int64Ptr(n int64) *int64 { return &n }

type mutableOnline struct {
	mu  sync.Mutex
	ips map[string]int
	err error
}

func (f *mutableOnline) OnlineIPs(context.Context) (map[string]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	out := make(map[string]int, len(f.ips))
	for k, v := range f.ips {
		out[k] = v
	}
	return out, nil
}

func (f *mutableOnline) set(ips map[string]int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ips = ips
	f.err = nil
}

func TestIPLimiterGraceResetOnBriefSwitch(t *testing.T) {
	lim := newIPLimiter()
	policy := &protocol.IPLimitPolicy{GraceSeconds: 60, CooldownSeconds: 60}
	users := []protocol.User{{ID: "u1", Credential: "c1", MaxOnlineIPs: intPtr(1)}}
	t0 := time.Unix(1_700_000_000, 0)

	// 短时切网（持续 50 秒 < 60 秒宽限期）：不触发冷却
	if changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 2}, t0); changed || len(evs) != 0 {
		t.Fatalf("t0: changed=%v evs=%v", changed, evs)
	}
	if changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 2}, t0.Add(50*time.Second)); changed || len(evs) != 0 {
		t.Fatalf("t0+50s: changed=%v evs=%v", changed, evs)
	}
	// 恢复正常：清空宽限计时
	if changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 1}, t0.Add(55*time.Second)); changed || len(evs) != 0 {
		t.Fatalf("t0+55s: changed=%v evs=%v", changed, evs)
	}
	// 再次超限 30 秒：重新计宽限期，不触发
	if changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 2}, t0.Add(60*time.Second)); changed || len(evs) != 0 {
		t.Fatalf("t0+60s: changed=%v evs=%v", changed, evs)
	}
	if changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 2}, t0.Add(90*time.Second)); changed || len(evs) != 0 {
		t.Fatalf("t0+90s: changed=%v evs=%v", changed, evs)
	}
	if got := lim.ActiveCooldowns(t0.Add(90 * time.Second)); len(got) != 0 {
		t.Fatalf("expected no cooldowns, got %v", got)
	}
}

func TestIPLimiterCooldownThrottleAndReconcile(t *testing.T) {
	lim := newIPLimiter()
	policy := &protocol.IPLimitPolicy{GraceSeconds: 30, CooldownSeconds: 60}
	users := []protocol.User{{ID: "u1", Credential: "c1", MaxOnlineIPs: intPtr(1)}}
	t0 := time.Unix(1_700_000_000, 0)

	// 连续超限满 30 秒触发冷却
	lim.Evaluate(users, policy, map[string]int{"u1": 3}, t0)
	changed, evs := lim.Evaluate(users, policy, map[string]int{"u1": 3}, t0.Add(30*time.Second))
	if !changed || len(evs) != 1 {
		t.Fatalf("expected trigger: changed=%v evs=%+v", changed, evs)
	}
	if evs[0].UserID != "u1" || evs[0].ActiveIPs != 3 || evs[0].Limit != 1 || evs[0].CooldownSeconds != 60 {
		t.Fatalf("unexpected event: %+v", evs[0])
	}
	t1 := t0.Add(30 * time.Second)
	if !lim.ActiveCooldowns(t1)["u1"] {
		t.Fatal("u1 should be in cooldown")
	}
	if summary := lim.LimitedUsers(t1); len(summary) != 1 || summary[0].Until != t1.Add(60*time.Second).UnixMilli() {
		t.Fatalf("summary = %+v", summary)
	}

	// 冷却期内收到未放宽上限的 patch：不得提前恢复
	patchedSame := []protocol.User{{ID: "u1", Credential: "c1", MaxOnlineIPs: intPtr(1), FlushThreshold: int64Ptr(1024)}}
	if lim.Reconcile(patchedSame, t1.Add(10*time.Second)) {
		t.Fatal("patch with same limit must not clear cooldown")
	}
	if !lim.ActiveCooldowns(t1.Add(10 * time.Second))["u1"] {
		t.Fatal("u1 must remain cooled down after same-limit patch")
	}

	// 调高上限：立即解除冷却
	patchedHigher := []protocol.User{{ID: "u1", Credential: "c1", MaxOnlineIPs: intPtr(2)}}
	if !lim.Reconcile(patchedHigher, t1.Add(20*time.Second)) {
		t.Fatal("raising limit must clear cooldown")
	}
	if lim.ActiveCooldowns(t1.Add(20 * time.Second))["u1"] {
		t.Fatal("u1 should be restored immediately after raising limit")
	}

	// 10 分钟内再次触发冷却：节流不上报事件
	t2 := t1.Add(30 * time.Second)
	lim.Evaluate(patchedHigher, policy, map[string]int{"u1": 4}, t2)
	changed, evs = lim.Evaluate(patchedHigher, policy, map[string]int{"u1": 4}, t2.Add(30*time.Second))
	if !changed || len(evs) != 0 {
		t.Fatalf("expected throttled trigger: changed=%v evs=%+v", changed, evs)
	}

	// 取消上限（nil）：立即解除冷却
	patchedUnlimited := []protocol.User{{ID: "u1", Credential: "c1", MaxOnlineIPs: nil}}
	if !lim.Reconcile(patchedUnlimited, t2.Add(40*time.Second)) {
		t.Fatal("clearing limit must lift cooldown")
	}

	// 超过 10 分钟节流窗口后再次触发：正常上报事件
	t3 := t1.Add(11 * time.Minute)
	lim.Evaluate(users, policy, map[string]int{"u1": 2}, t3)
	changed, evs = lim.Evaluate(users, policy, map[string]int{"u1": 2}, t3.Add(30*time.Second))
	if !changed || len(evs) != 1 {
		t.Fatalf("expected event after throttle window: changed=%v evs=%+v", changed, evs)
	}
}

func TestIPLimiterInteractsWithLocalExpiry(t *testing.T) {
	lim := newIPLimiter()
	policy := &protocol.IPLimitPolicy{GraceSeconds: 30, CooldownSeconds: 60}
	t0 := time.Unix(1_700_000_000, 0)
	// 用户将在冷却期间（t0+50s）到期
	exp := t0.Add(50 * time.Second).UnixMilli()
	st := state(443)
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", ExpiresAt: &exp, MaxOnlineIPs: intPtr(1)}}

	lim.Evaluate(st.Users, policy, map[string]int{"u1": 2}, t0)
	lim.Evaluate(st.Users, policy, map[string]int{"u1": 2}, t0.Add(30*time.Second))

	// 冷却期内（t0+40s）：被冷却排除
	eff := EffectiveWithCooldowns(st, t0.Add(40*time.Second), lim.ActiveCooldowns(t0.Add(40*time.Second)))
	if len(eff.Users) != 0 {
		t.Fatalf("expected user paused during cooldown, got %+v", eff.Users)
	}

	// 冷却结束后（t0+100s）：已到期，仍不得恢复
	if !lim.Expire(t0.Add(100 * time.Second)) {
		t.Fatal("cooldown should expire at t0+100s")
	}
	eff = EffectiveWithCooldowns(st, t0.Add(100*time.Second), lim.ActiveCooldowns(t0.Add(100*time.Second)))
	if len(eff.Users) != 0 {
		t.Fatalf("expired user must not be restored after cooldown: %+v", eff.Users)
	}
}

func TestAgentIPLimitEnforcementAndOfflineRecovery(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 32), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()

	var nowMu sync.Mutex
	curTime := time.Unix(1_700_000_000, 0)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		curTime = curTime.Add(d)
		nowMu.Unlock()
	}

	xr := &fakeXray{}
	online := &mutableOnline{}
	a := &Agent{
		ID:              &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir:        t.TempDir(),
		Xray:            xr,
		Online:          online,
		Log:             slog.New(slog.NewTextHandler(io.Discard, nil)),
		IPLimitInterval: 20 * time.Millisecond,
		Now:             nowFn,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	_ = next(t, cp.recv, "hello")
	ds := state(443)
	ds.IPLimit = &protocol.IPLimitPolicy{GraceSeconds: 30, CooldownSeconds: 60}
	ds.Users = []protocol.User{
		{ID: "u1", Credential: "c1", PeriodStart: 1000, MaxOnlineIPs: intPtr(1)},
		{ID: "u2", Credential: "c2", PeriodStart: 1000},
	}
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: ds}
	if ack := next(t, cp.recv, "ack"); ack["ok"] != true {
		t.Fatalf("ack = %v", ack)
	}

	// 开始超限：首次检测记录 violationSince
	online.set(map[string]int{xray.UserEmail("u1"): 2, xray.UserEmail("u2"): 5})
	time.Sleep(50 * time.Millisecond)

	// 推进 35 秒超过宽限期：触发冷却，发送 ip_limit_event，并从 Xray 移除 u1（保留 u2）
	advance(35 * time.Second)
	ev := next(t, cp.recv, "ip_limit_event")
	if ev["userId"] != "u1" || ev["activeIps"].(float64) != 2 || ev["limit"].(float64) != 1 {
		t.Fatalf("ip_limit_event = %v", ev)
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		xr.mu.Lock()
		last := xr.applied[len(xr.applied)-1]
		xr.mu.Unlock()
		if len(last.Users) == 1 && last.Users[0].ID == "u2" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("u1 not removed from xray, last users = %+v", last.Users)
		}
		time.Sleep(15 * time.Millisecond)
	}

	// 冷却期间下发不含放宽上限的 patch：u1 仍保持暂停
	cp.send <- protocol.Patch{
		Type: "patch", ID: "p1", BaseRevision: 1, Revision: 2,
		Ops: []protocol.PatchOp{{Op: "upsert_user", User: &protocol.User{
			ID: "u1", Credential: "c1", PeriodStart: 1000, MaxOnlineIPs: intPtr(1), FlushThreshold: int64Ptr(999),
		}}},
	}
	if ack := next(t, cp.recv, "ack"); ack["revision"].(float64) != 2 {
		t.Fatalf("ack = %v", ack)
	}
	xr.mu.Lock()
	last := xr.applied[len(xr.applied)-1]
	xr.mu.Unlock()
	if len(last.Users) != 1 || last.Users[0].ID != "u2" {
		t.Fatalf("patch prematurely restored u1: %+v", last.Users)
	}

	// 断开与控制面的连接，再推进 65 秒让冷却自然到期：Agent 断连时照常恢复 u1
	close(cp.send)
	srv.Close()
	online.set(map[string]int{})
	advance(65 * time.Second)

	deadline = time.Now().Add(2 * time.Second)
	for {
		xr.mu.Lock()
		last = xr.applied[len(xr.applied)-1]
		xr.mu.Unlock()
		if len(last.Users) == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("u1 not restored after offline cooldown expiry, last users = %+v", last.Users)
		}
		time.Sleep(15 * time.Millisecond)
	}
}
