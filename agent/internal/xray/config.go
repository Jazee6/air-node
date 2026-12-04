package xray

import (
	"encoding/json"
	"fmt"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// APIListen 是 Xray gRPC API 的监听地址，只绑定回环。
const APIListen = "127.0.0.1:10085"

// privateCIDRs 是路由策略“屏蔽内网”时阻止的目的地址。
var privateCIDRs = []string{
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4",
	"240.0.0.0/4", "::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8",
}

// UserEmail 是用户在 Xray 中的标识，按用户统计流量时用到。
func UserEmail(userID string) string { return userID }

// TestEmail 是入站测试凭据在 Xray 中的标识。
func TestEmail(tag string) string { return "test@" + tag }

type obj = map[string]any

// Render 把期望状态渲染为完整的 Xray 配置（Agent 完全接管 Xray 配置）。
func Render(state protocol.DesiredState) ([]byte, error) {
	inbounds := make([]any, 0, len(state.Inbounds))
	for _, in := range state.Inbounds {
		if in.Protocol != "vless" || in.Security.Type != "reality" || in.Transport.Type != "raw" {
			return nil, fmt.Errorf("inbound %s: unsupported %s/%s/%s", in.Tag, in.Protocol, in.Transport.Type, in.Security.Type)
		}
		clients := make([]any, 0, len(state.Users)+1)
		for _, u := range state.Users {
			clients = append(clients, obj{"id": u.Credential, "email": UserEmail(u.ID), "flow": in.Flow})
		}
		if in.TestCredential != "" {
			clients = append(clients, obj{"id": in.TestCredential, "email": TestEmail(in.Tag), "flow": in.Flow})
		}
		shortIDs := in.Security.ShortIDs
		if shortIDs == nil {
			shortIDs = []string{}
		}
		inbounds = append(inbounds, obj{
			"tag":      in.Tag,
			"port":     in.Port,
			"protocol": "vless",
			"settings": obj{"clients": clients, "decryption": "none"},
			"streamSettings": obj{
				"network":  "raw",
				"security": "reality",
				"realitySettings": obj{
					"target":      in.Security.Target,
					"serverNames": in.Security.ServerNames,
					"privateKey":  in.Security.PrivateKey,
					"shortIds":    shortIDs,
				},
			},
			// 嗅探只用于路由（屏蔽 BT），不改写目的地址
			"sniffing": obj{"enabled": true, "destOverride": []string{"http", "tls", "quic"}, "routeOnly": true},
		})
	}

	// freedom 默认对 vless 等入站屏蔽私网地址；关闭“屏蔽内网”时需显式放行
	var finalRules []any
	if state.Routing.BlockPrivate {
		finalRules = []any{obj{"action": "block", "ip": privateCIDRs}}
	} else {
		finalRules = []any{obj{"action": "allow", "ip": []string{"0.0.0.0/0", "::/0"}}}
	}

	rules := []any{}
	if state.Routing.BlockPrivate {
		rules = append(rules, obj{"ip": privateCIDRs, "outboundTag": "block"})
	}
	if state.Routing.BlockBittorrent {
		rules = append(rules, obj{"protocol": []string{"bittorrent"}, "outboundTag": "block"})
	}

	cfg := obj{
		"log":   obj{"loglevel": "warning"},
		"api":   obj{"tag": "api", "listen": APIListen, "services": []string{"HandlerService", "StatsService"}},
		"stats": obj{},
		"policy": obj{
			"levels": obj{"0": obj{"statsUserUplink": true, "statsUserDownlink": true, "statsUserOnline": true}},
		},
		"inbounds": inbounds,
		"outbounds": []any{
			obj{"tag": "direct", "protocol": "freedom", "settings": obj{"finalRules": finalRules}},
			obj{"tag": "block", "protocol": "blackhole"},
		},
		"routing": obj{"domainStrategy": "AsIs", "rules": rules},
	}
	return json.MarshalIndent(cfg, "", "  ")
}
