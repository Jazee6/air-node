package xray

import (
	"encoding/json"
	"fmt"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	// APIListen 是 Xray gRPC API 的监听地址，只绑定回环。
	APIListen = "127.0.0.1:10085"
	apiPort   = "10085"
)

// apiLoopbackCIDRs 是本机回环地址；无论是否开启“屏蔽内网”，代理流量都必须被禁止访问
// 本机未认证的 Xray gRPC API。Xray 会把 IPv4 映射的 IPv6（::ffff:x.x.x.x）统一解包为 IPv4，
// 因此由 127.0.0.0/8 覆盖，且不可写入 ::ffff:127.0.0.0/104（geodata 按 IPv4 解析会报掩码超限）。
var apiLoopbackCIDRs = []string{
	"127.0.0.0/8", "::1/128",
}

// privateCIDRs 是路由策略“屏蔽内网”时阻止的目的地址。
// 同上不写 ::ffff:0:0/96（Xray 已将 IPv4 映射地址解包为 IPv4 并由 IPv4 CIDR 匹配）。
var privateCIDRs = []string{
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4",
	"240.0.0.0/4", "::/128", "::1/128", "64:ff9b::/96", "fc00::/7",
	"fe80::/10", "fec0::/10", "ff00::/8",
}

// UserEmail 是用户在 Xray 中的标识，按用户统计流量时用到。
func UserEmail(userID string) string { return userID }

// UserIDFromEmail 是 UserEmail 的逆运算。
func UserIDFromEmail(email string) string { return email }

type obj = map[string]any

// Options 是渲染配置时用到的本节点资源。
type Options struct {
	// SelfSignedCert 与 SelfSignedKey 是自签证书的文件路径；有 TLS 入站时必须提供
	SelfSignedCert string
	SelfSignedKey  string
	// AcmeCert 与 AcmeKey 是控制面签发的证书（链）与对应私钥；有入站引用 acme 证书时必须提供
	AcmeCert string
	AcmeKey  string
}

// Render 把期望状态渲染为完整的 Xray 配置（Agent 完全接管 Xray 配置）。
func Render(state protocol.DesiredState, opts Options) ([]byte, error) {
	inbounds := make([]any, 0, len(state.Inbounds))
	for _, in := range state.Inbounds {
		inbound, err := renderInbound(in, state.Users, opts)
		if err != nil {
			return nil, fmt.Errorf("inbound %s: %w", in.Tag, err)
		}
		inbounds = append(inbounds, inbound)
	}

	// 无条件禁止代理流量访问本机未认证的 Xray gRPC API（置于 allow 之前，
	// 同时配置在 routing.rules 与 freedom finalRules 以覆盖直接 IP 与 DNS 解析后的回环目标）
	apiFinalBlock := obj{"action": "block", "ip": apiLoopbackCIDRs, "port": apiPort}
	// freedom 默认对 vless 等入站屏蔽私网地址；关闭“屏蔽内网”时需显式放行（API 端口仍禁止）
	var finalRules []any
	if state.Routing.BlockPrivate {
		finalRules = []any{apiFinalBlock, obj{"action": "block", "ip": privateCIDRs}}
	} else {
		finalRules = []any{apiFinalBlock, obj{"action": "allow", "ip": []string{"0.0.0.0/0", "::/0"}}}
	}

	rules := []any{
		obj{"ip": apiLoopbackCIDRs, "port": apiPort, "outboundTag": "block"},
	}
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

func renderInbound(in protocol.Inbound, users []protocol.User, opts Options) (obj, error) {
	stream, err := renderStream(in, opts)
	if err != nil {
		return nil, err
	}
	out := obj{
		"tag":            in.Tag,
		"port":           in.Port,
		"streamSettings": stream,
		// 嗅探只用于路由（屏蔽 BT），不改写目的地址
		"sniffing": obj{"enabled": true, "destOverride": []string{"http", "tls", "quic"}, "routeOnly": true},
	}
	clients := make([]any, 0, len(users))
	switch in.Protocol {
	case protocol.ProtocolVless:
		for _, u := range users {
			c := obj{"id": u.Credential, "email": UserEmail(u.ID)}
			// flow 只用于 raw 传输（Vision）；XHTTP 与 WS 上必须为空
			if in.Flow != "" {
				c["flow"] = in.Flow
			}
			clients = append(clients, c)
		}
		out["protocol"] = "vless"
		out["settings"] = obj{"clients": clients, "decryption": "none"}
	case protocol.ProtocolHysteria2:
		// 代理凭据即 Hysteria2 的认证密码（GLOSSARY：代理凭据）
		for _, u := range users {
			clients = append(clients, obj{"auth": u.Credential, "email": UserEmail(u.ID)})
		}
		out["protocol"] = "hysteria"
		out["settings"] = obj{"version": 2, "clients": clients}
	default:
		return nil, fmt.Errorf("unsupported protocol %q", in.Protocol)
	}
	return out, nil
}

// renderStream 渲染传输层与安全层；只接受控制面会下发的组合
func renderStream(in protocol.Inbound, opts Options) (obj, error) {
	combo := in.Protocol + "/" + in.Transport.Type + "/" + in.Security.Type
	switch combo {
	case "vless/raw/reality":
		shortIDs := in.Security.ShortIDs
		if shortIDs == nil {
			shortIDs = []string{}
		}
		return obj{
			"network":  "raw",
			"security": "reality",
			"realitySettings": obj{
				"target":      in.Security.Target,
				"serverNames": in.Security.ServerNames,
				"privateKey":  in.Security.PrivateKey,
				"shortIds":    shortIDs,
			},
		}, nil
	case "vless/xhttp/tls":
		tls, err := tlsSettings(in.Security, opts, []string{"h2", "http/1.1"})
		if err != nil {
			return nil, err
		}
		return obj{
			"network":       "xhttp",
			"security":      "tls",
			"tlsSettings":   tls,
			"xhttpSettings": obj{"path": in.Transport.Path, "mode": "auto"},
		}, nil
	case "vless/ws/tls":
		tls, err := tlsSettings(in.Security, opts, []string{"http/1.1"})
		if err != nil {
			return nil, err
		}
		return obj{
			"network":     "ws",
			"security":    "tls",
			"tlsSettings": tls,
			"wsSettings":  obj{"path": in.Transport.Path},
		}, nil
	case "hysteria2/hysteria/tls":
		tls, err := tlsSettings(in.Security, opts, []string{"h3"})
		if err != nil {
			return nil, err
		}
		return obj{
			"network":          "hysteria",
			"security":         "tls",
			"tlsSettings":      tls,
			"hysteriaSettings": obj{"version": 2},
		}, nil
	}
	return nil, fmt.Errorf("unsupported %s", combo)
}

func tlsSettings(sec protocol.Security, opts Options, alpn []string) (obj, error) {
	if sec.Certificate == nil {
		return nil, fmt.Errorf("tls without certificate")
	}
	var cert, key string
	switch sec.Certificate.Source {
	case protocol.CertSelfSigned:
		cert, key = opts.SelfSignedCert, opts.SelfSignedKey
	case protocol.CertACME:
		cert, key = opts.AcmeCert, opts.AcmeKey
	default:
		return nil, fmt.Errorf("unsupported certificate source %q", sec.Certificate.Source)
	}
	if cert == "" || key == "" {
		return nil, fmt.Errorf("%s certificate is not available", sec.Certificate.Source)
	}
	return obj{
		"alpn":         alpn,
		"certificates": []any{obj{"certificateFile": cert, "keyFile": key}},
	}, nil
}
