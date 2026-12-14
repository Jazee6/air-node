package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/ledger"
	"github.com/Jazee6/air-node/agent/internal/metrics"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

func ptr[T any](v T) *T { return &v }

func entry(user string, period, total, acked int64) ledger.Entry {
	return ledger.Entry{
		Key:     ledger.Key{UserID: user, PeriodStart: period},
		Counter: ledger.Counter{Down: total, AckDown: acked},
	}
}

func TestPlanFlushes(t *testing.T) {
	users := map[string]protocol.User{
		"a": {ID: "a", PeriodStart: 200, FlushThreshold: ptr[int64](100)},
		"b": {ID: "b", PeriodStart: 200},
	}
	entries := []ledger.Entry{
		entry("a", 200, 150, 40),  // 未落库 110 ≥ 阈值 → threshold
		entry("a", 100, 70, 50),   // 旧周期 → period_end
		entry("b", 200, 999, 0),   // 没有阈值：只按小时
		entry("gone", 200, 10, 0), // 已移除的用户：只按小时
		entry("a", 50, 30, 30),    // 已全部确认
	}
	plan := planFlushes(entries, users, map[ledger.Key]int64{}, false)
	if len(plan) != 2 || len(plan[protocol.FlushThreshold]) != 1 || len(plan[protocol.FlushPeriodEnd]) != 1 {
		t.Fatalf("plan = %+v", plan)
	}
	if plan[protocol.FlushPeriodEnd][0].PeriodStart != 100 {
		t.Fatalf("period_end = %+v", plan[protocol.FlushPeriodEnd])
	}

	// 已发送（待回执）的增量不重复发送
	sent := map[ledger.Key]int64{{UserID: "a", PeriodStart: 200}: 150, {UserID: "a", PeriodStart: 100}: 70}
	if plan := planFlushes(entries, users, sent, false); len(plan) != 0 {
		t.Fatalf("plan after send = %+v", plan)
	}

	// 整点：所有未确认的计数器
	hourly := planFlushes(entries, users, sent, true)
	if len(hourly) != 1 || len(hourly[protocol.FlushHourly]) != 4 {
		t.Fatalf("hourly = %+v", hourly)
	}
}

type fakeTraffic struct {
	mu   sync.Mutex
	next map[string]xray.Traffic
}

func (f *fakeTraffic) UserTraffic(context.Context) (map[string]xray.Traffic, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.next
	f.next = nil
	return out, nil
}

func (f *fakeTraffic) add(user string, down int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.next == nil {
		f.next = map[string]xray.Traffic{}
	}
	t := f.next[user]
	t.Down += down
	f.next[user] = t
}

