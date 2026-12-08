// Package nodetraffic 在本地统计节点流量并判断节点超限（ADR-0007）。
//
// 统计的是公网出口网卡（默认路由所在的网卡）在 /proc/net/dev 中的计数。账本以 JSON 文件保存
// 本周期的入站、出站字节数与上一次读到的原始计数（连同 boot_id 与网卡名）：
//   - 同一次开机、同一块网卡：增量 = 原始计数之差，Agent 停止期间的流量在重新启动后补记；
//   - 重新开机：网卡计数从 0 开始，增量 = 当前原始计数；
//   - 首次统计或网卡变化：只记录基线，不计入流量。
//
// 无法识别网卡或读取失败时不判定超限：统计出错绝不能让整个节点停止服务。
package nodetraffic

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// saveInterval 是账本落盘的最长间隔。两次落盘之间崩溃不会丢失流量：基线与计数一起保存，
// 重新启动后同一次开机内的流量会按原始计数之差补记。
const saveInterval = time.Minute

// Directed 按计费方向折算网卡流量；与 packages/domain 的 directedBytes 一致。未知方向按双向合计。
func Directed(rx, tx int64, direction string) int64 {
	switch direction {
	case protocol.DirectionOut:
		return tx
	case protocol.DirectionMax:
		return max(rx, tx)
	default:
		return rx + tx
	}
}

// Sample 是一次网卡计数读取。
type Sample struct {
	Interface string
	BootID    string
	Rx, Tx    uint64
}

// Meter 读取公网出口网卡的原始计数。
type Meter interface {
	Read() (Sample, error)
}

// ProcMeter 从 /proc 读取。
type ProcMeter struct {
	// Root 默认为 /proc，测试时可替换
	Root string
}

func (m *ProcMeter) read(name string) ([]byte, error) {
	root := m.Root
	if root == "" {
		root = "/proc"
	}
	return os.ReadFile(root + "/" + name)
}

func (m *ProcMeter) Read() (Sample, error) {
	route4, _ := m.read("net/route")
	route6, _ := m.read("net/ipv6_route")
	iface := DefaultInterface(route4, route6)
	if iface == "" {
		return Sample{}, errors.New("no default route interface found")
	}
	dev, err := m.read("net/dev")
	if err != nil {
		return Sample{}, err
	}
	rx, tx, ok := interfaceCounters(dev, iface)
	if !ok {
		return Sample{}, fmt.Errorf("interface %s not found in /proc/net/dev", iface)
	}
	boot, err := m.read("sys/kernel/random/boot_id")
	if err != nil {
		return Sample{}, fmt.Errorf("read boot_id: %w", err)
	}
	return Sample{Interface: iface, BootID: strings.TrimSpace(string(boot)), Rx: rx, Tx: tx}, nil
}

const (
	rtfUp     = 0x1
	rtfReject = 0x200
)

// DefaultInterface 返回默认路由所在的网卡：优先 IPv4（metric 最小），没有时取 IPv6（纯 IPv6 的 VPS）。
func DefaultInterface(route4, route6 []byte) string {
	best, bestMetric := "", uint64(0)
	sc := bufio.NewScanner(bytes.NewReader(route4))
	for sc.Scan() {
		// Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
		f := strings.Fields(sc.Text())
		if len(f) < 8 || f[0] == "Iface" || f[0] == "lo" || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(f[3], 16, 32)
		if err != nil || flags&rtfUp == 0 {
			continue
		}
		metric, _ := strconv.ParseUint(f[6], 10, 64)
		if best == "" || metric < bestMetric {
			best, bestMetric = f[0], metric
		}
	}
	if best != "" {
		return best
	}
	sc = bufio.NewScanner(bytes.NewReader(route6))
	for sc.Scan() {
		// dest destLen src srcLen nexthop metric refcnt use flags iface
		f := strings.Fields(sc.Text())
		if len(f) < 10 || f[9] == "lo" || f[1] != "00" || strings.Trim(f[0], "0") != "" {
			continue
		}
		flags, err := strconv.ParseUint(f[8], 16, 32)
		if err != nil || flags&rtfUp == 0 || flags&rtfReject != 0 {
			continue
		}
		metric, _ := strconv.ParseUint(f[5], 16, 64)
		if best == "" || metric < bestMetric {
			best, bestMetric = f[9], metric
		}
	}
	return best
}

