// Package agent 是常驻进程：保持与控制面的 WebSocket 连接，并让 Xray 达到期望状态。
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"github.com/Jazee6/air-node/agent/internal/diag"
	"github.com/Jazee6/air-node/agent/internal/helper"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/ledger"
	"github.com/Jazee6/air-node/agent/internal/metrics"
	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/version"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const (
	appliedFile = "applied.json"

	heartbeatInterval = 30 * time.Second
	// 超过这个时长没有收到任何消息（含心跳应答），即认为连接已断
	deadAfter      = 90 * time.Second
	statusInterval = 60 * time.Second
	writeTimeout   = 10 * time.Second

	minBackoff = time.Second
	maxBackoff = time.Minute
)

// CSRGenerator 生成新私钥（只保存在本节点）与 CSR（tlscert.ACME）。
type CSRGenerator interface {
	NewCSR(hostnames []string) (string, error)
}

// Xray 是 Agent 对 Xray 管理器的依赖，便于测试替换。
type Xray interface {
	Apply(ctx context.Context, state protocol.DesiredState) error
	Version() *string
	Running() bool
	// Stop 停止 Xray（节点超限时），之后的 Apply 会重新启动它
	Stop()
}

type Agent struct {
	ID       *identity.Identity
	StateDir string
	Xray     Xray
	Log      *slog.Logger
	Metrics  *metrics.Sampler
	// HTTPClient 用于建立 WebSocket 连接，默认为 http.DefaultClient
	HTTPClient *http.Client
	// Ledger 与 Traffic 用于流量记账（ADR-0005）；任一为 nil 时不记账
	Ledger  *ledger.Ledger
	Traffic TrafficSource
	// UsageInterval 是读取流量的间隔，默认 10 秒
	UsageInterval time.Duration
	// Online 提供每个用户的在线 IP 数，随状态上报；为 nil 时不上报
	Online OnlineSource
	// IPLimitInterval 是在线 IP 上限检测间隔（ADR-0013），默认 10 秒
	IPLimitInterval time.Duration
	// SelfSigned 是本节点自签证书的公开部分，随 hello 上报（ADR-0002）；为 nil 时不上报
	SelfSigned *protocol.SelfSignedCertificate
	// CSR 响应控制面的 csr_request；为 nil 时忽略该请求
	CSR CSRGenerator
	// HelperDesired 是写给 helper 的期望状态文件（ADR-0006）；为空时不写
	HelperDesired string
	// HelperStatus 是 helper 写回的执行结果，随 status 上报；为空时不上报
	HelperStatus string
	// HelperUpgrade 是写给 helper 的升级请求（upgrade_agent）；为空时忽略升级请求
	HelperUpgrade string
	// NodeTraffic 统计节点流量并判断节点超限（ADR-0007）；为 nil 时不统计
	NodeTraffic *nodetraffic.Tracker
	// NodeTrafficInterval 是读取网卡计数的间隔，默认 10 秒
	NodeTrafficInterval time.Duration
	// IPProbeInterval 是双栈公网地址周期重探间隔（ADR-0010），默认 10 分钟
	IPProbeInterval time.Duration
	// IPProbeRetryDelay 是启动阶段单栈首次探测失败后的快速重试间隔，默认 15 秒
	IPProbeRetryDelay time.Duration
	// IPProbeClient 返回用于 tcp4/tcp6 探测的 HTTP 客户端，测试时可替换
	IPProbeClient func(network string) *http.Client
	// HasDefaultRoute 报告本机是否有指定协议族的默认路由，测试时可替换
	HasDefaultRoute func(family string) (known bool, has bool)

	// AgentLogs 保留 Agent slog 最近 32 KiB 的内存日志尾部，供节点诊断读取（ADR-0014）
	AgentLogs *diag.RingBuffer
	// DiagTargets / DiagLimits / DiagAllowLoopback 仅用于单元测试替换预设探测目标与硬限
	DiagTargets       diag.ProbeTargets
	DiagLimits        diag.SpeedtestLimits
	DiagAllowLoopback bool

	// RetryInterval 是应用失败后的重试间隔，默认 30 秒
	RetryInterval time.Duration
	// VersionRetryInterval 是下载 Xray 目标版本失败（例如网络问题）后的重试间隔，默认 10 分钟
	VersionRetryInterval time.Duration
	// Now 返回当前时刻，便于测试；默认 time.Now
	Now func() time.Time

	mu      sync.Mutex
	applied applied
	// work 保存控制面发来的期望状态与 patch，由 worker 按顺序串行处理
	work chan any
	// current 是当前的连接，断连时为 nil
	current atomic.Pointer[conn]
	// usageEvents 把连接事件与落库回执转交给记账循环
	usageEvents chan usageEvent
	// capChanged 通知 worker 节点超限状态可能变化，需要停止或重新启动 Xray
	capChanged chan struct{}
	// ipLimitChanged 通知 worker 本地在线 IP 冷却表发生变化，需要热更新 Xray 用户集
	ipLimitChanged chan struct{}
	// ipLimiter 在本地维护在线 IP 上限的宽限期与冷却暂停表（ADR-0013）
	ipLimiter *ipLimiter
	// capped 为 true 时 Xray 因节点超限而停止
	capped atomic.Bool
	// diagRunning 是单节点异步诊断并发锁（并发上限 1，ADR-0014）
	diagRunning atomic.Bool
	// syncDiagSem 限制同步诊断并发数，防止突发并发耗尽资源
	syncDiagSem chan struct{}
	// ipState 保存双栈公网地址探测的失败计数与清理状态
	ipState ipProbeState
}

