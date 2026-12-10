package xray

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"strings"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	// APIListen 是 Xray gRPC API 的监听地址，只绑定回环。
	APIListen = "127.0.0.1:10085"
	apiPort   = "10085"

	// RelayEmailPrefix 标识受管链式出站注入落地入站的中继凭据，不归属任何用户，统计时忽略（ADR-0012）。
	RelayEmailPrefix = "relay:"

	// DiagInboundTag 是仅监听 127.0.0.1 的内部诊断回环 socks 入站 tag（ADR-0014）。
	DiagInboundTag = "__airnode_diag"
	// DiagUserPrefix 是内部诊断 socks 账号前缀（不含冒号以兼容 URL 凭据解析），统计时忽略。
	DiagUserPrefix = "diag_"

	defaultClientFingerprint = "chrome"
	defaultWireGuardMTU      = 1280
)

// apiLoopbackCIDRs 是本机回环地址；无论是否开启“屏蔽内网”，代理流量都必须被禁止访问
// 本机未认证的 Xray gRPC API。Xray 会把 IPv4 映射的 IPv6（::ffff:x.x.x.x）统一解包为 IPv4，
// 因此由 127.0.0.0/8 覆盖，且不可写入 ::ffff:127.0.0.0/104（geodata 按 IPv4 解析会报掩码超限）。
var apiLoopbackCIDRs = []string{
	"0.0.0.0/8", "127.0.0.0/8", "::/128", "::1/128",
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

// RelayEmail 是中继凭据在 Xray 入站 clients 中的标识，带固定前缀以便统计过滤且不与用户 ID 冲突。
func RelayEmail(id string) string { return RelayEmailPrefix + id }

// IsRelayEmail 判断 email 是否属于受管链式出站的中继凭据。
func IsRelayEmail(email string) bool { return strings.HasPrefix(email, RelayEmailPrefix) }

// DiagUsername 返回内部诊断 socks 入站对应目标出站的认证用户名。
func DiagUsername(token, outboundTag string) string {
	return DiagUserPrefix + token + "_" + outboundTag
}

// IsDiagUser 判断账号是否属于内部诊断探测入站，统计时忽略。
func IsDiagUser(email string) bool { return strings.HasPrefix(email, DiagUserPrefix) }

// DiagProbeConfig 描述仅绑定 127.0.0.1 的内部诊断 socks 入站（每进程随机端口与 128 位凭据，ADR-0014）。
type DiagProbeConfig struct {
	Port     int
	Token    string
	Password string
}

// Address 返回内部诊断回环 socks 监听地址。
func (d *DiagProbeConfig) Address() string {
	return fmt.Sprintf("127.0.0.1:%d", d.Port)
}

// Username 返回指定出站 tag 对应的 SOCKS5 用户名。
func (d *DiagProbeConfig) Username(outboundTag string) string {
	if outboundTag == "" {
		outboundTag = "direct"
	}
	return DiagUsername(d.Token, outboundTag)
}

// NewDiagProbe 分配一个未与 avoid 冲突的回环端口，并生成 128 位随机 Token 与 Password。
func NewDiagProbe(avoid map[int]bool) (*DiagProbeConfig, error) {
	var port int
	for i := 0; i < 16; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, fmt.Errorf("allocate diag probe port: %w", err)
		}
		p := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		if p != 10085 && !avoid[p] {
			port = p
			break
		}
	}
	if port == 0 {
		return nil, fmt.Errorf("failed to allocate free loopback port for diag probe")
	}
	tok := make([]byte, 16)
	pass := make([]byte, 16)
	if _, err := rand.Read(tok); err != nil {
		return nil, err
	}
	if _, err := rand.Read(pass); err != nil {
		return nil, err
	}
	return &DiagProbeConfig{
		Port:     port,
		Token:    hex.EncodeToString(tok),
		Password: hex.EncodeToString(pass),
	}, nil
}

type obj = map[string]any

