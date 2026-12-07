package agent

import (
	"context"
	"io"
	"log/slog"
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
	defaultIPProbeInterval   = 10 * time.Minute
	defaultIPProbeRetryDelay = 15 * time.Second
	ipProbeTimeout           = 10 * time.Second
	// ipClearThreshold 是本机路由仍存在（或无法读取 /proc）时，连续探测失败多少次才清理该协议族。
	ipClearThreshold = 3
	// ipStartupRouteAbsentThreshold 是进程启动后尚未成功探测过该协议族时，即使暂未看到默认路由
	// 也要连续失败的次数，避免开机 SLAAC / RA 尚未完成就误发 DELETE 清理 IPv6。
	ipStartupRouteAbsentThreshold = 2
)

const (
	familyIPv4 = "ipv4"
	familyIPv6 = "ipv6"
)

// ipProbeState 在 Agent 进程生命周期内记住各协议族的失败计数、历史成功记录与清理状态，跨重连保留防抖状态。
type ipProbeState struct {
	mu       sync.Mutex
	failures map[string]int
	cleared  map[string]bool
	everOK   map[string]bool
}

func (s *ipProbeState) init() {
	if s.failures == nil {
		s.failures = map[string]int{}
	}
	if s.cleared == nil {
		s.cleared = map[string]bool{}
	}
	if s.everOK == nil {
		s.everOK = map[string]bool{}
	}
}

// ipProbeLoop 在每次 WebSocket 会话建立后立即探测一次双栈公网地址；
// 若启动阶段一侧暂未就绪（例如开机 SLAAC 延迟），会按短间隔快速重试确认，随后进入固定周期重探（ADR-0010）。
func (a *Agent) ipProbeLoop(ctx context.Context) {
	interval := a.IPProbeInterval
	if interval <= 0 {
		interval = defaultIPProbeInterval
	}
	retryDelay := a.IPProbeRetryDelay
	if retryDelay <= 0 {
		retryDelay = defaultIPProbeRetryDelay
	}
	if retryDelay > interval {
		retryDelay = interval
	}

	needsRetry := a.probeIPsOnce(ctx)
	for retries := 0; needsRetry && retries < ipClearThreshold; retries++ {
		timer := time.NewTimer(retryDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		needsRetry = a.probeIPsOnce(ctx)
	}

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
// 返回值为 true 表示存在待防抖确认或清理失败的协议族，调用方可在启动阶段短间隔重试。
func (a *Agent) probeIPsOnce(ctx context.Context) bool {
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
		return false
	}
	// 两侧都失败通常是控制面不可达或本机断网：不做任何清理
	if !ok4 && !ok6 {
		return false
	}
	retry4 := a.reconcileFamily(ctx, familyIPv4, ok4, ok6)
	retry6 := a.reconcileFamily(ctx, familyIPv6, ok6, ok4)
	return retry4 || retry6
}

func (a *Agent) reconcileFamily(ctx context.Context, family string, ok, otherOK bool) (needsRetry bool) {
	a.ipState.mu.Lock()
	a.ipState.init()
	if ok {
		a.ipState.failures[family] = 0
		a.ipState.cleared[family] = false
		a.ipState.everOK[family] = true
		a.ipState.mu.Unlock()
		return false
	}
	a.ipState.failures[family]++
	failures := a.ipState.failures[family]
	alreadyCleared := a.ipState.cleared[family]
	everOK := a.ipState.everOK[family]
	a.ipState.mu.Unlock()

	if !otherOK || alreadyCleared {
		return false
	}
	known, hasRoute := a.hasDefaultRoute(family)
	routeAbsentReady := known && !hasRoute && (everOK || failures >= ipStartupRouteAbsentThreshold)
	if !routeAbsentReady && failures < ipClearThreshold {
		return true
	}
	if a.clearFamily(ctx, family) {
		a.ipState.mu.Lock()
		a.ipState.init()
		a.ipState.cleared[family] = true
		a.ipState.mu.Unlock()
		return false
	}
	return true
}

func (a *Agent) logger() *slog.Logger {
	if a.Log != nil {
		return a.Log
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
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
		a.logger().Warn("build ip probe request failed", "family", family, "err", err)
		return false
	}
	a.ID.SignHeaders(req.Header, protocol.IPPath, a.now())
	resp, err := client.Do(req)
	if err != nil {
		a.logger().Debug("ip probe failed", "family", family, "err", err)
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		a.logger().Warn("ip probe rejected", "family", family, "status", resp.StatusCode)
		return false
	}
	return true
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
		a.logger().Warn("build clear ip request failed", "family", family, "err", err)
		return false
	}
	a.ID.SignHeaders(req.Header, path, a.now())
	resp, err := client.Do(req)
	if err != nil {
		a.logger().Warn("clear absent ip family failed", "family", family, "err", err)
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		a.logger().Warn("clear absent ip family rejected", "family", family, "status", resp.StatusCode)
		return false
	}
	return true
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
