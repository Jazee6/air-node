package diag

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/tlscert"
)

type stubResolver struct {
	ips []netip.Addr
}

func (s stubResolver) LookupNetIP(_ context.Context, _, _ string) ([]netip.Addr, error) {
	return s.ips, nil
}

func TestSafeDialerBlocksPrivateAndLoopback(t *testing.T) {
	forbidden := []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.5", "192.168.1.1", "169.254.169.254",
		"100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.2",
	}
	for _, raw := range forbidden {
		if !IsForbiddenIP(netip.MustParseAddr(raw)) {
			t.Errorf("expected %s to be forbidden", raw)
		}
	}
	for _, raw := range []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"} {
		if IsForbiddenIP(netip.MustParseAddr(raw)) {
			t.Errorf("expected %s to be allowed", raw)
		}
	}

	sd := &SafeDialer{
		Resolver: stubResolver{ips: []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("10.0.0.1")}},
	}
	if _, err := sd.DialContext(context.Background(), "tcp", "mixed.example.com:443"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for mixed public/private DNS, got %v", err)
	}
	if _, err := sd.DialContext(context.Background(), "tcp", "127.0.0.1:10085"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for loopback literal, got %v", err)
	}
}

func TestHTTPClientBlocksNonHTTPSAndPrivateRedirects(t *testing.T) {
	client := NewHTTPClient(ClientOptions{Timeout: 2 * time.Second})
	reqHTTP, _ := http.NewRequest(http.MethodGet, "http://example.com/", nil)
	if err := client.CheckRedirect(reqHTTP, []*http.Request{{}}); !errors.Is(err, ErrNonHTTPSRedirect) {
		t.Fatalf("expected ErrNonHTTPSRedirect, got %v", err)
	}
	reqLoop, _ := http.NewRequest(http.MethodGet, "https://127.0.0.1:10085/", nil)
	if err := client.CheckRedirect(reqLoop, []*http.Request{{}}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for loopback redirect, got %v", err)
	}
	reqLocalhost, _ := http.NewRequest(http.MethodGet, "https://localhost:10085/", nil)
	if err := client.CheckRedirect(reqLocalhost, []*http.Request{{}}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for localhost redirect, got %v", err)
	}
	reqOK, _ := http.NewRequest(http.MethodGet, "https://example.com/ok", nil)
	if err := client.CheckRedirect(reqOK, []*http.Request{{}}); err != nil {
		t.Fatalf("unexpected error for public https redirect: %v", err)
	}
}

