package agent

import (
	"context"
	"time"

	"github.com/Jazee6/air-node/agent/internal/ledger"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const (
	// usageInterval 是读取 Xray 按用户统计流量的间隔（ADR-0005）
	usageInterval = 10 * time.Second
	// hourlyFlush 是无条件落库的间隔
	hourlyFlush = time.Hour
	// maxFlushEntries 是单条 usage_flush 消息携带的最多条目数
	maxFlushEntries = 1000
	// removedUserRetention 是已移除用户在已全部确认后的本地账本保留时长（超过最长月度周期，避免短时禁用再启用后累计值回退）
	removedUserRetention = 35 * 24 * time.Hour
)

// TrafficSource 读取并清零自上次读取以来各用户的流量。
type TrafficSource interface {
	UserTraffic(ctx context.Context) (map[string]xray.Traffic, error)
}

// OnlineSource 读取各用户（按 email）的在线 IP 数。
type OnlineSource interface {
	OnlineIPs(ctx context.Context) (map[string]int, error)
}

// usageEvent 由连接会话转交给记账循环：重新连上控制面、收到落库回执，或被请求实时增量。
type usageEvent struct {
	connected bool
	ack       *protocol.UsageFlushAck
	live      *protocol.RequestLiveUsage
}

// planFlushes 决定哪些计数器需要落库，按原因分组（architecture §7.2）：
//   - hourly：距上次整点落库满一小时，所有未确认的计数器；
//   - period_end：用户的周期已切换，旧周期还有未发送的流量；
//   - threshold：当前周期未发送的增量达到控制面下发的落库阈值。
//
// sent 是本次连接中已发送（可能尚未回执）的累计值，避免每 10 秒重复发送同一批增量。
func planFlushes(entries []ledger.Entry, users map[string]protocol.User, sent map[ledger.Key]int64, hourly bool) map[string][]ledger.Entry {
	plan := map[string][]ledger.Entry{}
	for _, e := range entries {
		if e.Unconfirmed() == 0 {
			continue
		}
		if hourly {
			plan[protocol.FlushHourly] = append(plan[protocol.FlushHourly], e)
			continue
		}
		pending := e.Total() - max(e.AckUp+e.AckDown, sent[e.Key])
		if pending <= 0 {
			continue
		}
		u, ok := users[e.UserID]
		switch {
		case ok && u.PeriodStart != 0 && u.PeriodStart != e.PeriodStart:
			plan[protocol.FlushPeriodEnd] = append(plan[protocol.FlushPeriodEnd], e)
		case ok && u.PeriodStart == e.PeriodStart && u.FlushThreshold != nil && pending >= *u.FlushThreshold:
			plan[protocol.FlushThreshold] = append(plan[protocol.FlushThreshold], e)
		}
	}
	return plan
}

// usageLoop 每 10 秒把 Xray 的流量累加进本地账本，并按需落库；断连时照常记账（ADR-0004）。
func (a *Agent) usageLoop(ctx context.Context) {
	if a.Ledger == nil || a.Traffic == nil {
		return
	}
	interval := a.UsageInterval
	if interval == 0 {
		interval = usageInterval
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	lastHourly := a.Now()
	sent := map[ledger.Key]int64{}
	for {
		select {
		case <-ctx.Done():
			// 优雅退出前做一次最终流量采集（Xray 此时仍运行），避免重启/升级丢失最多 10 秒用量
			if !a.capped.Load() {
				finalCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = a.collectUsage(finalCtx, a.appliedUsers(), a.Now())
				cancel()
			}
			return
		case ev := <-a.usageEvents:
			switch {
			case ev.connected:
				// 重连后补报全部未确认的累计值（重发是幂等的）
				clear(sent)
				entries, err := a.Ledger.Entries()
				if err != nil {
					a.Log.Error("read ledger on reconnect", "err", err)
					continue
				}
				var pending []ledger.Entry
				for _, e := range entries {
					if e.Unconfirmed() > 0 {
						pending = append(pending, e)
					}
				}
				a.sendFlush(ctx, protocol.FlushReconnect, pending, sent)
			case ev.ack != nil:
				confirmed := make([]ledger.Confirmed, 0, len(ev.ack.Entries))
				for _, e := range ev.ack.Entries {
					confirmed = append(confirmed, ledger.Confirmed{
						Key: ledger.Key{UserID: e.UserID, PeriodStart: e.PeriodStart},
						Up:  e.RawUp, Down: e.RawDown,
					})
				}
				if err := a.Ledger.Confirm(ev.ack.LedgerEpoch, confirmed); err != nil {
					a.Log.Error("confirm usage", "err", err)
				}
			case ev.live != nil:
				// 与 10 秒采集在同一个循环中串行执行：先采集一次，回复的增量包含最近 10 秒内的流量
				if err := a.collectUsage(ctx, a.appliedUsers(), a.Now()); err != nil {
					a.Log.Warn("collect usage", "err", err)
				}
				a.trySend(ctx, a.liveUsage(ev.live))
			}
		case <-tick.C:
			now := a.Now()
			users := a.appliedUsers()
			// 节点超限时 Xray 已停止，没有可读的统计（停止前已记过账）
			if !a.capped.Load() {
				if err := a.collectUsage(ctx, users, now); err != nil {
					a.Log.Warn("collect usage", "err", err)
				}
			}
			hourly := now.Sub(lastHourly) >= hourlyFlush
			if hourly {
				lastHourly = now
			}
			entries, err := a.Ledger.Entries()
			if err != nil {
				a.Log.Error("read ledger", "err", err)
				continue
			}
			for reason, list := range planFlushes(entries, users, sent, hourly) {
				a.sendFlush(ctx, reason, list, sent)
			}
			if hourly {
				var pruneErr error
				if a.hasAppliedState() {
					active := make(map[string]bool, len(users))
					for id := range users {
						active[id] = true
					}
					pruneErr = a.Ledger.PruneStale(active, now.Add(-removedUserRetention))
				} else {
					pruneErr = a.Ledger.Prune()
				}
				if pruneErr != nil {
					a.Log.Warn("prune ledger", "err", pruneErr)
				}
			}
		}
	}
}

// liveUsage 返回所请求用户尚未被确认的原始增量（各周期分别列出）
func (a *Agent) liveUsage(req *protocol.RequestLiveUsage) protocol.LiveUsage {
	msg := protocol.LiveUsage{Type: "live_usage", ID: newID(), RequestID: req.ID, Entries: []protocol.UsageEntry{}}
	want := make(map[string]bool, len(req.UserIDs))
	for _, id := range req.UserIDs {
		want[id] = true
	}
	entries, err := a.Ledger.Entries()
	if err != nil {
		a.Log.Error("read ledger", "err", err)
		return msg
	}
	for _, e := range entries {
		up, down := max(0, e.Up-e.AckUp), max(0, e.Down-e.AckDown)
		if !want[e.UserID] || up+down == 0 || len(msg.Entries) >= maxFlushEntries {
			continue
		}
		msg.Entries = append(msg.Entries, protocol.UsageEntry{
			UserID: e.UserID, PeriodStart: e.PeriodStart, RawUp: up, RawDown: down,
		})
	}
	return msg
}

// hasAppliedState 报告是否已应用过期望状态（首次同步前不按空集合清理已移除用户）。
func (a *Agent) hasAppliedState() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.applied.State != nil
}

// appliedUsers 返回已应用期望状态中的全部用户（含已在本地到期的用户：其周期仍有效）。
func (a *Agent) appliedUsers() map[string]protocol.User {
	a.mu.Lock()
	defer a.mu.Unlock()
	users := map[string]protocol.User{}
	if a.applied.State != nil {
		for _, u := range a.applied.State.Users {
			users[u.ID] = u
		}
	}
	return users
}

// collectUsage 读取（并清零）Xray 的流量，在同一步写入账本
func (a *Agent) collectUsage(ctx context.Context, users map[string]protocol.User, now time.Time) error {
	traffic, err := a.Traffic.UserTraffic(ctx)
	if err != nil {
		return err
	}
	periods := make(map[string]int64, len(users))
	for id, u := range users {
		periods[id] = u.PeriodStart
	}
	deltas := make([]ledger.Delta, 0, len(traffic))
	for email, t := range traffic {
		deltas = append(deltas, ledger.Delta{UserID: xray.UserIDFromEmail(email), Up: t.Up, Down: t.Down})
	}
	unknown, err := a.Ledger.Add(periods, deltas, now)
	if len(unknown) > 0 {
		a.Log.Warn("dropped traffic of unknown users", "users", unknown)
	}
	return err
}

// sendFlush 分批发送落库请求；发送成功的累计值记入 sent
func (a *Agent) sendFlush(ctx context.Context, reason string, list []ledger.Entry, sent map[ledger.Key]int64) {
	for len(list) > 0 {
		n := min(len(list), maxFlushEntries)
		batch := list[:n]
		list = list[n:]
		msg := protocol.UsageFlush{
			Type:        "usage_flush",
			ID:          newID(),
			LedgerEpoch: a.Ledger.Epoch(),
			Reason:      reason,
			Entries:     make([]protocol.UsageEntry, 0, n),
		}
		for _, e := range batch {
			msg.Entries = append(msg.Entries, protocol.UsageEntry{
				UserID: e.UserID, PeriodStart: e.PeriodStart, RawUp: e.Up, RawDown: e.Down,
			})
		}
		if !a.trySend(ctx, msg) {
			return
		}
		for _, e := range batch {
			sent[e.Key] = e.Total()
		}
	}
}