func interfaceCounters(dev []byte, iface string) (rx, tx uint64, ok bool) {
	sc := bufio.NewScanner(bytes.NewReader(dev))
	for sc.Scan() {
		name, rest, found := strings.Cut(sc.Text(), ":")
		if !found || strings.TrimSpace(name) != iface {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 9 {
			return 0, 0, false
		}
		r, err1 := strconv.ParseUint(f[0], 10, 64)
		t, err2 := strconv.ParseUint(f[8], 10, 64)
		if err1 != nil || err2 != nil {
			return 0, 0, false
		}
		return r, t, true
	}
	return 0, 0, false
}

// State 是落盘的账本。
type State struct {
	Epoch       string `json:"epoch"`
	PeriodStart int64  `json:"periodStart"`
	PeriodEnd   *int64 `json:"periodEnd"`
	// Rx、Tx 是本周期的网卡字节数；Offset 是校准偏移
	Rx     int64 `json:"rx"`
	Tx     int64 `json:"tx"`
	Offset int64 `json:"offset"`
	// TotalRx、TotalTx 是本纪元内的累计字节数（跨周期）
	TotalRx int64 `json:"totalRx"`
	TotalTx int64 `json:"totalTx"`
	// CalibrationID 是最近一次应用的校准，避免重复应用
	CalibrationID string `json:"calibrationId"`
	// RolledLocally 为 true 表示断连期间已在本地触发周期切换且尚未从控制面同步新周期终点
	RolledLocally bool `json:"rolledLocally,omitempty"`
	// 上一次读到的原始计数
	BootID    string `json:"bootId"`
	Interface string `json:"interface"`
	RawRx     uint64 `json:"rawRx"`
	RawTx     uint64 `json:"rawTx"`
}

// Tracker 维护节点流量账本，并发安全。
type Tracker struct {
	path  string
	meter Meter
	log   *slog.Logger

	mu       sync.Mutex
	st       State
	cfg      *protocol.NodeTraffic
	measured bool
	lastErr  string
	savedAt  time.Time
}

// Open 读取账本；文件不存在或损坏时新建账本（新纪元）。
func Open(path string, meter Meter, log *slog.Logger) *Tracker {
	t := &Tracker{path: path, meter: meter, log: log}
	raw, err := os.ReadFile(path)
	if err == nil {
		if err := json.Unmarshal(raw, &t.st); err != nil || t.st.Epoch == "" {
			log.Warn("node traffic ledger is corrupt, starting a new one", "err", err)
			t.st = State{}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		log.Warn("read node traffic ledger", "err", err)
	}
	if t.st.Epoch == "" {
		t.st.Epoch = newEpoch()
	}
	return t
}

func newEpoch() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Configure 应用控制面下发的配置（nil 表示控制面不支持节点流量）。
func (t *Tracker) Configure(cfg *protocol.NodeTraffic, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cfg = cfg
	if cfg == nil {
		return
	}
	t.rollLocked(now)
	st := &t.st
	switch {
	case st.PeriodStart == 0:
		st.PeriodStart, st.PeriodEnd = cfg.PeriodStart, cfg.PeriodEnd
		st.RolledLocally = false
	case cfg.PeriodStart != st.PeriodStart:
		if cfg.PeriodEnd != nil && now.UnixMilli() >= *cfg.PeriodEnd {
			// 过期的配置（例如断连期间本地已经换了周期，又按本地保存的旧状态启动）：保留本地周期
			break
		}
		if (st.PeriodEnd != nil && cfg.PeriodStart >= *st.PeriodEnd) ||
			(st.RolledLocally && cfg.PeriodStart > st.PeriodStart) {
			// 新的周期（包含离线跨过多个周期、本地换期后 PeriodEnd 已被置空的情况）
			st.Rx, st.Tx, st.Offset = 0, 0, 0
		}
		// 否则是管理员修改了重置周期：沿用已统计的流量
		st.PeriodStart, st.PeriodEnd = cfg.PeriodStart, cfg.PeriodEnd
		st.RolledLocally = false
	default:
		st.PeriodEnd = cfg.PeriodEnd
		st.RolledLocally = false
	}
	if c := cfg.Calibration; c != nil && c.ID != st.CalibrationID && c.PeriodStart == st.PeriodStart {
		st.Offset = c.Bytes - Directed(st.Rx, st.Tx, cfg.Direction)
		st.CalibrationID = c.ID
		t.log.Info("node traffic calibrated", "bytes", c.Bytes)
	}
	t.saveLocked(now)
}

// rollLocked 到达周期终点时在本地换到下一个周期（断连时同样生效）；下一个终点由控制面稍后下发
func (t *Tracker) rollLocked(now time.Time) bool {
	rolled := false
	for t.st.PeriodEnd != nil && now.UnixMilli() >= *t.st.PeriodEnd {
		t.st.PeriodStart, t.st.PeriodEnd = *t.st.PeriodEnd, nil
		t.st.Rx, t.st.Tx, t.st.Offset = 0, 0, 0
		t.st.RolledLocally = true
		rolled = true
	}
	return rolled
}

// Observe 读取一次网卡计数并累加进账本。
func (t *Tracker) Observe(now time.Time) error {
	s, err := t.meter.Read()
	t.mu.Lock()
	defer t.mu.Unlock()
	if err != nil {
		t.lastErr = err.Error()
		return err
	}
	rolled := t.rollLocked(now)
	st := &t.st
	var dRx, dTx uint64
	switch {
	case st.BootID == "" || st.Interface != s.Interface:
		// 首次统计或网卡变化：只记录基线
	case st.BootID != s.BootID:
		dRx, dTx = s.Rx, s.Tx
	default:
		dRx, dTx = delta(s.Rx, st.RawRx), delta(s.Tx, st.RawTx)
	}
	st.Rx += int64(dRx)
	st.Tx += int64(dTx)
	st.TotalRx += int64(dRx)
	st.TotalTx += int64(dTx)
	st.BootID, st.Interface, st.RawRx, st.RawTx = s.BootID, s.Interface, s.Rx, s.Tx
	t.measured, t.lastErr = true, ""
	if rolled || now.Sub(t.savedAt) >= saveInterval {
		t.saveLocked(now)
	}
	return nil
}

// delta 是原始计数之差；计数变小（网卡被重建）时视为从 0 重新计数
func delta(cur, prev uint64) uint64 {
	if cur >= prev {
		return cur - prev
	}
	return cur
}

// bytesLocked 是本周期的节点流量
func (t *Tracker) bytesLocked() int64 {
	return max(0, t.st.Offset+Directed(t.st.Rx, t.st.Tx, t.cfg.Direction))
}

// OverCap 报告节点是否超限：需要控制面下发了上限，且本次运行中至少成功统计过一次。
func (t *Tracker) OverCap() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.overCapLocked()
}

func (t *Tracker) overCapLocked() bool {
	return t.cfg != nil && t.cfg.CapBytes != nil && t.measured && t.bytesLocked() >= *t.cfg.CapBytes
}

// Snapshot 是节点流量的只读摘要，供运行自检与受控测速余量校验使用（ADR-0014）。
type Snapshot struct {
	Configured     bool
	Measured       bool
	OverCap        bool
	UsedBytes      int64
	CapBytes       *int64
	RemainingBytes *int64
	Interface      string
}

// Snapshot 返回当前节点流量与上限余量快照。
func (t *Tracker) Snapshot() Snapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cfg == nil {
		return Snapshot{}
	}
	used := t.bytesLocked()
	snap := Snapshot{
		Configured: true,
		Measured:   t.measured,
		OverCap:    t.overCapLocked(),
		UsedBytes:  used,
		Interface:  t.st.Interface,
	}
	if t.cfg.CapBytes != nil {
		capVal := *t.cfg.CapBytes
		snap.CapBytes = &capVal
		rem := max(int64(0), capVal-used)
		snap.RemainingBytes = &rem
	}
	return snap
}

