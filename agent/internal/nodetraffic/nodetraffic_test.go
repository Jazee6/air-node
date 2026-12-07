package nodetraffic

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

type fakeMeter struct {
	s   Sample
	err error
}

func (f *fakeMeter) Read() (Sample, error) { return f.s, f.err }

func discard() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func ptr[T any](v T) *T { return &v }

const (
	day   = int64(86_400_000)
	start = int64(1_796_054_400_000)
)

func at(ms int64) time.Time { return time.UnixMilli(ms) }

func cfg(capBytes *int64, end *int64) *protocol.NodeTraffic {
	return &protocol.NodeTraffic{CapBytes: capBytes, Direction: protocol.DirectionOut, PeriodStart: start, PeriodEnd: end}
}

func TestDefaultInterface(t *testing.T) {
	route4 := []byte("Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		"docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n" +
		"eth1\t00000000\t0100A8C0\t0003\t0\t0\t200\t00000000\t0\t0\t0\n" +
		"eth0\t00000000\t01010101\t0003\t0\t0\t100\t00000000\t0\t0\t0\n")
	if got := DefaultInterface(route4, nil); got != "eth0" {
		t.Fatalf("ipv4 default = %q", got)
	}
	route6 := []byte("00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003     ens3\n" +
		"00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo\n")
	if got := DefaultInterface(nil, route6); got != "ens3" {
		t.Fatalf("ipv6 default = %q", got)
	}
	if got := DefaultInterface(nil, nil); got != "" {
		t.Fatalf("no route = %q", got)
	}
}

func TestProcMeter(t *testing.T) {
	root := t.TempDir()
	write := func(name, content string) {
		p := filepath.Join(root, name)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n eth0\t00000000\t01010101\t0003\t0\t0\t0\t00000000\n")
	write("net/dev", "Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes\n"+
		"    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n"+
		"  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0\n")
	write("sys/kernel/random/boot_id", "abc\n")
	s, err := (&ProcMeter{Root: root}).Read()
	if err != nil {
		t.Fatal(err)
	}
	if s != (Sample{Interface: "eth0", BootID: "abc", Rx: 1000, Tx: 2000}) {
		t.Fatalf("sample = %+v", s)
	}
}

func TestObserveBaselineAndReboot(t *testing.T) {
	m := &fakeMeter{s: Sample{Interface: "eth0", BootID: "b1", Rx: 1000, Tx: 5000}}
	tr := Open(filepath.Join(t.TempDir(), "nt.json"), m, discard())
	tr.Configure(cfg(nil, nil), at(start+1))
	// 首次统计只记录基线
	_ = tr.Observe(at(start + 2))
	if r, _ := tr.Report(); r.Rx != 0 || r.Tx != 0 {
		t.Fatalf("first sample counted: %+v", r)
	}
	m.s.Rx, m.s.Tx = 1500, 6000
	_ = tr.Observe(at(start + 3))
	// 重新开机：计数从 0 开始
	m.s = Sample{Interface: "eth0", BootID: "b2", Rx: 100, Tx: 200}
	_ = tr.Observe(at(start + 4))
	r, _ := tr.Report()
	if r.Rx != 600 || r.Tx != 1200 || r.TotalTx != 1200 {
		t.Fatalf("report = %+v", r)
	}
	// 网卡变化：重新记录基线
	m.s = Sample{Interface: "eth1", BootID: "b2", Rx: 1 << 40, Tx: 1 << 40}
	_ = tr.Observe(at(start + 5))
	if r, _ := tr.Report(); r.Tx != 1200 || r.Interface != "eth1" {
		t.Fatalf("interface change counted: %+v", r)
	}
}

func TestOverCapAndPersistence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nt.json")
	m := &fakeMeter{s: Sample{Interface: "eth0", BootID: "b1", Tx: 0}}
	tr := Open(path, m, discard())
	c := cfg(ptr(int64(1000)), ptr(start+30*day))
	tr.Configure(c, at(start+1))
	if tr.OverCap() {
		t.Fatal("over cap before any measurement")
	}
	_ = tr.Observe(at(start + 2))
	m.s.Tx = 999
	_ = tr.Observe(at(start + 3))
	if tr.OverCap() {
		t.Fatal("over cap below cap")
	}
	m.s.Tx = 1000
	_ = tr.Observe(at(start + 4))
	if !tr.OverCap() {
		t.Fatal("not over cap at cap")
	}
	tr.Save()

	// 重新启动：Agent 停止期间的流量补记；读取失败时不判定超限
	m.s.Tx = 1500
	m.err = errors.New("boom")
	tr2 := Open(path, m, discard())
	tr2.Configure(c, at(start+5))
	_ = tr2.Observe(at(start + 6))
	if tr2.OverCap() {
		t.Fatal("over cap without a successful measurement")
	}
	if _, msg := tr2.Report(); msg != "boom" {
		t.Fatalf("error = %q", msg)
	}
	m.err = nil
	_ = tr2.Observe(at(start + 7))
	if r, _ := tr2.Report(); r.Tx != 1500 || !r.OverCap {
		t.Fatalf("report after restart = %+v", r)
	}

	// 周期结束：本地清零，断连时同样生效
	m.s.Tx = 1600
	_ = tr2.Observe(at(start + 30*day))
	r, _ := tr2.Report()
	if r.PeriodStart != start+30*day || r.Tx != 100 || r.OverCap {
		t.Fatalf("report after rollover = %+v", r)
	}
	// 本地保存的旧配置不会把周期拉回去
	tr2.Configure(c, at(start+30*day+1))
	if r, _ := tr2.Report(); r.PeriodStart != start+30*day || r.Tx != 100 {
		t.Fatalf("stale config applied: %+v", r)
	}
}