// applied 是本地已应用的期望状态；断连或重启后仍据此运行 Xray（ADR-0004）
type applied struct {
	Revision int64                  `json:"revision"`
	State    *protocol.DesiredState `json:"state"`
}

func (a *Agent) revision() int64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.applied.Revision
}

func (a *Agent) loadApplied() {
	raw, err := os.ReadFile(filepath.Join(a.StateDir, appliedFile))
	if err != nil {
		return
	}
	var st applied
	if err := json.Unmarshal(raw, &st); err != nil {
		a.Log.Warn("ignore corrupt applied state", "err", err)
		return
	}
	a.applied = st
}

func (a *Agent) saveApplied(st applied) error {
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	// 含 Reality 私钥，只允许 airnode 读取
	return identity.WriteFileAtomic(filepath.Join(a.StateDir, appliedFile), raw, 0o600)
}

// Run 一直运行到 ctx 结束。
func (a *Agent) Run(ctx context.Context) error {
	if a.Metrics == nil {
		a.Metrics = &metrics.Sampler{}
	}
	if a.VersionRetryInterval == 0 {
		a.VersionRetryInterval = 10 * time.Minute
	}
	if a.RetryInterval == 0 {
		a.RetryInterval = 30 * time.Second
	}
	if a.Now == nil {
		a.Now = time.Now
	}
	a.loadApplied()
	a.work = make(chan any, 64)
	a.usageEvents = make(chan usageEvent, 64)
	a.capChanged = make(chan struct{}, 1)
	a.ipLimitChanged = make(chan struct{}, 1)
	a.syncDiagSem = make(chan struct{}, 4)
	if a.ipLimiter == nil {
		a.ipLimiter = newIPLimiter()
	}
	var bg sync.WaitGroup
	startBg := func(fn func()) {
		bg.Add(1)
		go func() {
			defer bg.Done()
			fn()
		}()
	}
	if a.NodeTraffic != nil {
		// 先按本地状态统计一次（含 Agent 停止期间的流量），超限的节点在启动时就不拉起 Xray
		if st := a.applied.State; st != nil {
			a.NodeTraffic.Configure(st.NodeTraffic, a.Now())
		}
		if err := a.NodeTraffic.Observe(a.Now()); err != nil {
			a.Log.Warn("measure node traffic", "err", err)
		}
		startBg(func() { a.nodeTrafficLoop(ctx) })
	}
	startBg(func() { a.worker(ctx) })
	startBg(func() { a.usageLoop(ctx) })
	startBg(func() { a.ipLimitLoop(ctx) })
	defer bg.Wait()

	backoff := minBackoff
	for {
		started := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(started) > time.Minute {
			backoff = minBackoff
		}
		wait := jitter(backoff)
		a.Log.Warn("disconnected from control plane", "err", err, "retry_in", wait.Round(time.Millisecond))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
}

func connectURL(server string) string {
	u := strings.TrimRight(server, "/")
	switch {
	case strings.HasPrefix(u, "https://"):
		u = "wss://" + strings.TrimPrefix(u, "https://")
	case strings.HasPrefix(u, "http://"):
		u = "ws://" + strings.TrimPrefix(u, "http://")
	}
	return u + protocol.ConnectPath
}

type conn struct {
	ws      *websocket.Conn
	writeMu sync.Mutex
}

func (c *conn) send(ctx context.Context, v any) error {
	var data []byte
	switch m := v.(type) {
	case string:
		data = []byte(m)
	default:
		var err error
		if data, err = json.Marshal(v); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(ctx, websocket.MessageText, data)
}

func (a *Agent) session(parent context.Context) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)

	header := http.Header{}
	a.ID.SignHeaders(header, protocol.ConnectPath, a.now())
	dialCtx, dialCancel := context.WithTimeout(ctx, 30*time.Second)
	ws, res, err := websocket.Dial(dialCtx, connectURL(a.ID.Server), &websocket.DialOptions{
		HTTPHeader: header,
		HTTPClient: a.HTTPClient,
	})
	dialCancel()
	if err != nil {
		if res != nil && res.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("rejected by control plane (401): node deleted, re-enrolled elsewhere or clock skew > 60s: %w", err)
		}
		return err
	}
	defer ws.CloseNow()
	ws.SetReadLimit(16 << 20)
	c := &conn{ws: ws}
	a.current.Store(c)
	defer a.current.CompareAndSwap(c, nil)
	a.Log.Info("connected to control plane", "server", a.ID.Server)

	if err := c.send(ctx, a.hello()); err != nil {
		return err
	}
	// hello 之后补报未确认的落库
	a.notifyUsage(ctx, usageEvent{connected: true})
	// 建连后立即探测双栈公网地址，并在线周期重探（ADR-0010）
	go a.ipProbeLoop(ctx)

	// 使用相对 sessionStart 的单调时钟差值跟踪最近收包时刻，避免 NTP 校时跳变触发误判超时
	sessionStart := time.Now()
	var lastRecv atomic.Int64

	// 心跳与死连接检测
	go func() {
		t := time.NewTicker(heartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if time.Since(sessionStart)-time.Duration(lastRecv.Load()) > deadAfter {
					cancel(errors.New("heartbeat timeout"))
					return
				}
				if err := c.send(ctx, protocol.HeartbeatPing); err != nil {
					cancel(err)
					return
				}
			}
		}
	}()

	// 状态上报：连接后 5 秒一次，之后每 60 秒
	go func() {
		a.Metrics.Sample(a.now())
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				if err := c.send(ctx, a.status(ctx)); err != nil {
					cancel(err)
					return
				}
				timer.Reset(statusInterval)
			}
		}
	}()

	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
				return cause
			}
			return err
		}
		lastRecv.Store(int64(time.Since(sessionStart)))
		if string(data) == protocol.HeartbeatPong {
			continue
		}
		msg, err := protocol.DecodeControl(data)
		if err != nil {
			a.Log.Error("decode message", "err", err)
			continue
		}
		switch m := msg.(type) {
		case *protocol.UsageFlushAck:
			a.notifyUsage(ctx, usageEvent{ack: m})
			continue
		case *protocol.RequestLiveUsage:
			a.notifyUsage(ctx, usageEvent{live: m})
			continue
		case *protocol.CsrRequest:
			// 不进入 worker 队列：应用期望状态可能很慢，控制面只等待有限的时间
			a.replyCSR(ctx, m)
			continue
		case *protocol.UpgradeAgent:
			a.requestUpgrade(m)
			continue
		case *protocol.RunDiagnostic:
			// 不阻塞读循环与 worker 队列，受并发上限保护
			select {
			case a.syncDiagSem <- struct{}{}:
				go func(req *protocol.RunDiagnostic) {
					defer func() { <-a.syncDiagSem }()
					a.handleRunDiagnostic(ctx, req)
				}(m)
			default:
				a.sendDiagnosticResult(ctx, protocol.DiagnosticResult{
					Type:        "diagnostic_result",
					ID:          newID(),
					RequestID:   m.ID,
					Kind:        m.Kind,
					OutboundTag: m.OutboundTag,
					OK:          false,
					Error:       "diagnostic_busy",
				})
			}
			continue
		case *protocol.StartDiagnostic:
			a.handleStartDiagnostic(ctx, m)
			continue
		}
		// 应用可能很慢（例如首次下载 Xray），不能阻塞读循环，否则心跳超时会断开连接
		select {
		case a.work <- msg:
		case <-ctx.Done():
		}
	}
}

