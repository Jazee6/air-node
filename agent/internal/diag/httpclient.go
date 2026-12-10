package diag

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var (
	// ErrSSRFBlocked 表示探测目标或重定向解析到私网、回环、链路本地或保留地址段。
	ErrSSRFBlocked = errors.New("ssrf blocked: target is private, loopback or reserved")
	// ErrNonHTTPSRedirect 表示重定向目标不是 HTTPS。
	ErrNonHTTPSRedirect = errors.New("redirect to non-https url is forbidden")
)

var forbiddenPrefixes = mustParsePrefixes(
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"224.0.0.0/4",
	"240.0.0.0/4",
	"::/128",
	"::1/128",
	"64:ff9b::/96",
	"fc00::/7",
	"fe80::/10",
	"fec0::/10",
	"ff00::/8",
)

func mustParsePrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		out = append(out, netip.MustParsePrefix(c))
	}
	return out
}

// IsForbiddenIP 判断 IP 是否属于私网、回环、链路本地、多播或保留地址段。
func IsForbiddenIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return true
	}
	ip = ip.Unmap().WithZone("")
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, p := range forbiddenPrefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// Resolver 抽象域名解析，便于单测替换。
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// ProxyEndpoint 描述内部回环 SOCKS5 探测代理（用于按指定自定义出站探测）。
type ProxyEndpoint struct {
	Address  string // 例如 127.0.0.1:45678
	Username string
	Password string
}

// SafeDialer 在建立外联前先解析域名并拒绝任何私网/回环/保留 IP，防止 DNS 重绑定与 SSRF（ADR-0014）。
type SafeDialer struct {
	Dialer   *net.Dialer
	Resolver Resolver
}

func (d *SafeDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	dialer := d.Dialer
	if dialer == nil {
		dialer = &net.Dialer{Timeout: 5 * time.Second}
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if IsForbiddenIP(ip) {
			return nil, fmt.Errorf("%w: %s", ErrSSRFBlocked, ip)
		}
		return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
	}
	res := d.Resolver
	if res == nil {
		res = net.DefaultResolver
	}
	ips, err := res.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("no ip found for %s", host)
	}
	// 所有解析出的地址均不得落在私网或保留段
	for _, ip := range ips {
		if IsForbiddenIP(ip) {
			return nil, fmt.Errorf("%w: %s -> %s", ErrSSRFBlocked, host, ip)
		}
	}
	var lastErr error
	for _, ip := range ips {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

// ClientOptions 控制诊断 HTTP 客户端的行为；AllowLoopbackForTest 仅用于单元测试本地 httptest.Server。
type ClientOptions struct {
	Proxy                *ProxyEndpoint
	Timeout              time.Duration
	Resolver             Resolver
	AllowLoopbackForTest bool
}

// NewHTTPClient 构造受反 SSRF 与仅 HTTPS 重定向保护的诊断 HTTP 客户端。
func NewHTTPClient(opts ClientOptions) *http.Client {
	tr := &http.Transport{
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          4,
		IdleConnTimeout:       15 * time.Second,
		TLSHandshakeTimeout:   6 * time.Second,
		ResponseHeaderTimeout: 8 * time.Second,
		DisableKeepAlives:     false,
	}
	if opts.Proxy != nil {
		// 使用 socks5h 让目标域名经 Xray 指定自定义出站解析，同时校验目标非私网字面量
		proxyURL := &url.URL{
			Scheme: "socks5h",
			User:   url.UserPassword(opts.Proxy.Username, opts.Proxy.Password),
			Host:   opts.Proxy.Address,
		}
		tr.Proxy = http.ProxyURL(proxyURL)
	} else if !opts.AllowLoopbackForTest {
		sd := &SafeDialer{
			Dialer:   &net.Dialer{Timeout: 6 * time.Second},
			Resolver: opts.Resolver,
		}
		tr.DialContext = sd.DialContext
	} else {
		tr.DialContext = (&net.Dialer{Timeout: 6 * time.Second}).DialContext
	}

	return &http.Client{
		Transport: tr,
		Timeout:   opts.Timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if !opts.AllowLoopbackForTest {
				if !strings.EqualFold(req.URL.Scheme, "https") {
					return fmt.Errorf("%w: %s", ErrNonHTTPSRedirect, req.URL.Scheme)
				}
				host := req.URL.Hostname()
				if ip, err := netip.ParseAddr(host); err == nil && IsForbiddenIP(ip) {
					return fmt.Errorf("%w: %s", ErrSSRFBlocked, ip)
				}
				if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
					return fmt.Errorf("%w: %s", ErrSSRFBlocked, host)
				}
				// 经自定义出站代理探测时禁止跨主域重定向，避免远端通过重定向诱导代理访问内网或未预期目标
				if opts.Proxy != nil && len(via) > 0 && !sameParentDomain(via[0].URL.Hostname(), host) {
					return fmt.Errorf("%w: cross-origin redirect to %s", ErrSSRFBlocked, host)
				}
			}
			return nil
		},
	}
}

func sameParentDomain(a, b string) bool {
	a = strings.TrimSuffix(strings.ToLower(a), ".")
	b = strings.TrimSuffix(strings.ToLower(b), ".")
	if a == "" || b == "" {
		return false
	}
	if a == b {
		return true
	}
	ap := strings.Split(a, ".")
	bp := strings.Split(b, ".")
	if len(ap) < 2 || len(bp) < 2 {
		return false
	}
	return ap[len(ap)-1] == bp[len(bp)-1] && ap[len(ap)-2] == bp[len(bp)-2]
}

// validateTargetURL 在发包前检查目标 URL 的协议与主机（防止非 HTTPS 或回环字面量）。
func validateTargetURL(rawURL string, allowLoopback bool) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	if allowLoopback {
		return nil
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return fmt.Errorf("%w: %s", ErrNonHTTPSRedirect, u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return errors.New("empty host")
	}
	if ip, err := netip.ParseAddr(host); err == nil && IsForbiddenIP(ip) {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, ip)
	}
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, host)
	}
	if port := u.Port(); port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return fmt.Errorf("invalid port %q", port)
		}
	}
	return nil
}