func TestRunSelfCheck(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	listenPort := ln.Addr().(*net.TCPAddr).Port

	cert, err := tlscert.Ensure(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ver := "v26.11.9"
	now := time.UnixMilli(1_700_000_000_250)
	sentAt := int64(1_700_000_000_000)
	capBytes := int64(1000)
	remBytes := int64(600)

	got := RunSelfCheck(SelfCheckInput{
		Now:           now,
		SentAt:        &sentAt,
		XrayRunning:   true,
		XrayVersion:   &ver,
		SelfSignedPEM: cert.PEM,
		State: &protocol.DesiredState{
			Routing:         protocol.RoutingPolicy{BlockPrivate: true, BlockBittorrent: true},
			DefaultOutbound: "warp",
			Inbounds: []protocol.Inbound{
				{Tag: "in-tcp", Protocol: protocol.ProtocolVless, Port: listenPort},
			},
			Outbounds:    []protocol.DesiredOutbound{{Tag: "warp", Type: protocol.OutboundWireGuard}},
			RoutingRules: []protocol.DesiredRoutingRule{{IPs: []string{"geoip:cn"}, OutboundTag: "direct"}},
			Users:        []protocol.User{{ID: "u1", Credential: "secret-uuid"}},
		},
		Traffic: &nodetraffic.Snapshot{
			Configured: true, UsedBytes: 400, CapBytes: &capBytes, RemainingBytes: &remBytes, Interface: "eth0",
		},
	})

	if got.ClockOffsetMs == nil || *got.ClockOffsetMs != 250 {
		t.Fatalf("clockOffsetMs = %v, want 250", got.ClockOffsetMs)
	}
	if got.Xray.ConfigSummary.DomainStrategy != "IPIfNonMatch" || got.Xray.ConfigSummary.DefaultOutbound != "warp" {
		t.Fatalf("configSummary = %+v", got.Xray.ConfigSummary)
	}
	if len(got.Inbounds) != 1 || !got.Inbounds[0].Listening {
		t.Fatalf("inbounds = %+v, want listening=true", got.Inbounds)
	}
	if got.Certificates.SelfSigned == nil || len(got.Certificates.SelfSigned.FingerprintSha256) != 64 {
		t.Fatalf("selfSigned cert = %+v", got.Certificates.SelfSigned)
	}
	if got.NodeTraffic == nil || *got.NodeTraffic.RemainingBytes != 600 {
		t.Fatalf("nodeTraffic = %+v", got.NodeTraffic)
	}
}

func TestRunOutboundPingAndStreamingUnlock(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/generate_204":
			w.WriteHeader(http.StatusNoContent)
		case "/trace":
			_, _ = io.WriteString(w, "ip=203.0.113.55\nloc=JP\n")
		case "/nf-nonorig":
			w.Header().Set("X-Originating-URL", "https://www.netflix.com/jp/title/70143836")
			w.WriteHeader(http.StatusOK)
		case "/nf-orig":
			w.WriteHeader(http.StatusOK)
		case "/disney":
			_, _ = io.WriteString(w, `{"countryCode":"JP"}`)
		case "/youtube":
			_, _ = io.WriteString(w, `{"countryCode":"JP"}`)
		case "/openai-trace":
			_, _ = io.WriteString(w, "ip=203.0.113.55\nloc=JP\n")
		case "/claude-trace":
			_, _ = io.WriteString(w, "ip=203.0.113.55\nloc=CN\n")
		case "/tiktok":
			_, _ = io.WriteString(w, `{"region":"JP"}`)
		case "/gemini":
			_, _ = io.WriteString(w, "Gemini isn't currently supported in your country")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	targets := ProbeTargets{
		PingURL:           srv.URL + "/generate_204",
		TraceURL:          srv.URL + "/trace",
		NetflixNonOrigURL: srv.URL + "/nf-nonorig",
		NetflixOrigURL:    srv.URL + "/nf-orig",
		DisneyURL:         srv.URL + "/disney",
		YouTubeURL:        srv.URL + "/youtube",
		OpenAITraceURL:    srv.URL + "/openai-trace",
		ClaudeTraceURL:    srv.URL + "/claude-trace",
		ClaudeLoginURL:    srv.URL + "/claude-login",
		TikTokURL:         srv.URL + "/tiktok",
		GeminiURL:         srv.URL + "/gemini",
	}
	opts := ClientOptions{AllowLoopbackForTest: true, Timeout: 3 * time.Second}

	ping := RunOutboundPing(context.Background(), opts, targets)
	if !ping.Reachable || ping.StatusCode == nil || *ping.StatusCode != 204 || ping.ExitIP != "203.0.113.55" {
		t.Fatalf("ping = %+v", ping)
	}

	unlock := RunStreamingUnlock(context.Background(), opts, targets)
	if unlock.ExitIP != "203.0.113.55" || len(unlock.Items) != 7 {
		t.Fatalf("unlock = %+v", unlock)
	}
	byPlat := map[string]protocol.StreamingUnlockItem{}
	for _, it := range unlock.Items {
		byPlat[it.Platform] = it
	}
	if byPlat["netflix"].Status != protocol.UnlockNative || byPlat["netflix"].Region != "JP" {
		t.Fatalf("netflix = %+v", byPlat["netflix"])
	}
	if byPlat["claude"].Status != protocol.UnlockUnavailable || byPlat["claude"].Region != "CN" {
		t.Fatalf("claude = %+v", byPlat["claude"])
	}
	if byPlat["gemini"].Status != protocol.UnlockUnavailable {
		t.Fatalf("gemini = %+v", byPlat["gemini"])
	}
}

func TestSpeedtestEnforcesTrafficCapAndByteAndTimeLimits(t *testing.T) {
	// 1. 节点超限拒绝测速
	capVal := int64(1000 * 1024 * 1024)
	remLow := int64(100 * 1024 * 1024) // 100 MiB < 200 MiB
	if _, err := RunSpeedtest(context.Background(), ClientOptions{AllowLoopbackForTest: true}, ProbeTargets{}, SpeedtestLimits{}, &nodetraffic.Snapshot{
		Configured: true, OverCap: true, CapBytes: &capVal, RemainingBytes: &remLow,
	}); !errors.Is(err, ErrNodeOverCap) {
		t.Fatalf("expected ErrNodeOverCap, got %v", err)
	}
	// 2. 余量不足 200 MiB 拒绝测速
	if _, err := RunSpeedtest(context.Background(), ClientOptions{AllowLoopbackForTest: true}, ProbeTargets{}, SpeedtestLimits{}, &nodetraffic.Snapshot{
		Configured: true, OverCap: false, CapBytes: &capVal, RemainingBytes: &remLow,
	}); !errors.Is(err, ErrNodeTrafficInsufficient) {
		t.Fatalf("expected ErrNodeTrafficInsufficient, got %v", err)
	}

	// 3. 硬字节上限（即使服务端试图返回远超上限的数据，总字节仍 <= MaxTotalBytes）
	bigChunk := []byte(strings.Repeat("x", 64*1024))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/down":
			for i := 0; i < 100; i++ {
				if _, err := w.Write(bigChunk); err != nil {
					return
				}
			}
		case "/up":
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case "/trace":
			_, _ = io.WriteString(w, "ip=198.51.100.2\n")
		}
	}))
	defer srv.Close()

	limits := SpeedtestLimits{
		MaxDuration:      3 * time.Second,
		MaxTotalBytes:    256 * 1024, // 256 KiB
		MaxDownloadBytes: 192 * 1024, // 192 KiB
		MaxUploadBytes:   128 * 1024, // capped to remaining 64 KiB
		MinRemaining:     1024,
	}
	targets := ProbeTargets{
		SpeedtestDownURL: srv.URL + "/down",
		SpeedtestUpURL:   srv.URL + "/up",
		TraceURL:         srv.URL + "/trace",
	}
	res, err := RunSpeedtest(context.Background(), ClientOptions{AllowLoopbackForTest: true}, targets, limits, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.TotalBytes > limits.MaxTotalBytes || res.DownloadBytes != 192*1024 || res.UploadBytes != 64*1024 {
		t.Fatalf("byte limit violation: %+v", res)
	}
	if res.DownloadBps <= 0 || res.UploadBps <= 0 || res.ExitIP != "198.51.100.2" {
		t.Fatalf("unexpected speedtest stats: %+v", res)
	}

	// 4. 硬时长上限（慢速服务端不会超出 MaxDuration）
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/down" {
			fl, _ := w.(http.Flusher)
			for i := 0; i < 50; i++ {
				select {
				case <-r.Context().Done():
					return
				case <-time.After(100 * time.Millisecond):
					_, _ = w.Write([]byte("slow"))
					if fl != nil {
						fl.Flush()
					}
				}
			}
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
	}))
	defer slowSrv.Close()

	start := time.Now()
	_, err = RunSpeedtest(context.Background(), ClientOptions{AllowLoopbackForTest: true}, ProbeTargets{
		SpeedtestDownURL: slowSrv.URL + "/down",
		SpeedtestUpURL:   slowSrv.URL + "/up",
		TraceURL:         slowSrv.URL + "/trace",
	}, SpeedtestLimits{MaxDuration: 600 * time.Millisecond, MaxTotalBytes: 1024 * 1024, MaxDownloadBytes: 512 * 1024, MaxUploadBytes: 512 * 1024}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("speedtest exceeded hard duration limit: %v", elapsed)
	}
}
