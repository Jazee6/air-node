package diag

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	// DefaultPingTarget 是出站连通性与延迟探测的默认公开目标。
	DefaultPingTarget = "https://www.gstatic.com/generate_204"
	// DefaultTraceTarget 用于获取可见出口 IP 与国家码。
	DefaultTraceTarget = "https://cloudflare.com/cdn-cgi/trace"
	// DefaultSpeedtestDownURL 与 DefaultSpeedtestUpURL 是 Cloudflare 公开测速端点。
	DefaultSpeedtestDownURL = "https://speed.cloudflare.com/__down?bytes=%d"
	DefaultSpeedtestUpURL   = "https://speed.cloudflare.com/__up"

	// 受控测速硬限（ADR-0014）
	MaxSpeedtestDuration      = 15 * time.Second
	MaxSpeedtestTotalBytes    = 100 * 1024 * 1024 // 100 MiB
	MaxSpeedtestDownloadBytes = 75 * 1024 * 1024  // 75 MiB
	MaxSpeedtestUploadBytes   = 25 * 1024 * 1024  // 25 MiB
	MinSpeedtestRemaining     = 200 * 1024 * 1024 // 距节点流量上限余量 < 200 MiB 拒绝测速

	// 流媒体单项探测超时与并发上限
	StreamingItemTimeout   = 8 * time.Second
	StreamingMaxConcurrent = 4
	maxProbeBodyBytes      = 256 * 1024

	probeUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

var (
	ErrNodeOverCap             = errors.New("node_over_cap")
	ErrNodeTrafficInsufficient = errors.New("node_traffic_insufficient")
)

// ProbeTargets 允许测试替换预设公开探测 URL。
type ProbeTargets struct {
	PingURL           string
	TraceURL          string
	SpeedtestDownURL  string // 支持 %d 字节数占位符，或直接为完整 URL
	SpeedtestUpURL    string
	NetflixOrigURL    string
	NetflixNonOrigURL string
	DisneyURL         string
	YouTubeURL        string
	OpenAITraceURL    string
	ClaudeTraceURL    string
	ClaudeLoginURL    string
	TikTokURL         string
	GeminiURL         string
}

func (t ProbeTargets) withDefaults() ProbeTargets {
	if t.PingURL == "" {
		t.PingURL = DefaultPingTarget
	}
	if t.TraceURL == "" {
		t.TraceURL = DefaultTraceTarget
	}
	if t.SpeedtestDownURL == "" {
		t.SpeedtestDownURL = DefaultSpeedtestDownURL
	}
	if t.SpeedtestUpURL == "" {
		t.SpeedtestUpURL = DefaultSpeedtestUpURL
	}
	if t.NetflixOrigURL == "" {
		t.NetflixOrigURL = "https://www.netflix.com/title/80018499"
	}
	if t.NetflixNonOrigURL == "" {
		t.NetflixNonOrigURL = "https://www.netflix.com/title/70143836"
	}
	if t.DisneyURL == "" {
		t.DisneyURL = "https://www.disneyplus.com/"
	}
	if t.YouTubeURL == "" {
		t.YouTubeURL = "https://www.youtube.com/premium"
	}
	if t.OpenAITraceURL == "" {
		t.OpenAITraceURL = "https://chatgpt.com/cdn-cgi/trace"
	}
	if t.ClaudeTraceURL == "" {
		t.ClaudeTraceURL = "https://claude.ai/cdn-cgi/trace"
	}
	if t.ClaudeLoginURL == "" {
		t.ClaudeLoginURL = "https://claude.ai/login"
	}
	if t.TikTokURL == "" {
		t.TikTokURL = "https://www.tiktok.com/"
	}
	if t.GeminiURL == "" {
		t.GeminiURL = "https://gemini.google.com/"
	}
	return t
}

// SpeedtestLimits 允许测试缩短上限以快速验证硬限逻辑。
type SpeedtestLimits struct {
	MaxDuration      time.Duration
	MaxTotalBytes    int64
	MaxDownloadBytes int64
	MaxUploadBytes   int64
	MinRemaining     int64
}