func TestCalibrationAndDirection(t *testing.T) {
	m := &fakeMeter{s: Sample{Interface: "eth0", BootID: "b1"}}
	tr := Open(filepath.Join(t.TempDir(), "nt.json"), m, discard())
	c := cfg(ptr(int64(10_000)), nil)
	tr.Configure(c, at(start+1))
	_ = tr.Observe(at(start + 2))
	m.s.Rx, m.s.Tx = 300, 100
	_ = tr.Observe(at(start + 3))
	c.Calibration = &protocol.NodeTrafficCalibration{ID: "c1", PeriodStart: start, Bytes: 9_000}
	tr.Configure(c, at(start+4))
	m.s.Tx = 1100
	_ = tr.Observe(at(start + 5))
	if !tr.OverCap() {
		t.Fatal("calibrated traffic should reach cap")
	}
	// 同一个校准再次下发（例如重连后的全量状态）不会抹掉之后统计的流量
	tr.Configure(c, at(start+6))
	if r, _ := tr.Report(); r.Offset+Directed(r.Rx, r.Tx, c.Direction) != 10_000 {
		t.Fatalf("calibration reapplied: %+v", r)
	}
	// 切换为取较大者：rx=300、tx=1100
	c.Direction = protocol.DirectionMax
	tr.Configure(c, at(start+7))
	if !tr.OverCap() {
		t.Fatal("direction change")
	}
	// 管理员修改重置周期（周期起点变化但旧周期未结束）：沿用已统计的流量
	c2 := *c
	c2.PeriodStart = start - 5*day
	c2.Calibration = nil
	tr.Configure(&c2, at(start+8))
	if r, _ := tr.Report(); r.PeriodStart != start-5*day || r.Tx != 1100 {
		t.Fatalf("cycle change: %+v", r)
	}
}

func TestNoConfigNoReport(t *testing.T) {
	tr := Open(filepath.Join(t.TempDir(), "nt.json"), &fakeMeter{}, discard())
	if r, msg := tr.Report(); r != nil || msg != "" {
		t.Fatalf("report without config = %+v %q", r, msg)
	}
	if tr.OverCap() {
		t.Fatal("over cap without config")
	}
}

func TestMultiPeriodOfflineRolloverAndReconnect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nt.json")
	m := &fakeMeter{s: Sample{Interface: "eth0", BootID: "b1", Rx: 0, Tx: 0}}
	tr := Open(path, m, discard())

	// 周期 1: [start, start+30d)
	p1 := cfg(ptr(int64(1000)), ptr(start+30*day))
	tr.Configure(p1, at(start+1))
	_ = tr.Observe(at(start + 2))
	m.s.Tx = 500
	_ = tr.Observe(at(start + 3))

	// 节点离线，跨过周期 1 终点进入周期 2，本地换期后 PeriodEnd 变为 nil
	m.s.Tx = 900
	_ = tr.Observe(at(start + 30*day + 10))
	if r, _ := tr.Report(); r.PeriodStart != start+30*day || r.Tx != 400 {
		t.Fatalf("period 2 after local roll = %+v", r)
	}
	// 周期 2 期间继续产生流量并落盘重启（验证 RolledLocally 持久化）
	m.s.Rx, m.s.Tx = 200, 1500
	_ = tr.Observe(at(start + 45*day))
	tr.Save()

	// 离线跨越周期 2 终点（start+60d），重启并在周期 3 重连
	tr2 := Open(path, m, discard())
	// 模拟重启先加载旧的本地 applied.json（p1）：过期配置不得覆盖本地状态或清掉 RolledLocally
	tr2.Configure(p1, at(start+65*day))
	// 重连后控制面下发周期 3 配置: [start+60d, start+90d)
	p3 := &protocol.NodeTraffic{
		CapBytes: ptr(int64(1000)), Direction: protocol.DirectionOut,
		PeriodStart: start + 60*day, PeriodEnd: ptr(start + 90*day),
	}
	tr2.Configure(p3, at(start+65*day+1))
	_ = tr2.Observe(at(start + 65*day + 2))
	r, _ := tr2.Report()
	if r.PeriodStart != start+60*day || r.Rx != 0 || r.Tx != 0 || r.Offset != 0 || r.OverCap {
		t.Fatalf("period 3 should zero stale counters, got %+v", r)
	}
	// 跨周期累计值 TotalRx/TotalTx 保持单调递增
	if r.TotalTx != 1500 || r.TotalRx != 200 {
		t.Fatalf("totals should be preserved: %+v", r)
	}
}

func TestNodeTrafficErrorTruncatedUTF8(t *testing.T) {
	longErr := strings.Repeat("错误消息", 400) // > 1000 字节
	m := &fakeMeter{err: errors.New(longErr)}
	tr := Open(filepath.Join(t.TempDir(), "nt.json"), m, discard())
	tr.Configure(cfg(nil, nil), at(start+1))
	_ = tr.Observe(at(start + 2))
	_, msg := tr.Report()
	if len(msg) > maxErrorLen || !utf8.ValidString(msg) || !strings.HasSuffix(msg, "…") {
		t.Fatalf("unexpected truncated error: len=%d valid=%v", len(msg), utf8.ValidString(msg))
	}
}
