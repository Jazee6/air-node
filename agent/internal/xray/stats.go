package xray

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"

	"google.golang.org/protobuf/encoding/protowire"
)

const statsService = "/xray.app.stats.command.StatsService/"

// Traffic 是一段时间内某个用户的流量（字节）。
type Traffic struct {
	Up   int64
	Down int64
}

// StatsAPI 读取按用户统计的流量与在线 IP。
type StatsAPI interface {
	QueryUserTraffic(ctx context.Context, reset bool) (map[string]Traffic, error)
	QueryOnlineIPs(ctx context.Context) (map[string]int, error)
}

// QueryOnlineIPs 经 StatsService.GetUsersStats 读取各用户（按 email）的在线 IP 数；只含有在线 IP 的用户。
// 请求为空消息：include_traffic 与 reset 都为 false——reset 会清零流量计数器，账本将丢失这部分流量。
// 需要 policy 中开启 statsUserOnline。
func (a *API) QueryOnlineIPs(ctx context.Context) (map[string]int, error) {
	resp, err := a.invoke(ctx, statsService+"GetUsersStats", nil)
	if err != nil {
		return nil, fmt.Errorf("get users stats: %w", err)
	}
	return parseUsersStats(resp)
}

// NormalizeOnlineIP 将在线来源 IP 归一化为去重键（ADR-0013）：
//   - IPv4（含 ::ffff:a.b.c.d 映射地址）：按 /32 单个地址唯一标识；
//   - IPv6：按 /64 网络前缀聚合（避免 RFC 4941 隐私扩展导致单设备误计多个 IP）。
func NormalizeOnlineIP(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		// 兼容可能带端口或方括号的格式
		if host, _, splitErr := net.SplitHostPort(s); splitErr == nil {
			addr, err = netip.ParseAddr(host)
		} else if trimmed := strings.TrimPrefix(strings.TrimSuffix(s, "]"), "["); trimmed != s {
			addr, err = netip.ParseAddr(trimmed)
		}
		if err != nil {
			return "", false
		}
	}
	addr = addr.Unmap()
	if addr.Is4() {
		return addr.String(), true
	}
	addr = addr.WithZone("")
	return netip.PrefixFrom(addr, 64).Masked().String(), true
}

// parseOnlineIPEntry 解析 OnlineIPEntry { string ip = 1; int64 last_seen = 2; }，返回来源 IP 字符串。
func parseOnlineIPEntry(b []byte) (string, error) {
	var ip string
	err := eachField(b, func(n protowire.Number, t protowire.Type, v []byte) error {
		if n == 1 && t == protowire.BytesType {
			ip = string(v)
		}
		return nil
	})
	return ip, err
}

// parseUsersStats 解析 GetUsersStatsResponse { repeated UserStat users = 1; }，
// UserStat { string email = 1; repeated OnlineIPEntry ips = 2; TrafficUserStat traffic = 3; }
// （xray-core v26.11.9 app/stats/command/command.proto）。
// 按 IPv4 /32 + IPv6 /64 归一化去重后返回各用户的在线 IP 数。
func parseUsersStats(b []byte) (map[string]int, error) {
	seen := map[string]map[string]struct{}{}
	err := eachField(b, func(num protowire.Number, typ protowire.Type, v []byte) error {
		if num != 1 || typ != protowire.BytesType {
			return nil
		}
		var email string
		var rawIPs []string
		err := eachField(v, func(n protowire.Number, t protowire.Type, f []byte) error {
			switch {
			case n == 1 && t == protowire.BytesType:
				email = string(f)
			case n == 2 && t == protowire.BytesType:
				ip, err := parseOnlineIPEntry(f)
				if err != nil {
					return err
				}
				rawIPs = append(rawIPs, ip)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if email == "" || IsRelayEmail(email) || IsDiagUser(email) {
			return nil
		}
		for _, raw := range rawIPs {
			key, ok := NormalizeOnlineIP(raw)
			if !ok {
				continue
			}
			set := seen[email]
			if set == nil {
				set = map[string]struct{}{}
				seen[email] = set
			}
			set[key] = struct{}{}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]int, len(seen))
	for email, set := range seen {
		if len(set) > 0 {
			out[email] = len(set)
		}
	}
	return out, nil
}

// QueryUserTraffic 经 StatsService.QueryStats("user>>>") 读取各用户的上下行流量，按 email 汇总；
// reset 为 true 时读取后清零（ADR-0005：Agent 自己累加到本地账本）。
func (a *API) QueryUserTraffic(ctx context.Context, reset bool) (map[string]Traffic, error) {
	resp, err := a.invoke(ctx, statsService+"QueryStats", queryStatsRequest("user>>>", reset))
	if err != nil {
		return nil, fmt.Errorf("query stats: %w", err)
	}
	stats, err := parseStats(resp)
	if err != nil {
		return nil, err
	}
	out := map[string]Traffic{}
	for name, value := range stats {
		email, dir, ok := parseUserTrafficName(name)
		if !ok || value == 0 {
			continue
		}
		t := out[email]
		if dir == "uplink" {
			t.Up += value
		} else {
			t.Down += value
		}
		out[email] = t
	}
	return out, nil
}

// parseUserTrafficName 解析 user>>>{email}>>>traffic>>>{uplink|downlink}，忽略中继凭据与诊断账号前缀（ADR-0012 / ADR-0014）。
func parseUserTrafficName(name string) (email, dir string, ok bool) {
	parts := strings.Split(name, ">>>")
	if len(parts) != 4 || parts[0] != "user" || parts[2] != "traffic" || parts[1] == "" || IsRelayEmail(parts[1]) || IsDiagUser(parts[1]) {
		return "", "", false
	}
	if parts[3] != "uplink" && parts[3] != "downlink" {
		return "", "", false
	}
	return parts[1], parts[3], true
}

// queryStatsRequest: QueryStatsRequest { string pattern = 1; bool reset = 2; }
// （xray-core v26.11.9 app/stats/command/command.proto）
func queryStatsRequest(pattern string, reset bool) []byte {
	b := appendString(nil, 1, pattern)
	if reset {
		b = protowire.AppendTag(b, 2, protowire.VarintType)
		b = protowire.AppendVarint(b, 1)
	}
	return b
}

// parseStats 解析 QueryStatsResponse { repeated Stat stat = 1; }，Stat { string name = 1; int64 value = 2; }。
func parseStats(b []byte) (map[string]int64, error) {
	out := map[string]int64{}
	err := eachField(b, func(num protowire.Number, typ protowire.Type, v []byte) error {
		if num != 1 || typ != protowire.BytesType {
			return nil
		}
		var name string
		var value int64
		for len(v) > 0 {
			n, t, l := protowire.ConsumeTag(v)
			if l < 0 {
				return protowire.ParseError(l)
			}
			v = v[l:]
			switch {
			case n == 1 && t == protowire.BytesType:
				s, m := protowire.ConsumeString(v)
				if m < 0 {
					return protowire.ParseError(m)
				}
				name, v = s, v[m:]
			case n == 2 && t == protowire.VarintType:
				x, m := protowire.ConsumeVarint(v)
				if m < 0 {
					return protowire.ParseError(m)
				}
				value, v = int64(x), v[m:]
			default:
				m := protowire.ConsumeFieldValue(n, t, v)
				if m < 0 {
					return protowire.ParseError(m)
				}
				v = v[m:]
			}
		}
		out[name] += value
		return nil
	})
	return out, err
}