func (l SpeedtestLimits) withDefaults() SpeedtestLimits {
	if l.MaxDuration <= 0 {
		l.MaxDuration = MaxSpeedtestDuration
	}
	if l.MaxTotalBytes <= 0 {
		l.MaxTotalBytes = MaxSpeedtestTotalBytes
	}
	if l.MaxDownloadBytes <= 0 {
		l.MaxDownloadBytes = MaxSpeedtestDownloadBytes
	}
	if l.MaxUploadBytes <= 0 {
		l.MaxUploadBytes = MaxSpeedtestUploadBytes
	}
	if l.MinRemaining <= 0 {
		l.MinRemaining = MinSpeedtestRemaining
	}
	if l.MaxDownloadBytes > l.MaxTotalBytes {
		l.MaxDownloadBytes = l.MaxTotalBytes
	}
	if l.MaxUploadBytes > l.MaxTotalBytes {
		l.MaxUploadBytes = l.MaxTotalBytes
	}
	return l
}

// SelfCheckInput 汇总节点运行自检所需的只读本地信息（不含任何私钥/凭据）。
type SelfCheckInput struct {
	Now           time.Time
	SentAt        *int64
	XrayRunning   bool
	XrayVersion   *string
	State         *protocol.DesiredState
	SelfSignedPEM string
	ACMEPEM       string
	Helper        *protocol.HelperStatus
	Traffic       *nodetraffic.Snapshot
}

// RunSelfCheck 执行纯 Go 节点运行自检：配置摘要、端口监听探测、证书信息、helper 与流量状态、时钟偏差。
func RunSelfCheck(in SelfCheckInput) protocol.SelfCheckDiagnosticData {
	now := in.Now
	if now.IsZero() {
		now = time.Now()
	}
	summary := protocol.SelfCheckConfigSummary{
		DefaultOutbound: "direct",
		DomainStrategy:  "AsIs",
	}
	var inbounds []protocol.SelfCheckInbound
	if in.State != nil {
		st := in.State
		summary.InboundsCount = len(st.Inbounds)
		summary.OutboundsCount = len(st.Outbounds)
		summary.RoutingRulesCount = len(st.RoutingRules)
		summary.UsersCount = len(st.Users)
		summary.RelayCredentialsCount = len(st.RelayCredentials)
		if st.DefaultOutbound != "" {
			summary.DefaultOutbound = st.DefaultOutbound
		}
		summary.BlockPrivate = st.Routing.BlockPrivate
		summary.BlockBittorrent = st.Routing.BlockBittorrent
		for _, r := range st.RoutingRules {
			if len(r.IPs) > 0 {
				summary.DomainStrategy = "IPIfNonMatch"
				break
			}
		}
		inbounds = make([]protocol.SelfCheckInbound, 0, len(st.Inbounds))
		for _, ib := range st.Inbounds {
			network := "tcp"
			if ib.Protocol == protocol.ProtocolHysteria2 {
				network = "udp"
			}
			listening, errMsg := probeLocalPort(network, ib.Port)
			inbounds = append(inbounds, protocol.SelfCheckInbound{
				Tag:       ib.Tag,
				Protocol:  ib.Protocol,
				Port:      ib.Port,
				Network:   network,
				Listening: listening,
				Error:     errMsg,
			})
		}
	}
	if inbounds == nil {
		inbounds = []protocol.SelfCheckInbound{}
	}

	var certs protocol.SelfCheckCertificates
	if info := parseCertInfo(in.SelfSignedPEM); info != nil {
		certs.SelfSigned = info
	}
	if info := parseCertInfo(in.ACMEPEM); info != nil {
		certs.ACME = info
	}

	data := protocol.SelfCheckDiagnosticData{
		CheckedAt: now.UnixMilli(),
		Xray: protocol.SelfCheckXray{
			Running:       in.XrayRunning,
			Version:       in.XrayVersion,
			ConfigSummary: summary,
		},
		Inbounds:     inbounds,
		Certificates: certs,
		Helper:       in.Helper,
	}
	if in.SentAt != nil {
		offset := now.UnixMilli() - *in.SentAt
		data.ClockOffsetMs = &offset
	}
	if in.Traffic != nil && in.Traffic.Configured {
		data.NodeTraffic = &protocol.SelfCheckNodeTraffic{
			OverCap:        in.Traffic.OverCap,
			UsedBytes:      in.Traffic.UsedBytes,
			CapBytes:       in.Traffic.CapBytes,
			RemainingBytes: in.Traffic.RemainingBytes,
			Interface:      in.Traffic.Interface,
		}
	}
	return data
}