// send 经当前连接发送；未连接时丢弃（重连后的 hello 会带上已应用的 revision）
func (a *Agent) send(ctx context.Context, v any) {
	a.trySend(ctx, v)
}

// trySend 经当前连接发送，报告是否成功
func (a *Agent) trySend(ctx context.Context, v any) bool {
	c := a.current.Load()
	if c == nil {
		return false
	}
	if err := c.send(ctx, v); err != nil {
		a.Log.Warn("send failed", "err", err)
		return false
	}
	return true
}

func (a *Agent) notifyUsage(ctx context.Context, ev usageEvent) {
	if a.Ledger == nil || a.Traffic == nil {
		return
	}
	select {
	case a.usageEvents <- ev:
	case <-ctx.Done():
	}
}

type pending struct {
	revision int64
	state    protocol.DesiredState
}

// worker 用 Agent 级 ctx 串行应用期望状态：断连不会中断进行中的下载或重启
func (a *Agent) worker(ctx context.Context) {
	a.mu.Lock()
	local := a.applied
	a.mu.Unlock()
	expiry := time.NewTimer(time.Hour)
	expiry.Stop()
	cooldown := time.NewTimer(time.Hour)
	cooldown.Stop()
	armExpiry := func() {
		a.mu.Lock()
		st := a.applied.State
		a.mu.Unlock()
		expiry.Stop()
		if st == nil {
			return
		}
		if d, ok := NextExpiry(st.Users, a.Now()); ok {
			expiry.Reset(d)
		}
	}
	armCooldown := func() {
		cooldown.Stop()
		if a.ipLimiter == nil {
			return
		}
		if d, ok := a.ipLimiter.NextExpiry(a.Now()); ok {
			cooldown.Reset(d)
		}
	}
	var retry *pending
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	scheduleRetry := func(cur applied) {
		if cur.State == nil || ctx.Err() != nil {
			return
		}
		retry = &pending{cur.Revision, *cur.State}
		timer.Reset(a.RetryInterval)
	}
	if local.State != nil {
		// 先按本地状态拉起 Xray，不等待控制面（ADR-0004）；若启动失败则安排重试，防止重连后因 revision 相同而长期停机
		if err := a.applyXray(ctx, *local.State); err != nil {
			a.Log.Error("apply local state", "err", err)
			scheduleRetry(local)
		}
		a.syncHelper(*local.State)
		armExpiry()
		armCooldown()
	}

	for {
		var msg any
		select {
		case <-ctx.Done():
			return
		case <-expiry.C:
			// 本地按到期时间移除用户，断连时同样生效（ADR-0004）；不改变已应用的 revision
			a.mu.Lock()
			cur := a.applied
			a.mu.Unlock()
			if cur.State != nil {
				if err := a.applyXray(ctx, *cur.State); err != nil {
					a.Log.Error("apply local expiry", "err", err)
					scheduleRetry(cur)
				}
			}
			armExpiry()
			continue
		case <-cooldown.C:
			// 冷却到期：按最新期望状态恢复未到期用户，不改变已应用的 revision（ADR-0013）
			if a.ipLimiter != nil {
				a.ipLimiter.Expire(a.Now())
			}
			a.mu.Lock()
			cur := a.applied
			a.mu.Unlock()
			if cur.State != nil {
				if err := a.applyXray(ctx, *cur.State); err != nil {
					a.Log.Error("apply ip limit cooldown expiry", "err", err)
					scheduleRetry(cur)
				}
			}
			armCooldown()
			continue
		case <-a.ipLimitChanged:
			// 在线 IP 上限冷却表变化：热增删用户，不改变已应用的 revision（ADR-0013）
			a.mu.Lock()
			cur := a.applied
			a.mu.Unlock()
			if cur.State != nil {
				if err := a.applyXray(ctx, *cur.State); err != nil {
					a.Log.Error("apply ip limit update", "err", err)
					scheduleRetry(cur)
				}
			}
			armCooldown()
			continue
		case <-a.capChanged:
			// 节点超限或解除：按已应用的状态停止或重新启动 Xray，不改变 revision
			a.mu.Lock()
			cur := a.applied
			a.mu.Unlock()
			if cur.State != nil {
				if err := a.applyXray(ctx, *cur.State); err != nil {
					// 重新启动失败：按已应用的状态定时重试，直到成功或收到新的期望状态
					a.Log.Error("apply node traffic cap", "err", err)
					scheduleRetry(cur)
				}
			}
			continue
		case msg = <-a.work:
		case <-timer.C:
			if retry == nil {
				continue
			}
			msg = &protocol.DesiredStateMessage{Revision: retry.revision, State: retry.state}
		}

		var next *pending
		switch m := msg.(type) {
		case *protocol.DesiredStateMessage:
			next = &pending{m.Revision, m.State}
		case *protocol.Patch:
			a.mu.Lock()
			current := a.applied
			a.mu.Unlock()
			if current.State == nil || m.BaseRevision != current.Revision {
				// 不连续：重新发送 hello，请求全量同步
				a.send(ctx, a.hello())
				continue
			}
			state, err := ApplyPatch(*current.State, m.Ops)
			if err != nil {
				a.send(ctx, failedAck(current.Revision, "patch", err))
				continue
			}
			next = &pending{m.Revision, state}
		}

		ack, retryAfter := a.applyRevision(ctx, next.revision, next.state)
		armExpiry()
		armCooldown()
		a.send(ctx, ack)
		timer.Stop()
		retry = nil
		if retryAfter > 0 && ctx.Err() == nil {
			// 定时重试，直到成功或收到更新的期望状态
			retry = next
			timer.Reset(retryAfter)
		}
	}
}

