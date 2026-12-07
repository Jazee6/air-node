// Package metrics 从 /proc 采集节点的 CPU、内存、负载与网速。
package metrics

import (
	"bufio"
	"bytes"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Snapshot struct {
	CPU         float64
	MemoryTotal uint64
	MemoryUsed  uint64
	Load        [3]float64
	RxBps       float64
	TxBps       float64
	Uptime      float64
}

// Sampler 按两次采样的差值计算 CPU 使用率与网速。
type Sampler struct {
	// Root 默认为 /proc，测试时可替换
	Root string

	mu       sync.Mutex
	prevAt   time.Time
	prevBusy uint64
	prevAll  uint64
	prevRx   uint64
	prevTx   uint64
}

func (s *Sampler) path(name string) string {
	root := s.Root
	if root == "" {
		root = "/proc"
	}
	return root + "/" + name
}

func (s *Sampler) read(name string) []byte {
	b, _ := os.ReadFile(s.path(name))
	return b
}

// Sample 返回一次采样；读取失败的项为 0（例如非 Linux 系统）。
func (s *Sampler) Sample(now time.Time) Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	var snap Snapshot

	busy, all := parseCPU(s.read("stat"))
	rx, tx := parseNetDev(s.read("net/dev"))
	if !s.prevAt.IsZero() {
		if all > s.prevAll && busy >= s.prevBusy {
			snap.CPU = min(100, float64(busy-s.prevBusy)/float64(all-s.prevAll)*100)
		}
		if secs := now.Sub(s.prevAt).Seconds(); secs > 0 {
			if rx >= s.prevRx {
				snap.RxBps = float64(rx-s.prevRx) / secs
			}
			if tx >= s.prevTx {
				snap.TxBps = float64(tx-s.prevTx) / secs
			}
		}
	}
	s.prevAt, s.prevBusy, s.prevAll, s.prevRx, s.prevTx = now, busy, all, rx, tx

	snap.MemoryTotal, snap.MemoryUsed = parseMeminfo(s.read("meminfo"))
	snap.Load = parseLoadavg(s.read("loadavg"))
	if f := strings.Fields(string(s.read("uptime"))); len(f) > 0 {
		snap.Uptime, _ = strconv.ParseFloat(f[0], 64)
	}
	return snap
}

func parseCPU(stat []byte) (busy, all uint64) {
	line, _, _ := bytes.Cut(stat, []byte("\n"))
	f := strings.Fields(string(line))
	if len(f) < 5 || f[0] != "cpu" {
		return 0, 0
	}
	for i, v := range f[1:] {
		n, _ := strconv.ParseUint(v, 10, 64)
		// guest 与 guest_nice 已计入 user/nice
		if i >= 8 {
			break
		}
		all += n
		// idle(3) 与 iowait(4) 之外都算忙
		if i != 3 && i != 4 {
			busy += n
		}
	}
	return busy, all
}

func parseNetDev(dev []byte) (rx, tx uint64) {
	sc := bufio.NewScanner(bytes.NewReader(dev))
	for sc.Scan() {
		name, rest, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		name = strings.TrimSpace(name)
		if name == "lo" {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 9 {
			continue
		}
		r, _ := strconv.ParseUint(f[0], 10, 64)
		t, _ := strconv.ParseUint(f[8], 10, 64)
		rx += r
		tx += t
	}
	return rx, tx
}

func parseMeminfo(info []byte) (total, used uint64) {
	var available uint64
	sc := bufio.NewScanner(bytes.NewReader(info))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 2 {
			continue
		}
		n, _ := strconv.ParseUint(f[1], 10, 64)
		switch f[0] {
		case "MemTotal:":
			total = n * 1024
		case "MemAvailable:":
			available = n * 1024
		}
	}
	if total >= available {
		used = total - available
	}
	return total, used
}

func parseLoadavg(b []byte) (out [3]float64) {
	f := strings.Fields(string(b))
	for i := 0; i < 3 && i < len(f); i++ {
		out[i], _ = strconv.ParseFloat(f[i], 64)
	}
	return out
}