func parseCertInfo(pemText string) *protocol.SelfCheckCertInfo {
	if strings.TrimSpace(pemText) == "" {
		return nil
	}
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return nil
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil
	}
	sum := sha256.Sum256(cert.Raw)
	names := cert.DNSNames
	if len(names) == 0 && cert.Subject.CommonName != "" {
		names = []string{cert.Subject.CommonName}
	}
	if names == nil {
		names = []string{}
	}
	if len(names) > 16 {
		names = names[:16]
	}
	return &protocol.SelfCheckCertInfo{
		DNSNames:          names,
		FingerprintSha256: hex.EncodeToString(sum[:]),
		NotAfter:          cert.NotAfter.UnixMilli(),
	}
}

func probeLocalPort(network string, port int) (bool, string) {
	if network == "tcp" {
		for _, host := range []string{"127.0.0.1", "[::1]"} {
			conn, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", host, port), 500*time.Millisecond)
			if err == nil {
				_ = conn.Close()
				return true, ""
			}
		}
		return false, "tcp port not listening on loopback"
	}
	// UDP: 优先读取 Linux /proc/net/udp 与 /proc/net/udp6
	if found, ok := checkProcUDPPort(port); ok {
		if found {
			return true, ""
		}
		return false, "udp port not found in /proc/net/udp"
	}
	// 非 Linux 兜底：尝试绑定端口，若已被占用则说明有进程在监听
	pc, err := net.ListenPacket("udp", fmt.Sprintf(":%d", port))
	if err != nil {
		return true, ""
	}
	_ = pc.Close()
	return false, "udp port not bound"
}

func checkProcUDPPort(port int) (found bool, supported bool) {
	hexPort := fmt.Sprintf("%04X", port)
	anyReadable := false
	for _, path := range []string{"/proc/net/udp", "/proc/net/udp6"} {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		anyReadable = true
		sc := bufio.NewScanner(bytes.NewReader(raw))
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) < 2 || fields[0] == "sl" {
				continue
			}
			if _, p, ok := strings.Cut(fields[1], ":"); ok && strings.EqualFold(p, hexPort) {
				return true, true
			}
		}
	}
	return false, anyReadable
}

// RunOutboundPing 通过指定出站（direct 或自定义出站代理）测试预定义公开目标的连通性、延迟与可见出口 IP。
func RunOutboundPing(ctx context.Context, opts ClientOptions, targets ProbeTargets) protocol.OutboundPingDiagnosticData {
	targets = targets.withDefaults()
	out := protocol.OutboundPingDiagnosticData{Target: targets.PingURL}
	if err := validateTargetURL(targets.PingURL, opts.AllowLoopbackForTest); err != nil {
		out.Error = err.Error()
		return out
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 6 * time.Second
	}
	client := NewHTTPClient(opts)
	defer client.CloseIdleConnections()

	var traceMu sync.Mutex
	var connStart time.Time
	var connectMs, ttfbMs int64
	var gotConn, gotTTFB bool

	reqStart := time.Now()
	trace := &httptrace.ClientTrace{
		ConnectStart: func(_, _ string) {
			traceMu.Lock()
			if connStart.IsZero() {
				connStart = time.Now()
			}
			traceMu.Unlock()
		},
		ConnectDone: func(_, _ string, err error) {
			traceMu.Lock()
			if err == nil && !connStart.IsZero() && !gotConn {
				connectMs = time.Since(connStart).Milliseconds()
				gotConn = true
			}
			traceMu.Unlock()
		},
		GotFirstResponseByte: func() {
			traceMu.Lock()
			if !gotTTFB {
				ttfbMs = time.Since(reqStart).Milliseconds()
				gotTTFB = true
			}
			traceMu.Unlock()
		},
	}

	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), http.MethodGet, targets.PingURL, nil)
	if err != nil {
		out.Error = truncateErrN(err, 400)
		return out
	}
	req.Header.Set("User-Agent", probeUserAgent)

	resp, err := client.Do(req)
	if err != nil {
		out.Error = truncateErrN(err, 400)
		return out
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	code := resp.StatusCode
	out.StatusCode = &code
	out.Reachable = code >= 200 && code < 500
	traceMu.Lock()
	cMs, hasConn := connectMs, gotConn
	tMs, hasTTFB := ttfbMs, gotTTFB
	traceMu.Unlock()
	if hasConn {
		out.ConnectMs = &cMs
	}
	if !hasTTFB {
		tMs = time.Since(reqStart).Milliseconds()
	}
	out.TTFBMs = &tMs

	// 顺带探测可见出口 IP（尽力而为，不覆盖主探测结果）
	traceCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if ip, _ := fetchTraceInfo(traceCtx, client, targets.TraceURL, opts.AllowLoopbackForTest); ip != "" {
		out.ExitIP = ip
	}
	return out
}