// Options 是渲染配置时用到的本节点资源。
type Options struct {
	// SelfSignedCert 与 SelfSignedKey 是自签证书的文件路径；有 TLS 入站时必须提供
	SelfSignedCert string
	SelfSignedKey  string
	// AcmeCert 与 AcmeKey 是控制面签发的证书（链）与对应私钥；有入站引用 acme 证书时必须提供
	AcmeCert string
	AcmeKey  string
	// Diag 为非 nil 时渲染内部回环 socks 探测入站，并在第 1 层路由与 finalRules 中与 10085 一并封禁
	Diag *DiagProbeConfig
}

// Render 把期望状态渲染为完整的 Xray 配置（Agent 完全接管 Xray 配置）。
func Render(state protocol.DesiredState, opts Options) ([]byte, error) {
	relaysByInbound := map[string][]protocol.RelayCredential{}
	for _, rc := range state.RelayCredentials {
		relaysByInbound[rc.InboundTag] = append(relaysByInbound[rc.InboundTag], rc)
	}

	inbounds := make([]any, 0, len(state.Inbounds))
	for _, in := range state.Inbounds {
		inbound, err := renderInbound(in, state.Users, relaysByInbound[in.Tag], opts)
		if err != nil {
			return nil, fmt.Errorf("inbound %s: %w", in.Tag, err)
		}
		inbounds = append(inbounds, inbound)
	}

	// 无条件禁止代理流量访问本机未认证的 Xray gRPC API 与内部诊断回环端口（置于 allow 之前，
	// 同时配置在 routing.rules 与 freedom finalRules 以覆盖直接 IP 与 DNS 解析后的回环目标）
	blockedPorts := apiPort
	diagEnabled := opts.Diag != nil && opts.Diag.Port > 0 && opts.Diag.Token != "" && opts.Diag.Password != ""
	if diagEnabled {
		blockedPorts = fmt.Sprintf("%s,%d", apiPort, opts.Diag.Port)
	}
	apiFinalBlock := obj{"action": "block", "ip": apiLoopbackCIDRs, "port": blockedPorts}
	// freedom 默认对 vless 等入站屏蔽私网地址；关闭“屏蔽内网”时需显式放行（API 与诊断端口仍禁止）
	var finalRules []any
	if state.Routing.BlockPrivate {
		finalRules = []any{apiFinalBlock, obj{"action": "block", "ip": privateCIDRs}}
	} else {
		finalRules = []any{apiFinalBlock, obj{"action": "allow", "ip": []string{"0.0.0.0/0", "::/0"}}}
	}

	directOutbound := obj{"tag": "direct", "protocol": "freedom", "settings": obj{"finalRules": finalRules}}
	blockOutbound := obj{"tag": "block", "protocol": "blackhole"}

	knownTags := map[string]bool{"direct": true, "block": true}
	customOutbounds := make([]obj, 0, len(state.Outbounds))
	for _, o := range state.Outbounds {
		if o.Tag == "" || o.Tag == "direct" || o.Tag == "block" || o.Tag == "api" || o.Tag == "__airnode_diag" {
			return nil, fmt.Errorf("outbound %q: reserved or empty tag", o.Tag)
		}
		if knownTags[o.Tag] {
			return nil, fmt.Errorf("outbound %q: duplicate tag", o.Tag)
		}
		rendered, err := renderOutbound(o)
		if err != nil {
			return nil, fmt.Errorf("outbound %s: %w", o.Tag, err)
		}
		knownTags[o.Tag] = true
		customOutbounds = append(customOutbounds, rendered)
	}

	defaultTag := state.DefaultOutbound
	if defaultTag == "" {
		defaultTag = "direct"
	}
	if !knownTags[defaultTag] {
		return nil, fmt.Errorf("default outbound %q not found", defaultTag)
	}

	// 第 5 层：Xray outbounds 数组的第一项作为默认出站
	outbounds := make([]any, 0, 2+len(customOutbounds))
	switch defaultTag {
	case "direct":
		outbounds = append(outbounds, directOutbound, blockOutbound)
		for _, o := range customOutbounds {
			outbounds = append(outbounds, o)
		}
	case "block":
		outbounds = append(outbounds, blockOutbound, directOutbound)
		for _, o := range customOutbounds {
			outbounds = append(outbounds, o)
		}
	default:
		for _, o := range customOutbounds {
			if o["tag"] == defaultTag {
				outbounds = append(outbounds, o)
				break
			}
		}
		outbounds = append(outbounds, directOutbound, blockOutbound)
		for _, o := range customOutbounds {
			if o["tag"] != defaultTag {
				outbounds = append(outbounds, o)
			}
		}
	}

	// 第 1 层：无条件封禁本机 Xray API 与内部诊断回环端口
	rules := []any{
		obj{"ip": apiLoopbackCIDRs, "port": blockedPorts, "outboundTag": "block"},
	}
	// 第 2 层：全局安全开关（屏蔽内网 / BT）
	if state.Routing.BlockPrivate {
		rules = append(rules, obj{"ip": privateCIDRs, "outboundTag": "block"})
	}
	if state.Routing.BlockBittorrent {
		rules = append(rules, obj{"protocol": []string{"bittorrent"}, "outboundTag": "block"})
	}
	// 内部回环诊断入站：按认证用户名分发到指定出站（在用户第 3/4 层规则之前，避免被普通分流劫持）
	if diagEnabled {
		diagTags := make([]string, 0, 1+len(state.Outbounds))
		diagTags = append(diagTags, "direct")
		for _, o := range state.Outbounds {
			diagTags = append(diagTags, o.Tag)
		}
		accounts := make([]any, 0, len(diagTags))
		for _, tag := range diagTags {
			user := opts.Diag.Username(tag)
			accounts = append(accounts, obj{"user": user, "pass": opts.Diag.Password})
			rules = append(rules, obj{
				"inboundTag":  []string{DiagInboundTag},
				"user":        []string{user},
				"outboundTag": tag,
			})
		}
		rules = append(rules, obj{"inboundTag": []string{DiagInboundTag}, "outboundTag": "block"})
		inbounds = append(inbounds, obj{
			"tag":      DiagInboundTag,
			"listen":   "127.0.0.1",
			"port":     opts.Diag.Port,
			"protocol": "socks",
			"settings": obj{
				"auth":      "password",
				"userLevel": 1,
				"accounts":  accounts,
				"udp":       false,
			},
		})
	}
	// 第 3 & 4 层：节点级规则 + 全局自定义规则（控制面已按优先级排序拼接）
	// 节点存在自定义出站且开启屏蔽内网时，同样切为 IPIfNonMatch，防止域名解析到本机回环/私网 IP 绕过第 1/2 层封禁
	domainStrategy := "AsIs"
	if len(state.Outbounds) > 0 && state.Routing.BlockPrivate {
		domainStrategy = "IPIfNonMatch"
	}
	for i, r := range state.RoutingRules {
		if !knownTags[r.OutboundTag] {
			return nil, fmt.Errorf("routing rule %d: unknown outbound %q", i, r.OutboundTag)
		}
		rule := obj{"outboundTag": r.OutboundTag}
		matched := false
		if len(r.Domains) > 0 {
			rule["domain"] = r.Domains
			matched = true
		}
		if len(r.IPs) > 0 {
			rule["ip"] = r.IPs
			domainStrategy = "IPIfNonMatch"
			matched = true
		}
		if r.Ports != "" {
			rule["port"] = r.Ports
			matched = true
		}
		if len(r.Protocols) > 0 {
			rule["protocol"] = r.Protocols
			matched = true
		}
		if len(r.InboundTags) > 0 {
			rule["inboundTag"] = r.InboundTags
			matched = true
		}
		if !matched {
			return nil, fmt.Errorf("routing rule %d: empty match condition", i)
		}
		rules = append(rules, rule)
	}

	cfg := obj{
		"log":   obj{"loglevel": "warning"},
		"api":   obj{"tag": "api", "listen": APIListen, "services": []string{"HandlerService", "StatsService"}},
		"stats": obj{},
		"policy": obj{
			"levels": obj{"0": obj{"statsUserUplink": true, "statsUserDownlink": true, "statsUserOnline": true}},
		},
		"inbounds":  inbounds,
		"outbounds": outbounds,
		"routing":   obj{"domainStrategy": domainStrategy, "rules": rules},
	}
	return json.MarshalIndent(cfg, "", "  ")
}