func (a *Agent) replyCSR(ctx context.Context, req *protocol.CsrRequest) {
	if a.CSR == nil {
		return
	}
	csr, err := a.CSR.NewCSR(req.Hostnames)
	if err != nil {
		a.Log.Error("generate csr", "err", err)
		return
	}
	a.Log.Info("certificate requested", "hostnames", req.Hostnames)
	a.send(ctx, protocol.Csr{Type: "csr", ID: newID(), RequestID: req.ID, CSR: csr})
}

func (a *Agent) hello() protocol.Hello {
	hostname, _ := os.Hostname()
	revision := a.revision()
	if a.needsFullSync() {
		// 旧版本保存的已应用状态缺少周期字段：报告 revision 0，请求全量同步
		revision = 0
	}
	return protocol.Hello{
		Type:            "hello",
		ID:              newID(),
		ProtocolVersion: protocol.Version,
		AgentVersion:    version.Version,
		XrayVersion:     a.Xray.Version(),
		Revision:        revision,
		OS:              OSName(),
		Arch:            runtime.GOARCH,
		Hostname:        hostname,

		SelfSignedCertificate: a.SelfSigned,
		Capabilities: []string{
			protocol.CapabilityOutboundsV2,
			protocol.CapabilityIPLimitV2,
			protocol.CapabilityDiagnosticsV2,
		},
	}
}