func fetchTraceInfo(ctx context.Context, client *http.Client, traceURL string, allowLoopback bool) (ip, loc string) {
	if err := validateTargetURL(traceURL, allowLoopback); err != nil {
		return "", ""
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, traceURL, nil)
	if err != nil {
		return "", ""
	}
	req.Header.Set("User-Agent", probeUserAgent)
	resp, err := client.Do(req)
	if err != nil {
		return "", ""
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	for _, line := range strings.Split(string(body), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "ip":
			cand := strings.TrimSpace(v)
			if addr, err := netip.ParseAddr(cand); err == nil {
				norm := addr.Unmap().String()
				if len(norm) <= 64 {
					ip = norm
				}
			}
		case "loc":
			cand := strings.ToUpper(strings.TrimSpace(v))
			if len(cand) > 0 && len(cand) <= 32 && isValidLocCode(cand) {
				loc = cand
			}
		}
	}
	return ip, loc
}

func isValidLocCode(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// RunStreamingUnlock 对 7 个预设流媒体与 AI 服务平台执行受控并发纯 Go 解锁探测。
func RunStreamingUnlock(ctx context.Context, opts ClientOptions, targets ProbeTargets) protocol.StreamingUnlockDiagnosticData {
	targets = targets.withDefaults()
	clientOpts := opts
	clientOpts.Timeout = StreamingItemTimeout
	client := NewHTTPClient(clientOpts)
	defer client.CloseIdleConnections()

	platforms := []string{"netflix", "disney", "youtube", "openai", "claude", "tiktok", "gemini"}
	items := make([]protocol.StreamingUnlockItem, len(platforms))

	var exitIP string
	var exitOnce sync.WaitGroup
	exitOnce.Add(1)
	go func() {
		defer exitOnce.Done()
		tctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		exitIP, _ = fetchTraceInfo(tctx, client, targets.TraceURL, opts.AllowLoopbackForTest)
	}()

	sem := make(chan struct{}, StreamingMaxConcurrent)
	var wg sync.WaitGroup
	for i, p := range platforms {
		wg.Add(1)
		go func(idx int, platform string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				items[idx] = protocol.StreamingUnlockItem{
					Platform: platform,
					Status:   protocol.UnlockFailed,
					Detail:   "cancelled",
				}
				return
			}
			pctx, cancel := context.WithTimeout(ctx, StreamingItemTimeout)
			defer cancel()
			start := time.Now()
			item := probePlatform(pctx, client, platform, targets, opts.AllowLoopbackForTest)
			item.LatencyMs = time.Since(start).Milliseconds()
			items[idx] = item
		}(i, p)
	}
	wg.Wait()
	exitOnce.Wait()

	return protocol.StreamingUnlockDiagnosticData{
		ExitIP: exitIP,
		Items:  items,
	}
}

var (
	reNetflixRegion = regexp.MustCompile(`(?i)netflix\.com/([a-z]{2})(?:-[a-z]{2})?/title/`)
	reYouTubeRegion = regexp.MustCompile(`"(?:countryCode|GL)"\s*:\s*"([A-Z]{2})"`)
	reTikTokRegion  = regexp.MustCompile(`"region"\s*:\s*"([A-Z]{2})"`)
	reCountryCode   = regexp.MustCompile(`"country(?:Code)?"\s*:\s*"([A-Z]{2})"`)
)

var restrictedAI = map[string]bool{
	"CN": true, "HK": true, "MO": true, "RU": true, "BY": true,
	"IR": true, "KP": true, "SY": true, "CU": true,
}

