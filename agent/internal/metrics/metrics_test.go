package metrics

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeProc(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		p := filepath.Join(root, name)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

const netDev = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0
  eth0: %d 10 0 0 0 0 0 0 %d 10 0 0 0 0 0 0
`

func TestSampler(t *testing.T) {
	root := t.TempDir()
	s := &Sampler{Root: root}
	writeProc(t, root, map[string]string{
		"stat":    "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 1 1 1\n",
		"net/dev": fmt.Sprintf(netDev, 1000, 2000),
		"meminfo": "MemTotal:        2048 kB\nMemFree:          100 kB\nMemAvailable:     512 kB\n",
		"loadavg": "0.50 0.25 0.10 1/100 1234\n",
		"uptime":  "3600.55 7000.00\n",
	})
	t0 := time.Unix(1000, 0)
	first := s.Sample(t0)
	if first.CPU != 0 || first.RxBps != 0 {
		t.Fatalf("first sample should have no rates: %+v", first)
	}
	if first.MemoryTotal != 2048*1024 || first.MemoryUsed != (2048-512)*1024 {
		t.Fatalf("memory %+v", first)
	}
	if first.Load != [3]float64{0.5, 0.25, 0.1} || first.Uptime != 3600.55 {
		t.Fatalf("load/uptime %+v", first)
	}

	writeProc(t, root, map[string]string{
		"stat":    "cpu  150 0 150 900 0 0 0 0 0 0\n",
		"net/dev": fmt.Sprintf(netDev, 11000, 22000),
	})
	second := s.Sample(t0.Add(10 * time.Second))
	// busy +100，总计 +200
	if math.Abs(second.CPU-50) > 0.001 {
		t.Fatalf("cpu = %v", second.CPU)
	}
	if second.RxBps != 1000 || second.TxBps != 2000 {
		t.Fatalf("net = %v/%v", second.RxBps, second.TxBps)
	}

	// busy 计数回退（但 all 增大）时不得出现 uint64 下溢
	writeProc(t, root, map[string]string{
		"stat": "cpu  100 0 100 1200 0 0 0 0 0 0\n",
	})
	third := s.Sample(t0.Add(20 * time.Second))
	if third.CPU != 0 {
		t.Fatalf("cpu underflow: got %v, want 0", third.CPU)
	}
}
