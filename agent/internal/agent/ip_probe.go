package agent

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	defaultIPProbeInterval = 10 * time.Minute
	ipProbeTimeout         = 10 * time.Second
	// ipClearThreshold 是本机路由仍存在（或无法读取 /proc）时，连续探测失败多少次才清理该协议族。
	ipClearThreshold = 3
)

const (
	familyIPv4 = "ipv4"
	familyIPv6 = "ipv6"
)

// ipProbeState 在 Agent 进程生命周期内记住各协议族的失败计数与清理状态，跨重连保留防抖状态。
type ipProbeState struct {
	mu       sync.Mutex
	failures map[string]int
	cleared  map[string]bool
}

func (s *ipProbeState) init() {
	if s.failures == nil {
		s.failures = map[string]int{}
	}
	if s.cleared == nil {
		s.cleared = map[string]bool{}
	}
}

// ipProbeLoop 在每次 WebSocket 会话建立后立即探测一次双栈公网地址，之后按固定周期重探（ADR-0010）。
func (a *Agent) ipProbeLoop(ctx context.Context) {
	interval := a.IPProbeInterval
	if interval <= 0 {
		interval = defaultIPProbeInterval
	}
	a.probeIPsOnce(ctx)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.probeIPsOnce(ctx)
		}
	}
}

// probeIPsOnce 并行通过 tcp4 与 tcp6 向控制面 POST /agent/v1/ip；若一侧成功而另一侧确认缺失，则发送 DELETE 清理。
func (a *Agent) probeIPsOnce(ctx context.Context) {
	var ok4, ok6 bool
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		ok4 = a.probeFamily(ctx, familyIPv4)
	}()
	go func() {
		defer wg.Done()
		ok6 = a.probeFamily(ctx, familyIPv6)
	}()
	wg.Wait()

	if ctx.Err() != nil {
		return
	}
	// 两侧都失败通常是控制面不可达或本机断网：不做任何清理
	if !ok4 && !ok6 {
		return
	}
	a.reconcileFamily(ctx, familyIPv4, ok4, ok6)
	a.reconcileFamily(ctx, familyIPv6, ok6, ok4)
}

func (a *Agent) reconcileFamily(ctx context.Context, family string, ok, otherOK bool) {
	a.ipState.mu.Lock()
	a.ipState.init()
	if ok {
		a.ipState.failures[family] = 0
		a.ipState.cleared[family] = false
		a.ipState.mu.Unlock()
		return
	}
	a.ipState.failures[family]++
	failures := a.ipState.failures[family]
	alreadyCleared := a.ipState.cleared[family]
	a.ipState.mu.Unlock()

	if !otherOK || alreadyCleared {
		return
	}
	known, hasRoute := a.hasDefaultRoute(family)
	if !((known && !hasRoute) || failures >= ipClearThreshold) {
		return
	}
	if a.clearFamily(ctx, family) {
		a.ipState.mu.Lock()
		a.ipState.init()
		a.ipState.cleared[family] = true
		a.ipState.mu.Unlock()
	}
}

func (a *Agent) probeFamily(ctx context.Context, family string) bool {
	network := "tcp4"
	if family == familyIPv6 {
		network = "tcp6"
	}
	client := a.ipClient(network)
	if client == nil {
		return false
	}
	pctx, cancel := context.WithTimeout(ctx, ipProbeTimeout)
	defer cancel()
	url := strings.TrimRight(a.ID.Server, "/") + protocol.IPPath
	req, err := http.NewRequestWithContext(pctx, http.MethodPost, url, nil)
	if err != nil {
		return false
	}
	a.ID.SignHeaders(req.Header, protocol.IPPath, a.now())
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func (a *Agent) clearFamily(ctx context.Context, family string) bool {
	client := a.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: ipProbeTimeout}
	}
	pctx, cancel := context.WithTimeout(ctx, ipProbeTimeout)
	defer cancel()
	path := protocol.IPPath + "/" + family
	url := strings.TrimRight(a.ID.Server, "/") + path
	req, err := http.NewRequestWithContext(pctx, http.MethodDelete, url, nil)
	if err != nil {
		return false
	}
	a.ID.SignHeaders(req.Header, path, a.now())
	resp, err := client.Do(req)
	if err != nil {
		a.Log.Warn("clear absent ip family failed", "family", family, "err", err)
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func (a *Agent) ipClient(network string) *http.Client {
	if a.IPProbeClient != nil {
		return a.IPProbeClient(network)
	}
	var tr *http.Transport
	if a.HTTPClient != nil {
		if base, ok := a.HTTPClient.Transport.(*http.Transport); ok && base != nil {
			tr = base.Clone()
		}
	}
	if tr == nil {
		tr = http.DefaultTransport.(*http.Transport).Clone()
	}
	// 禁用长连接复用：每次探测都建立新 TCP 连接，确保能感知到公网 IP 变更或协议族下线
	tr.DisableKeepAlives = true
	dialer := &net.Dialer{Timeout: ipProbeTimeout}
	tr.DialContext = func(ctx context.Context, _, addr string) (net.Conn, error) {
		return dialer.DialContext(ctx, network, addr)
	}
	return &http.Client{Transport: tr, Timeout: ipProbeTimeout}
}

func (a *Agent) hasDefaultRoute(family string) (known bool, has bool) {
	if a.HasDefaultRoute != nil {
		return a.HasDefaultRoute(family)
	}
	return procHasDefaultRoute("/proc", family)
}

func (a *Agent) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}

func procHasDefaultRoute(procRoot, family string) (known bool, has bool) {
	switch family {
	case familyIPv4:
		raw, err := os.ReadFile(procRoot + "/net/route")
		if err != nil {
			return false, false
		}
		return true, nodetraffic.DefaultInterface(raw, nil) != ""
	case familyIPv6:
		raw, err := os.ReadFile(procRoot + "/net/ipv6_route")
		if err != nil {
			return false, false
		}
		return true, nodetraffic.DefaultInterface(nil, raw) != ""
	default:
		return false, false
	}
}