func doProbeGet(ctx context.Context, client *http.Client, rawURL string, allowLoopback bool) (status int, finalURL string, headers http.Header, body string, err error) {
	if err := validateTargetURL(rawURL, allowLoopback); err != nil {
		return 0, "", nil, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, "", nil, "", err
	}
	req.Header.Set("User-Agent", probeUserAgent)
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	resp, err := client.Do(req)
	if err != nil {
		return 0, "", nil, "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, maxProbeBodyBytes))
	fURL := rawURL
	if resp.Request != nil && resp.Request.URL != nil {
		fURL = resp.Request.URL.String()
	}
	return resp.StatusCode, fURL, resp.Header, string(b), nil
}

func probePlatform(ctx context.Context, client *http.Client, platform string, t ProbeTargets, allowLoopback bool) protocol.StreamingUnlockItem {
	item := protocol.StreamingUnlockItem{Platform: platform, Status: protocol.UnlockFailed}
	switch platform {
	case "netflix":
		code, finalURL, hdr, _, err := doProbeGet(ctx, client, t.NetflixNonOrigURL, allowLoopback)
		if err != nil {
			item.Detail = truncateErr(err)
			return item
		}
		if code == 200 {
			item.Status = protocol.UnlockNative
			if m := reNetflixRegion.FindStringSubmatch(hdr.Get("X-Originating-URL")); len(m) == 2 {
				item.Region = strings.ToUpper(m[1])
			} else if m := reNetflixRegion.FindStringSubmatch(finalURL); len(m) == 2 {
				item.Region = strings.ToUpper(m[1])
			} else {
				item.Region = "US"
			}
			return item
		}
		origCode, _, _, _, origErr := doProbeGet(ctx, client, t.NetflixOrigURL, allowLoopback)
		if origErr != nil {
			item.Detail = truncateErr(origErr)
			return item
		}
		if origCode == 200 {
			item.Status = protocol.UnlockDNS
			item.Detail = "originals_only"
			return item
		}
		item.Status = protocol.UnlockUnavailable
		item.Detail = fmt.Sprintf("http_%d", code)
		return item

	case "disney":
		code, finalURL, _, body, err := doProbeGet(ctx, client, t.DisneyURL, allowLoopback)
		if err != nil {
			item.Detail = truncateErr(err)
			return item
		}
		lower := strings.ToLower(body)
		if code == 403 || code == 451 || strings.Contains(finalURL, "unavailable") ||
			strings.Contains(lower, "not available in your region") ||
			strings.Contains(lower, "disney+ is not available") {
			item.Status = protocol.UnlockUnavailable
			return item
		}
		if code >= 200 && code < 400 {
			item.Status = protocol.UnlockNative
			if m := reCountryCode.FindStringSubmatch(body); len(m) == 2 {
				item.Region = m[1]
			}
			return item
		}
		item.Status = protocol.UnlockUnavailable
		item.Detail = fmt.Sprintf("http_%d", code)
		return item

	case "youtube":
		code, _, _, body, err := doProbeGet(ctx, client, t.YouTubeURL, allowLoopback)
		if err != nil {
			item.Detail = truncateErr(err)
			return item
		}
		if code == 403 || strings.Contains(body, "YouTube Premium is not available in your country") {
			item.Status = protocol.UnlockUnavailable
			return item
		}
		if code >= 200 && code < 400 {
			item.Status = protocol.UnlockNative
			if m := reYouTubeRegion.FindStringSubmatch(body); len(m) == 2 {
				item.Region = m[1]
			}
			return item
		}
		item.Detail = fmt.Sprintf("http_%d", code)
		return item

	case "openai":
		_, loc := fetchTraceInfo(ctx, client, t.OpenAITraceURL, allowLoopback)
		if loc == "" {
			item.Detail = "trace_failed"
			return item
		}
		item.Region = loc
		if restrictedAI[loc] {
			item.Status = protocol.UnlockUnavailable
			return item
		}
		item.Status = protocol.UnlockNative
		return item

	case "claude":
		_, loc := fetchTraceInfo(ctx, client, t.ClaudeTraceURL, allowLoopback)
		if loc != "" {
			item.Region = loc
			if restrictedAI[loc] {
				item.Status = protocol.UnlockUnavailable
				return item
			}
		}
		code, finalURL, _, _, err := doProbeGet(ctx, client, t.ClaudeLoginURL, allowLoopback)
		if err != nil {
			if loc != "" {
				item.Status = protocol.UnlockNative
				return item
			}
			item.Detail = truncateErr(err)
			return item
		}
		if strings.Contains(finalURL, "unavailable") || code == 451 {
			item.Status = protocol.UnlockUnavailable
			return item
		}
		if code == 403 && loc == "" {
			item.Status = protocol.UnlockUnavailable
			item.Detail = "http_403"
			return item
		}
		item.Status = protocol.UnlockNative
		return item

	case "tiktok":
		code, _, _, body, err := doProbeGet(ctx, client, t.TikTokURL, allowLoopback)
		if err != nil {
			item.Detail = truncateErr(err)
			return item
		}
		if code == 403 || code == 451 {
			item.Status = protocol.UnlockUnavailable
			item.Detail = fmt.Sprintf("http_%d", code)
			return item
		}
		if m := reTikTokRegion.FindStringSubmatch(body); len(m) == 2 {
			item.Region = m[1]
			if m[1] == "CN" || m[1] == "HK" || m[1] == "IN" {
				item.Status = protocol.UnlockUnavailable
				return item
			}
			item.Status = protocol.UnlockNative
			return item
		}
		if code >= 200 && code < 400 {
			item.Status = protocol.UnlockNative
			return item
		}
		item.Status = protocol.UnlockUnavailable
		item.Detail = fmt.Sprintf("http_%d", code)
		return item

	case "gemini":
		code, finalURL, _, body, err := doProbeGet(ctx, client, t.GeminiURL, allowLoopback)
		if err != nil {
			item.Detail = truncateErr(err)
			return item
		}
		lower := strings.ToLower(body)
		if code == 403 || code == 451 || strings.Contains(finalURL, "support.google.com") ||
			strings.Contains(lower, "isn't currently supported in your country") ||
			strings.Contains(lower, "not available in your country") {
			item.Status = protocol.UnlockUnavailable
			return item
		}
		if code >= 200 && code < 400 {
			item.Status = protocol.UnlockNative
			if m := reCountryCode.FindStringSubmatch(body); len(m) == 2 {
				item.Region = m[1]
			}
			return item
		}
		item.Detail = fmt.Sprintf("http_%d", code)
		return item
	}
	return item
}

// CheckSpeedtestAllowed 在测速开始前校验节点流量上限与余量（ADR-0014）。
func CheckSpeedtestAllowed(snap *nodetraffic.Snapshot, limits SpeedtestLimits) error {
	if snap == nil || !snap.Configured {
		return nil
	}
	limits = limits.withDefaults()
	if snap.OverCap {
		return ErrNodeOverCap
	}
	if snap.RemainingBytes != nil && *snap.RemainingBytes < limits.MinRemaining {
		return ErrNodeTrafficInsufficient
	}
	return nil
}

// RunSpeedtest 执行受控带宽测速：硬限总时长 ≤ 15s、总流量 ≤ 100 MiB，且在节点超限或余量不足 200 MiB 时拒绝执行。
func RunSpeedtest(ctx context.Context, opts ClientOptions, targets ProbeTargets, limits SpeedtestLimits, traffic *nodetraffic.Snapshot) (protocol.SpeedtestDiagnosticData, error) {
	targets = targets.withDefaults()
	limits = limits.withDefaults()
	if err := CheckSpeedtestAllowed(traffic, limits); err != nil {
		return protocol.SpeedtestDiagnosticData{}, err
	}

	out := protocol.SpeedtestDiagnosticData{Provider: "cloudflare"}
	totalCtx, cancelTotal := context.WithTimeout(ctx, limits.MaxDuration)
	defer cancelTotal()

	clientOpts := opts
	clientOpts.Timeout = 0 // 由外层 totalCtx 与阶段 deadline 精确控制
	client := NewHTTPClient(clientOpts)
	defer client.CloseIdleConnections()

	// 1. 下行测速：最多占总时长的 55%，字节上限 <= MaxDownloadBytes 且 <= MaxTotalBytes
	downBudget := min(limits.MaxDownloadBytes, limits.MaxTotalBytes)
	downURL := targets.SpeedtestDownURL
	if strings.Contains(downURL, "%d") {
		downURL = fmt.Sprintf(downURL, downBudget)
	}
	if err := validateTargetURL(downURL, opts.AllowLoopbackForTest); err != nil {
		out.Error = truncateErrN(err, 400)
		return out, nil
	}
	downDur := time.Duration(float64(limits.MaxDuration) * 0.55)
	if downDur < 200*time.Millisecond {
		downDur = limits.MaxDuration / 2
	}
	downCtx, cancelDown := context.WithTimeout(totalCtx, downDur)
	downStart := time.Now()
	downReq, err := http.NewRequestWithContext(downCtx, http.MethodGet, downURL, nil)
	if err != nil {
		cancelDown()
		out.Error = truncateErrN(err, 400)
		return out, nil
	}
	downReq.Header.Set("User-Agent", probeUserAgent)
	downResp, downErr := client.Do(downReq)
	if downErr == nil {
		if downResp.StatusCode >= 200 && downResp.StatusCode < 300 {
			n, _ := io.Copy(io.Discard, io.LimitReader(downResp.Body, downBudget))
			out.DownloadBytes = n
		} else {
			_, _ = io.Copy(io.Discard, io.LimitReader(downResp.Body, 4096))
			out.Error = fmt.Sprintf("download http_%d", downResp.StatusCode)
		}
		_ = downResp.Body.Close()
	} else {
		out.Error = truncateErrN(downErr, 400)
	}
	cancelDown()
	out.DownloadMs = max(int64(1), time.Since(downStart).Milliseconds())
	if out.DownloadBytes > 0 {
		out.DownloadBps = float64(out.DownloadBytes) / (float64(out.DownloadMs) / 1000.0)
	}

	// 2. 上行测速：严格受剩余字节预算与剩余时长预算双重限制
	remainingBytes := limits.MaxTotalBytes - out.DownloadBytes
	upBudget := min(limits.MaxUploadBytes, remainingBytes)
	if upBudget > 0 && totalCtx.Err() == nil {
		if err := validateTargetURL(targets.SpeedtestUpURL, opts.AllowLoopbackForTest); err == nil {
			upStart := time.Now()
			cr := &countingZeroReader{limit: upBudget}
			upReq, err := http.NewRequestWithContext(totalCtx, http.MethodPost, targets.SpeedtestUpURL, cr)
			if err == nil {
				upReq.ContentLength = upBudget
				upReq.Header.Set("User-Agent", probeUserAgent)
				upReq.Header.Set("Content-Type", "application/octet-stream")
				upResp, upErr := client.Do(upReq)
				sentBytes := cr.read.Load()
				if upErr == nil {
					_, _ = io.Copy(io.Discard, io.LimitReader(upResp.Body, 4096))
					_ = upResp.Body.Close()
					if upResp.StatusCode >= 200 && upResp.StatusCode < 300 {
						out.UploadBytes = sentBytes
					} else if out.Error == "" {
						out.Error = fmt.Sprintf("upload http_%d", upResp.StatusCode)
					}
				} else {
					if totalCtx.Err() != nil && sentBytes > 0 {
						out.UploadBytes = sentBytes
					} else if out.Error == "" {
						out.Error = truncateErrN(upErr, 400)
					}
				}
				out.UploadMs = max(int64(1), time.Since(upStart).Milliseconds())
				if out.UploadBytes > 0 {
					out.UploadBps = float64(out.UploadBytes) / (float64(out.UploadMs) / 1000.0)
				}
			}
		}
	}

	out.TotalBytes = out.DownloadBytes + out.UploadBytes
	// 尽力获取出口 IP（受总时长上下文或最多 2s 限制，避免超出测速硬限）
	if totalCtx.Err() == nil {
		traceCtx, cancelTrace := context.WithTimeout(totalCtx, 2*time.Second)
		defer cancelTrace()
		if ip, _ := fetchTraceInfo(traceCtx, client, targets.TraceURL, opts.AllowLoopbackForTest); ip != "" {
			out.ExitIP = ip
		}
	}
	return out, nil
}

// countingZeroReader 以零拷贝固定缓冲流式生成零字节，并原子统计已发送字节数（受 limit 硬限）。
type countingZeroReader struct {
	limit int64
	read  atomic.Int64
}

var zeroChunk [32 * 1024]byte

func (r *countingZeroReader) Read(p []byte) (int, error) {
	rem := r.limit - r.read.Load()
	if rem <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if int64(n) > rem {
		n = int(rem)
	}
	if n > len(zeroChunk) {
		n = len(zeroChunk)
	}
	copy(p[:n], zeroChunk[:n])
	r.read.Add(int64(n))
	return n, nil
}

// truncateErr 截断为 <= 256 个字符（合法 UTF-8，匹配 StreamingUnlockItem.detail 协议上限）。
func truncateErr(err error) string {
	return truncateErrN(err, 256)
}

func truncateErrN(err error, maxRunes int) string {
	if err == nil {
		return ""
	}
	s := strings.TrimSpace(err.Error())
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	if maxRunes <= 1 {
		return "…"
	}
	count := 0
	for i := range s {
		if count == maxRunes-1 {
			return s[:i] + "…"
		}
		count++
	}
	return s
}
