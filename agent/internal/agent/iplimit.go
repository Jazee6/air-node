package agent

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const (
	ipLimitCheckInterval = 10 * time.Second
	defaultIPLimitGrace  = 60 * time.Second
	defaultIPLimitCool   = 60 * time.Second
	ipLimitEventThrottle = 10 * time.Minute
)

type ipCooldown struct {
	until     time.Time
	activeIPs int
	limit     int
}

// ipLimiter 在节点本地维护在线 IP 上限的连续超限宽限期与冷却暂停表（ADR-0013）。
// 断连时照常运行；所有状态仅保留在内存中，不落盘，不修改全局用户状态。
type ipLimiter struct {
	mu             sync.Mutex
	violationSince map[string]time.Time
	cooldowns      map[string]ipCooldown
	lastEventAt    map[string]time.Time
}

func newIPLimiter() *ipLimiter {
	return &ipLimiter{
		violationSince: map[string]time.Time{},
		cooldowns:      map[string]ipCooldown{},
		lastEventAt:    map[string]time.Time{},
	}
}

func ipLimitDurations(policy *protocol.IPLimitPolicy) (grace, cooldown time.Duration) {
	grace = defaultIPLimitGrace
	cooldown = defaultIPLimitCool
	if policy != nil {
		if policy.GraceSeconds > 0 {
			grace = time.Duration(policy.GraceSeconds) * time.Second
		}
		if policy.CooldownSeconds > 0 {
			cooldown = time.Duration(policy.CooldownSeconds) * time.Second
		}
	}
	return grace, cooldown
}

// Reconcile 按最新期望状态的用户列表更新本地状态：
//   - 已移除或取消上限（MaxOnlineIPs == nil）的用户立即清除超限计时与冷却暂停；
//   - 调高了上限（新上限高于触发冷却时的上限）的用户立即解除冷却暂停；
//   - 冷却期内未放宽上限的 patch 不会提前解除冷却暂停。
func (l *ipLimiter) Reconcile(users []protocol.User, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.reconcileLocked(users, now)
}

func (l *ipLimiter) reconcileLocked(users []protocol.User, now time.Time) bool {
	changed := l.expireLocked(now)
	byID := make(map[string]protocol.User, len(users))
	for _, u := range users {
		byID[u.ID] = u
	}
	for uid := range l.violationSince {
		u, ok := byID[uid]
		if !ok || u.MaxOnlineIPs == nil {
			delete(l.violationSince, uid)
		}
	}
	for uid, cd := range l.cooldowns {
		u, ok := byID[uid]
		if !ok || u.MaxOnlineIPs == nil || *u.MaxOnlineIPs > cd.limit {
			delete(l.cooldowns, uid)
			delete(l.violationSince, uid)
			changed = true
		}
	}
	return changed
}

// Expire 清理已到期的冷却暂停；有用户到期恢复时返回 true。
func (l *ipLimiter) Expire(now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.expireLocked(now)
}

func (l *ipLimiter) expireLocked(now time.Time) bool {
	changed := false
	for uid, cd := range l.cooldowns {
		if !now.Before(cd.until) {
			delete(l.cooldowns, uid)
			changed = true
		}
	}
	return changed
}

// Evaluate 根据当前各用户的在线 IP 数评估宽限期与冷却状态机。
// 返回冷却集合是否发生变化，以及需要上报给控制面的节流后事件列表。
func (l *ipLimiter) Evaluate(
	users []protocol.User,
	policy *protocol.IPLimitPolicy,
	onlineByUserID map[string]int,
	now time.Time,
) (bool, []protocol.IPLimitEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()

	grace, cooldown := ipLimitDurations(policy)
	changed := l.reconcileLocked(users, now)
	nowMs := now.UnixMilli()
	var events []protocol.IPLimitEvent

	for _, u := range users {
		if u.MaxOnlineIPs == nil || (u.ExpiresAt != nil && nowMs >= *u.ExpiresAt) {
			delete(l.violationSince, u.ID)
			continue
		}
		if _, paused := l.cooldowns[u.ID]; paused {
			continue
		}
		limit := *u.MaxOnlineIPs
		active := onlineByUserID[u.ID]
		if active > limit {
			since, ok := l.violationSince[u.ID]
			if !ok {
				l.violationSince[u.ID] = now
				continue
			}
			if now.Sub(since) >= grace {
				delete(l.violationSince, u.ID)
				l.cooldowns[u.ID] = ipCooldown{
					until:     now.Add(cooldown),
					activeIPs: active,
					limit:     limit,
				}
				changed = true
				if last, sent := l.lastEventAt[u.ID]; !sent || now.Sub(last) >= ipLimitEventThrottle {
					l.lastEventAt[u.ID] = now
					events = append(events, protocol.IPLimitEvent{
						Type:            "ip_limit_event",
						ID:              newID(),
						UserID:          u.ID,
						ActiveIPs:       active,
						Limit:           limit,
						CooldownSeconds: int(cooldown / time.Second),
						At:              nowMs,
					})
				}
			}
		} else {
			delete(l.violationSince, u.ID)
		}
	}

	for uid, at := range l.lastEventAt {
		if now.Sub(at) >= ipLimitEventThrottle {
			delete(l.lastEventAt, uid)
		}
	}

	return changed, events
}