// needsFullSync 报告已应用的状态是否来自旧版 Agent，需要控制面重新下发全量状态：
//   - 不认识 periodStart（M2 及之前）：所有用户的周期都为 0，无法记账；
//   - 不认识 nodeTraffic（节点流量上限之前）：自升级后 revision 不变，控制面不会主动重发，
//     节点流量上限就不会生效。控制面仍是旧版时每次重连都会收到一次全量状态（配置不变，Xray 不重启）。
func (a *Agent) needsFullSync() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.applied.State == nil {
		return false
	}
	if a.NodeTraffic != nil && a.applied.State.NodeTraffic == nil {
		return true
	}
	for _, u := range a.applied.State.Users {
		if u.PeriodStart == 0 {
			return true
		}
	}
	return false
}

func (a *Agent) status(ctx context.Context) protocol.Status {
	now := a.now()
	snap := a.Metrics.Sample(now)
	st := protocol.Status{
		Type:   "status",
		ID:     newID(),
		At:     now.UnixMilli(),
		CPU:    snap.CPU,
		Memory: protocol.Memory{Total: snap.MemoryTotal, Used: snap.MemoryUsed},
		Load:   snap.Load,
		Net:    protocol.Net{RxBps: snap.RxBps, TxBps: snap.TxBps},
		Uptime: snap.Uptime,
		Xray:   protocol.XrayStatus{Running: a.Xray.Running(), Version: a.Xray.Version()},
	}
	if a.HelperStatus != "" {
		if hs, err := helper.ReadStatus(a.HelperStatus); err == nil {
			st.Helper = hs
		} else if !errors.Is(err, os.ErrNotExist) {
			a.Log.Warn("read helper status", "err", err)
		}
	}
	if a.NodeTraffic != nil {
		st.NodeTraffic, st.NodeTrafficError = a.NodeTraffic.Report()
	}
	if a.Online != nil {
		qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ips, err := a.Online.OnlineIPs(qctx)
		cancel()
		if err != nil {
			a.Log.Warn("query online ips", "err", err)
		} else {
			online := map[string]int{}
			// 只上报期望状态中的用户：控制面按用户 ID 校验，一个异常的 key 会让整条状态被丢弃
			users := a.appliedUsers()
			for email, n := range ips {
				id := xray.UserIDFromEmail(email)
				if _, ok := users[id]; !ok {
					continue
				}
				online[id] += n
			}
			st.OnlineIPs = &online
		}
	}
	if a.ipLimiter != nil {
		if limited := a.ipLimiter.LimitedUsers(now); len(limited) > 0 {
			st.IPLimitedUsers = limited
		}
	}
	return st
}