// Report 返回随 status 上报的节点流量；无法统计时返回原因。控制面未下发配置时两者都为空。
func (t *Tracker) Report() (*protocol.NodeTrafficReport, string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cfg == nil {
		return nil, ""
	}
	if !t.measured {
		if t.lastErr == "" {
			return nil, "not measured yet"
		}
		return nil, truncateUTF8(t.lastErr, maxErrorLen)
	}
	st := t.st
	return &protocol.NodeTrafficReport{
		Epoch: st.Epoch, PeriodStart: st.PeriodStart,
		Rx: st.Rx, Tx: st.Tx, Offset: st.Offset,
		TotalRx: st.TotalRx, TotalTx: st.TotalTx,
		Interface: st.Interface, OverCap: t.overCapLocked(),
	}, ""
}

// Save 立即落盘（退出时调用）。
func (t *Tracker) Save() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.saveLocked(time.Now())
}

const maxErrorLen = 1000

// truncateUTF8 将错误消息截断到不超过 maxBytes 字节且保持合法 UTF-8（协议上限 1024）。
func truncateUTF8(s string, maxBytes int) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxBytes {
		return s
	}
	const ellipsis = "…"
	cut := maxBytes - len(ellipsis)
	if cut < 0 {
		cut = 0
	}
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + ellipsis
}

func (t *Tracker) saveLocked(now time.Time) {
	raw, err := json.Marshal(t.st)
	if err == nil {
		err = identity.WriteFileAtomic(t.path, raw, 0o600)
	}
	if err != nil {
		t.log.Error("save node traffic ledger", "err", err)
		return
	}
	t.savedAt = now
}