func renderOutbound(o protocol.DesiredOutbound) (obj, error) {
	switch o.Type {
	case protocol.OutboundWireGuard:
		if o.SecretKey == "" || o.PeerPublicKey == "" || o.Endpoint == "" || len(o.LocalAddresses) == 0 {
			return nil, fmt.Errorf("incomplete wireguard outbound")
		}
		mtu := o.MTU
		if mtu == 0 {
			mtu = defaultWireGuardMTU
		}
		settings := obj{
			"secretKey": o.SecretKey,
			"address":   o.LocalAddresses,
			"peers": []any{obj{
				"publicKey":  o.PeerPublicKey,
				"endpoint":   o.Endpoint,
				"allowedIPs": []string{"0.0.0.0/0", "::/0"},
			}},
			"mtu": mtu,
		}
		if len(o.Reserved) > 0 {
			if len(o.Reserved) != 3 {
				return nil, fmt.Errorf("wireguard reserved must have 3 bytes")
			}
			settings["reserved"] = o.Reserved
		}
		return obj{"tag": o.Tag, "protocol": "wireguard", "settings": settings}, nil

	case protocol.OutboundSocks:
		if o.Address == "" || o.Port < 1 || o.Port > 65535 {
			return nil, fmt.Errorf("invalid socks outbound address/port")
		}
		settings := obj{"address": o.Address, "port": o.Port}
		if o.Username != "" {
			settings["user"] = o.Username
		}
		if o.Password != "" {
			settings["pass"] = o.Password
		}
		return obj{"tag": o.Tag, "protocol": "socks", "settings": settings}, nil

	case protocol.OutboundHTTP:
		if o.Address == "" || o.Port < 1 || o.Port > 65535 {
			return nil, fmt.Errorf("invalid http outbound address/port")
		}
		settings := obj{"address": o.Address, "port": o.Port}
		if o.Username != "" {
			settings["user"] = o.Username
		}
		if o.Password != "" {
			settings["pass"] = o.Password
		}
		out := obj{"tag": o.Tag, "protocol": "http", "settings": settings}
		if o.TLS {
			serverName := o.ServerName
			if serverName == "" {
				serverName = o.Address
			}
			tls := obj{"serverName": serverName}
			if o.PinnedPeerCertSha256 != "" {
				tls["pinnedPeerCertSha256"] = o.PinnedPeerCertSha256
			}
			out["streamSettings"] = obj{
				"security":    "tls",
				"tlsSettings": tls,
			}
		}
		return out, nil

	case protocol.OutboundVless:
		if o.Address == "" || o.Port < 1 || o.Port > 65535 || o.UUID == "" || o.Transport == nil || o.Security == nil {
			return nil, fmt.Errorf("incomplete vless outbound")
		}
		user := obj{"id": o.UUID, "encryption": "none"}
		if o.Flow != "" {
			user["flow"] = o.Flow
		}
		settings := obj{
			"vnext": []any{obj{
				"address": o.Address,
				"port":    o.Port,
				"users":   []any{user},
			}},
		}
		stream, err := renderOutboundVlessStream(*o.Transport, *o.Security)
		if err != nil {
			return nil, err
		}
		return obj{"tag": o.Tag, "protocol": "vless", "settings": settings, "streamSettings": stream}, nil

	case protocol.OutboundHysteria2:
		if o.Address == "" || o.Port < 1 || o.Port > 65535 || o.Auth == "" || o.ServerName == "" {
			return nil, fmt.Errorf("incomplete hysteria2 outbound")
		}
		fp := o.Fingerprint
		if fp == "" {
			fp = defaultClientFingerprint
		}
		tls := obj{
			"serverName":  o.ServerName,
			"fingerprint": fp,
			"alpn":        []string{"h3"},
		}
		if o.PinnedPeerCertSha256 != "" {
			tls["pinnedPeerCertSha256"] = o.PinnedPeerCertSha256
		}
		return obj{
			"tag":      o.Tag,
			"protocol": "hysteria",
			"settings": obj{"version": 2, "address": o.Address, "port": o.Port},
			"streamSettings": obj{
				"network":          "hysteria",
				"security":         "tls",
				"tlsSettings":      tls,
				"hysteriaSettings": obj{"version": 2, "auth": o.Auth},
			},
		}, nil

	default:
		return nil, fmt.Errorf("unsupported outbound type %q", o.Type)
	}
}