func TestUsageFlushAndReplay(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 64), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()

	dir := t.TempDir()
	book, err := ledger.Open(filepath.Join(dir, "ledger.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	traffic := &fakeTraffic{}
	a := &Agent{
		ID:            &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir:      dir,
		Xray:          &fakeXray{},
		Log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ledger:        book,
		Traffic:       traffic,
		UsageInterval: 50 * time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	next(t, cp.recv, "hello")
	st := state(443)
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", PeriodStart: 1000, FlushThreshold: ptr[int64](100)}}
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: st}
	next(t, cp.recv, "ack")

	// 未达阈值不落库；累计超过阈值后落库，携带累计值与纪元
	traffic.add("u1", 60)
	time.Sleep(200 * time.Millisecond)
	traffic.add("u1", 60)
	flush := next(t, cp.recv, "usage_flush")
	if flush["reason"] != "threshold" || flush["ledgerEpoch"] != book.Epoch() {
		t.Fatalf("flush = %v", flush)
	}
	e := flush["entries"].([]any)[0].(map[string]any)
	if e["userId"] != "u1" || e["periodStart"].(float64) != 1000 || e["rawDown"].(float64) != 120 {
		t.Fatalf("entry = %v", e)
	}

	// 回执后更新已确认基线
	cp.send <- protocol.UsageFlushAck{Type: "usage_flush_ack", ID: "k1", LedgerEpoch: book.Epoch(), Entries: []protocol.UsageEntry{
		{UserID: "u1", PeriodStart: 1000, RawDown: 120},
	}}
	waitFor(t, func() bool {
		list, _ := book.Entries()
		return len(list) == 1 && list[0].Unconfirmed() == 0
	})

	// 周期切换：旧周期没有未确认的流量，新流量进入新周期
	cp.send <- protocol.Patch{Type: "patch", ID: "p1", BaseRevision: 1, Revision: 2, Ops: []protocol.PatchOp{
		{Op: "upsert_user", User: &protocol.User{ID: "u1", Credential: "c1", PeriodStart: 2000, FlushThreshold: ptr[int64](100)}},
	}}
	next(t, cp.recv, "ack")
	traffic.add("u1", 30)
	waitFor(t, func() bool {
		list, _ := book.Entries()
		return len(list) == 2 && list[1].PeriodStart == 2000 && list[1].Down == 30
	})

	// 断连后重连：补报所有未确认的累计值
	old := cp.send
	cp.send = make(chan any, 16)
	close(old)
	hello := next(t, cp.recv, "hello")
	if hello["revision"].(float64) != 2 {
		t.Fatalf("hello = %v", hello)
	}
	replay := next(t, cp.recv, "usage_flush")
	if replay["reason"] != "reconnect" {
		t.Fatalf("replay = %v", replay)
	}
	entries := replay["entries"].([]any)
	if len(entries) != 1 || entries[0].(map[string]any)["periodStart"].(float64) != 2000 {
		t.Fatalf("replay entries = %v", entries)
	}

	// 实时增量：先采集，再回复未确认的原始增量；只含所请求的用户
	traffic.add("u1", 7)
	cp.send <- protocol.RequestLiveUsage{Type: "request_live_usage", ID: "r1", UserIDs: []string{"u1", "other"}}
	live := next(t, cp.recv, "live_usage")
	if live["requestId"] != "r1" {
		t.Fatalf("live = %v", live)
	}
	got := live["entries"].([]any)
	if len(got) != 1 {
		t.Fatalf("live entries = %v", got)
	}
	le := got[0].(map[string]any)
	if le["userId"] != "u1" || le["periodStart"].(float64) != 2000 || le["rawDown"].(float64) != 37 {
		t.Fatalf("live entry = %v", le)
	}
	close(cp.send)
}

type fakeOnline map[string]int

func (f fakeOnline) OnlineIPs(context.Context) (map[string]int, error) { return f, nil }

type errOnline struct{ err error }

func (e errOnline) OnlineIPs(context.Context) (map[string]int, error) { return nil, e.err }

func TestStatusReportsOnlineIPsByUserID(t *testing.T) {
	a := &Agent{Xray: &fakeXray{}, Metrics: &metrics.Sampler{}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	// 未配置 Online：不输出 onlineIps 字段
	if st := a.status(context.Background()); st.OnlineIPs != nil {
		t.Fatalf("online = %v", st.OnlineIPs)
	} else if raw, err := json.Marshal(st); err != nil {
		t.Fatal(err)
	} else {
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		if _, ok := m["onlineIps"]; ok {
			t.Fatalf("expected onlineIps omitted when Online is nil, got %s", raw)
		}
	}

	st := state(443)
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", PeriodStart: 1000}}
	a.applied = applied{Revision: 1, State: &st}

	// 采集成功但无有效在线 IP：序列化为 {}
	a.Online = fakeOnline{"not-a-user": 1}
	gotEmpty := a.status(context.Background())
	if gotEmpty.OnlineIPs == nil || len(*gotEmpty.OnlineIPs) != 0 {
		t.Fatalf("expected non-nil empty onlineIps, got %v", gotEmpty.OnlineIPs)
	}
	rawEmpty, err := json.Marshal(gotEmpty)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawEmpty, &decoded); err != nil {
		t.Fatal(err)
	}
	ipsField, ok := decoded["onlineIps"].(map[string]any)
	if !ok || len(ipsField) != 0 {
		t.Fatalf("expected onlineIps: {}, got %s", rawEmpty)
	}

	// 采集失败：省略 onlineIps
	a.Online = errOnline{err: errors.New("boom")}
	if gotErr := a.status(context.Background()); gotErr.OnlineIPs != nil {
		t.Fatalf("expected nil onlineIps on query error, got %v", gotErr.OnlineIPs)
	}

	// 有在线 IP：只保留期望状态内的用户
	a.Online = fakeOnline{xray.UserEmail("u1"): 2, "not-a-user": 1}
	got := a.status(context.Background())
	if got.OnlineIPs == nil || (*got.OnlineIPs)["u1"] != 2 || len(*got.OnlineIPs) != 1 {
		t.Fatalf("online = %v", got.OnlineIPs)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("condition not met")
}
