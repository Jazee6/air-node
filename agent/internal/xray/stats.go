package xray

import (
	"context"
	"fmt"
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

// parseUsersStats 解析 GetUsersStatsResponse { repeated UserStat users = 1; }，
// UserStat { string email = 1; repeated OnlineIPEntry ips = 2; TrafficUserStat traffic = 3; }
// （xray-core v26.11.9 app/stats/command/command.proto）
func parseUsersStats(b []byte) (map[string]int, error) {
	out := map[string]int{}
	err := eachField(b, func(num protowire.Number, typ protowire.Type, v []byte) error {
		if num != 1 || typ != protowire.BytesType {
			return nil
		}
		var email string
		ips := 0
		err := eachField(v, func(n protowire.Number, t protowire.Type, f []byte) error {
			switch {
			case n == 1 && t == protowire.BytesType:
				email = string(f)
			case n == 2 && t == protowire.BytesType:
				ips++
			}
			return nil
		})
		if err != nil {
			return err
		}
		if email != "" && !IsRelayEmail(email) && ips > 0 {
			out[email] += ips
		}
		return nil
	})
	return out, err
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

// parseUserTrafficName 解析 user>>>{email}>>>traffic>>>{uplink|downlink}，忽略中继凭据前缀（ADR-0012）。
func parseUserTrafficName(name string) (email, dir string, ok bool) {
	parts := strings.Split(name, ">>>")
	if len(parts) != 4 || parts[0] != "user" || parts[2] != "traffic" || parts[1] == "" || IsRelayEmail(parts[1]) {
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