// ActiveCooldowns 返回 now 时刻仍处于冷却暂停的用户 ID 集合。
func (l *ipLimiter) ActiveCooldowns(now time.Time) map[string]bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.cooldowns) == 0 {
		return nil
	}
	out := make(map[string]bool, len(l.cooldowns))
	for uid, cd := range l.cooldowns {
		if cd.until.After(now) {
			out[uid] = true
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// NextExpiry 返回距下一个冷却暂停结束还有多久（最长 expiryRecheck）。
func (l *ipLimiter) NextExpiry(now time.Time) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var earliest time.Time
	found := false
	for _, cd := range l.cooldowns {
		if !cd.until.After(now) {
			return 0, true
		}
		if !found || cd.until.Before(earliest) {
			earliest, found = cd.until, true
		}
	}
	if !found {
		return 0, false
	}
	return min(earliest.Sub(now), expiryRecheck), true
}

// LimitedUsers 返回当前处于冷却暂停中的用户摘要（按 userId 排序），随 status 上报。
func (l *ipLimiter) LimitedUsers(now time.Time) []protocol.IPLimitedUser {
	l.mu.Lock()
	defer l.mu.Unlock()
	var list []protocol.IPLimitedUser
	for uid, cd := range l.cooldowns {
		if !cd.until.After(now) {
			continue
		}
		list = append(list, protocol.IPLimitedUser{
			UserID:    uid,
			Until:     cd.until.UnixMilli(),
			ActiveIPs: cd.activeIPs,
			Limit:     cd.limit,
		})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].UserID < list[j].UserID })
	return list
}

// ipLimitLoop 每 10 秒轮询在线 IP 并本地执行宽限与冷却暂停；断连时照常运行（ADR-0013）。
func (a *Agent) ipLimitLoop(ctx context.Context) {
	interval := a.IPLimitInterval
	if interval == 0 {
		interval = ipLimitCheckInterval
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		a.checkIPLimits(ctx)
	}
}

func (a *Agent) checkIPLimits(ctx context.Context) {
	if a.ipLimiter == nil {
		return
	}
	now := a.Now()
	a.mu.Lock()
	st := a.applied.State
	a.mu.Unlock()
	if st == nil {
		return
	}

	// 节点超限时 Xray 已停止，仅清理到期冷却
	if a.capped.Load() || a.Online == nil {
		if a.ipLimiter.Expire(now) {
			a.notifyIPLimitChanged()
		}
		return
	}

	// 若没有任何用户设置上限且无进行中的冷却，无需额外触发检测
	hasLimited := false
	for _, u := range st.Users {
		if u.MaxOnlineIPs != nil {
			hasLimited = true
			break
		}
	}
	if !hasLimited {
		if a.ipLimiter.Reconcile(st.Users, now) {
			a.notifyIPLimitChanged()
		}
		return
	}

	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	rawIPs, err := a.Online.OnlineIPs(qctx)
	cancel()
	if err != nil {
		a.Log.Warn("query online ips for limit check", "err", err)
		// 查询失败时不清空 violationSince，仅清理已到期的冷却
		if a.ipLimiter.Expire(now) {
			a.notifyIPLimitChanged()
		}
		return
	}

	byUser := make(map[string]int, len(rawIPs))
	for email, count := range rawIPs {
		byUser[xray.UserIDFromEmail(email)] += count
	}
	changed, events := a.ipLimiter.Evaluate(st.Users, st.IPLimit, byUser, now)
	if changed {
		a.notifyIPLimitChanged()
	}
	for _, ev := range events {
		a.Log.Info("user paused due to online ip limit",
			"user", ev.UserID, "active_ips", ev.ActiveIPs, "limit", ev.Limit, "cooldown_s", ev.CooldownSeconds)
		a.trySend(ctx, ev)
	}
}

func (a *Agent) notifyIPLimitChanged() {
	select {
	case a.ipLimitChanged <- struct{}{}:
	default:
	}
}