// applyRevision 应用期望状态，返回 ack 与重试间隔（0 表示不重试）：未能应用时按 RetryInterval 重试；
// 只有 Xray 目标版本下载失败时按 VersionRetryInterval 重试；目标版本无法运行时不重试（见 xray.Manager.Apply）。
func (a *Agent) applyRevision(ctx context.Context, revision int64, state protocol.DesiredState) (protocol.Ack, time.Duration) {
	current := a.revision()
	if a.NodeTraffic != nil {
		a.NodeTraffic.Configure(state.NodeTraffic, a.Now())
	}
	if a.ipLimiter != nil {
		a.ipLimiter.Reconcile(state.Users, a.Now())
	}
	err := a.applyXray(ctx, state)
	var versionErr *xray.VersionError
	if errors.As(err, &versionErr) {
		// 其余部分已在当前版本上生效：照常记为已应用，只报告版本切换失败
		err = nil
	}
	if err != nil {
		a.Log.Error("apply desired state", "revision", revision, "err", err)
		return failedAck(current, "xray", err), a.RetryInterval
	}
	st := applied{Revision: revision, State: &state}
	if err := a.saveApplied(st); err != nil {
		return failedAck(current, "state", err), a.RetryInterval
	}
	a.mu.Lock()
	a.applied = st
	a.mu.Unlock()
	a.syncHelper(state)
	if versionErr != nil {
		a.Log.Warn("applied desired state except xray version", "revision", revision, "err", versionErr)
		var retry time.Duration
		if versionErr.Transient {
			retry = a.VersionRetryInterval
		}
		return failedAck(revision, "xray_version", versionErr), retry
	}
	a.Log.Info("applied desired state", "revision", revision)
	return protocol.Ack{Type: "ack", ID: newID(), Revision: revision, OK: true, Errors: []protocol.AckError{}}, 0
}

// applyXray 是所有 Xray.Apply 的唯一入口：节点超限时停止 Xray（立即断开所有连接，ADR-0007），
// 否则应用 now 时刻实际生效的期望状态（停止后再次应用会重新启动 Xray）。
func (a *Agent) applyXray(ctx context.Context, state protocol.DesiredState) error {
	if a.NodeTraffic != nil && a.NodeTraffic.OverCap() {
		if !a.capped.Swap(true) {
			a.Log.Warn("node traffic cap reached, stopping xray")
			// Xray 的按用户统计随进程一起消失：停止前先记一次账
			if a.Ledger != nil && a.Traffic != nil {
				if err := a.collectUsage(ctx, a.appliedUsers(), a.Now()); err != nil {
					a.Log.Warn("collect usage before stopping xray", "err", err)
				}
			}
		}
		a.Xray.Stop()
		return nil
	}
	if a.capped.Swap(false) {
		a.Log.Info("node traffic below cap, starting xray")
	}
	now := a.Now()
	var cooledDown map[string]bool
	if a.ipLimiter != nil {
		cooledDown = a.ipLimiter.ActiveCooldowns(now)
	}
	return a.Xray.Apply(ctx, EffectiveWithCooldowns(state, now, cooledDown))
}