func renderOutboundVlessStream(tr protocol.OutboundTransport, sec protocol.OutboundSecurity) (obj, error) {
	stream := obj{}
	switch tr.Type {
	case protocol.TransportRaw:
		stream["network"] = "raw"
	case protocol.TransportXHTTP:
		mode := tr.Mode
		if mode == "" {
			mode = "auto"
		}
		xhttp := obj{"path": tr.Path, "mode": mode}
		if tr.Host != "" {
			xhttp["host"] = tr.Host
		} else if sec.ServerName != "" {
			xhttp["host"] = sec.ServerName
		}
		stream["network"] = "xhttp"
		stream["xhttpSettings"] = xhttp
	case protocol.TransportWS:
		ws := obj{"path": tr.Path}
		if tr.Host != "" {
			ws["host"] = tr.Host
		} else if sec.ServerName != "" {
			ws["host"] = sec.ServerName
		}
		stream["network"] = "ws"
		stream["wsSettings"] = ws
	default:
		return nil, fmt.Errorf("unsupported vless outbound transport %q", tr.Type)
	}

	fp := sec.Fingerprint
	if fp == "" {
		fp = defaultClientFingerprint
	}
	switch sec.Type {
	case protocol.SecurityReality:
		if sec.ServerName == "" || sec.PublicKey == "" {
			return nil, fmt.Errorf("incomplete vless reality security")
		}
		stream["security"] = "reality"
		stream["realitySettings"] = obj{
			"serverName":  sec.ServerName,
			"fingerprint": fp,
			"publicKey":   sec.PublicKey,
			"shortId":     sec.ShortID,
		}
	case protocol.SecurityTLS:
		if sec.ServerName == "" {
			return nil, fmt.Errorf("incomplete vless tls security")
		}
		tls := obj{
			"serverName":  sec.ServerName,
			"fingerprint": fp,
		}
		if len(sec.ALPN) > 0 {
			tls["alpn"] = sec.ALPN
		}
		if sec.PinnedPeerCertSha256 != "" {
			tls["pinnedPeerCertSha256"] = sec.PinnedPeerCertSha256
		}
		stream["security"] = "tls"
		stream["tlsSettings"] = tls
	default:
		return nil, fmt.Errorf("unsupported vless outbound security %q", sec.Type)
	}
	return stream, nil
}

func renderInbound(in protocol.Inbound, users []protocol.User, relays []protocol.RelayCredential, opts Options) (obj, error) {
	stream, err := renderStream(in, opts)
	if err != nil {
		return nil, err
	}
	out := obj{
		"tag":            in.Tag,
		"port":           in.Port,
		"streamSettings": stream,
		// 嗅探只用于路由（屏蔽 BT 与协议匹配），不改写目的地址
		"sniffing": obj{"enabled": true, "destOverride": []string{"http", "tls", "quic"}, "routeOnly": true},
	}
	clients := make([]any, 0, len(users)+len(relays))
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
		for _, rc := range relays {
			c := obj{"id": rc.Credential, "email": RelayEmail(rc.ID)}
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
		for _, rc := range relays {
			clients = append(clients, obj{"auth": rc.Credential, "email": RelayEmail(rc.ID)})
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
