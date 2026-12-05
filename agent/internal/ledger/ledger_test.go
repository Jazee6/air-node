package ledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func openTemp(t *testing.T) (*Ledger, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ledger.db")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l, path
}

func entries(t *testing.T, l *Ledger) map[Key]Counter {
	t.Helper()
	list, err := l.Entries()
	if err != nil {
		t.Fatal(err)
	}
	out := map[Key]Counter{}
	for _, e := range list {
		c := e.Counter
		c.UpdatedAt = 0
		out[e.Key] = c
	}
	return out
}

func TestEpochPersistsAcrossReopen(t *testing.T) {
	l, path := openTemp(t)
	epoch := l.Epoch()
	if len(epoch) != 16 {
		t.Fatalf("epoch = %q", epoch)
	}
	_ = l.Close()
	l2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	if l2.Epoch() != epoch {
		t.Fatal("epoch changed after reopen")
	}
}

func TestNewLedgerAfterDeleteHasNewEpoch(t *testing.T) {
	l, path := openTemp(t)
	epoch := l.Epoch()
	_ = l.Close()
	_ = os.Remove(path)
	l2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	if l2.Epoch() == epoch {
		t.Fatal("expected a new epoch")
	}
}

func TestCorruptLedgerIsReplaced(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ledger.db")
	if err := os.WriteFile(path, []byte("not a bolt database at all, definitely corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	matches, _ := filepath.Glob(path + ".corrupt-*")
	if len(matches) != 1 {
		t.Fatalf("corrupt file not kept: %v", matches)
	}
}

func TestAddAccumulatesPerPeriod(t *testing.T) {
	l, _ := openTemp(t)
	now := time.Now()
	periods := map[string]int64{"u1": 100, "u2": 100}
	if _, err := l.Add(periods, []Delta{{"u1", 1, 10}, {"u2", 0, 5}}, now); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Add(periods, []Delta{{"u1", 2, 20}}, now); err != nil {
		t.Fatal(err)
	}
	// 周期切换：之后的流量进入新周期
	if _, err := l.Add(map[string]int64{"u1": 200}, []Delta{{"u1", 0, 7}}, now); err != nil {
		t.Fatal(err)
	}
	// u2 已被移除：残留流量仍归入最近已知的周期；从未见过的用户被丢弃
	unknown, err := l.Add(map[string]int64{"u1": 200}, []Delta{{"u2", 0, 1}, {"ghost", 1, 1}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(unknown) != 1 || unknown[0] != "ghost" {
		t.Fatalf("unknown = %v", unknown)
	}
	got := entries(t, l)
	want := map[Key]Counter{
		{"u1", 100}: {Up: 3, Down: 30},
		{"u1", 200}: {Down: 7},
		{"u2", 100}: {Down: 6},
	}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for k, c := range want {
		if got[k] != c {
			t.Fatalf("%v = %+v, want %+v", k, got[k], c)
		}
	}
}

func TestConfirmAndPrune(t *testing.T) {
	l, _ := openTemp(t)
	now := time.Now()
	_, _ = l.Add(map[string]int64{"u1": 100}, []Delta{{"u1", 5, 50}}, now)
	// 其他纪元的回执被忽略
	_ = l.Confirm("other", []Confirmed{{Key{"u1", 100}, 5, 50}})
	if c := entries(t, l)[Key{"u1", 100}]; c.Unconfirmed() != 55 {
		t.Fatalf("unexpected %+v", c)
	}
	_ = l.Confirm(l.Epoch(), []Confirmed{{Key{"u1", 100}, 5, 40}})
	if c := entries(t, l)[Key{"u1", 100}]; c.Unconfirmed() != 10 {
		t.Fatalf("unconfirmed = %d", c.Unconfirmed())
	}
	// 回执不会把基线推到累计值之上，也不会回退
	_ = l.Confirm(l.Epoch(), []Confirmed{{Key{"u1", 100}, 999, 999}})
	_ = l.Confirm(l.Epoch(), []Confirmed{{Key{"u1", 100}, 1, 1}})
	if c := entries(t, l)[Key{"u1", 100}]; c.AckUp != 5 || c.AckDown != 50 {
		t.Fatalf("ack = %+v", c)
	}
	// 当前周期即使已全部确认也保留
	_ = l.Prune()
	if len(entries(t, l)) != 1 {
		t.Fatal("current period must be kept")
	}
	// 周期切换后，旧周期已确认的计数器被清理
	_, _ = l.Add(map[string]int64{"u1": 200}, nil, now)
	_ = l.Prune()
	got := entries(t, l)
	if len(got) != 0 {
		t.Fatalf("stale counter not pruned: %v", got)
	}
}