// nodeTrafficLoop 定时统计节点流量；超限状态变化时通知 worker（断连时同样执行，ADR-0007）
func (a *Agent) nodeTrafficLoop(ctx context.Context) {
	interval := a.NodeTrafficInterval
	if interval == 0 {
		interval = 10 * time.Second
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	lastErr := ""
	for {
		select {
		case <-ctx.Done():
			a.NodeTraffic.Save()
			return
		case <-tick.C:
		}
		err := a.NodeTraffic.Observe(a.Now())
		if msg := errString(err); msg != lastErr {
			if err != nil {
				a.Log.Warn("measure node traffic", "err", err)
			}
			lastErr = msg
		}
		if a.NodeTraffic.OverCap() != a.capped.Load() {
			select {
			case a.capChanged <- struct{}{}:
			default:
			}
		}
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func failedAck(revision int64, item string, err error) protocol.Ack {
	return protocol.Ack{
		Type:     "ack",
		ID:       newID(),
		Revision: revision,
		OK:       false,
		Errors:   []protocol.AckError{{Item: item, Message: err.Error()}},
	}
}

// expiryRecheck 是到期检查的最长间隔：避免长时间的定时器因系统时钟调整而失准
const expiryRecheck = time.Minute

// Effective 返回 now 时刻实际生效的期望状态：去掉已到期的用户。
func Effective(state protocol.DesiredState, now time.Time) protocol.DesiredState {
	return EffectiveWithCooldowns(state, now, nil)
}

// EffectiveWithCooldowns 返回 now 时刻实际生效的期望状态：去掉已到期或处于在线 IP 冷却暂停的用户。
func EffectiveWithCooldowns(state protocol.DesiredState, now time.Time, cooledDown map[string]bool) protocol.DesiredState {
	ms := now.UnixMilli()
	users := make([]protocol.User, 0, len(state.Users))
	for _, u := range state.Users {
		if u.ExpiresAt != nil && ms >= *u.ExpiresAt {
			continue
		}
		if cooledDown[u.ID] {
			continue
		}
		users = append(users, u)
	}
	state.Users = users
	return state
}

// NextExpiry 返回距下一个尚未到期的用户到期还有多久（最长 expiryRecheck）；没有会到期的用户时 ok 为 false。
func NextExpiry(users []protocol.User, now time.Time) (time.Duration, bool) {
	ms := now.UnixMilli()
	var earliest int64
	found := false
	for _, u := range users {
		if u.ExpiresAt == nil || *u.ExpiresAt <= ms {
			continue
		}
		if !found || *u.ExpiresAt < earliest {
			earliest, found = *u.ExpiresAt, true
		}
	}
	if !found {
		return 0, false
	}
	return min(time.Duration(earliest-ms)*time.Millisecond, expiryRecheck), true
}

// ApplyPatch 在期望状态的副本上执行增量操作。
func ApplyPatch(state protocol.DesiredState, ops []protocol.PatchOp) (protocol.DesiredState, error) {
	users := append([]protocol.User(nil), state.Users...)
	for _, op := range ops {
		switch op.Op {
		case "upsert_user":
			if op.User == nil {
				return state, errors.New("upsert_user without user")
			}
			replaced := false
			for i := range users {
				if users[i].ID == op.User.ID {
					users[i] = *op.User
					replaced = true
				}
			}
			if !replaced {
				users = append(users, *op.User)
			}
		case "remove_user":
			out := users[:0]
			for _, u := range users {
				if u.ID != op.UserID {
					out = append(out, u)
				}
			}
			users = out
		default:
			return state, fmt.Errorf("unknown patch op %q", op.Op)
		}
	}
	state.Users = users
	return state, nil
}

func newID() string {
	return fmt.Sprintf("%x%08x", time.Now().UnixNano(), rand.Uint32())
}

// OSName 读取 /etc/os-release 的 PRETTY_NAME，并截断到协议允许的 64 字节上限内。
func OSName() string {
	name := runtime.GOOS
	raw, err := os.ReadFile("/etc/os-release")
	if err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
				name = strings.Trim(v, `"'`)
				break
			}
		}
	}
	return truncateUTF8(name, 64)
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
