package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func newTestProbeAgent(t *testing.T, server string, pub *ed25519.PublicKey) *Agent {
	t.Helper()
	p, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	*pub = p
	return &Agent{
		ID:  &identity.Identity{Server: server, NodeID: "node-1", PrivateKey: priv},
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

func verifySig(r *http.Request, pub ed25519.PublicKey) bool {
	ts, err := strconv.ParseInt(r.Header.Get(protocol.HeaderTimestamp), 10, 64)
	if err != nil {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(r.Header.Get(protocol.HeaderSignature))
	if err != nil {
		return false
	}
	payload := protocol.SigningPayload(r.Header.Get(protocol.HeaderNode), ts, r.URL.Path)
	return ed25519.Verify(pub, []byte(payload), sig)
}

func TestIPProbeDualStackAndClearing(t *testing.T) {
	var pub ed25519.PublicKey
	var mu sync.Mutex
	var calls []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !verifySig(r, pub) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path+" "+r.Header.Get("X-Test-Net"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	takeCalls := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := append([]string(nil), calls...)
		calls = nil
		return out
	}

	var v4OK, v6OK = true, true
	var hasV6Route = true
	a := newTestProbeAgent(t, srv.URL, &pub)
	a.HTTPClient = srv.Client()
	a.HasDefaultRoute = func(family string) (bool, bool) {
		if family == familyIPv6 {
			return true, hasV6Route
		}
		return true, true
	}
	a.IPProbeClient = func(network string) *http.Client {
		return &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if (network == "tcp4" && !v4OK) || (network == "tcp6" && !v6OK) {
					return nil, errors.New("unreachable")
				}
				clone := r.Clone(r.Context())
				clone.Header.Set("X-Test-Net", network)
				return srv.Client().Transport.RoundTrip(clone)
			}),
		}
	}

	ctx := context.Background()

	// 1. 双栈都成功：两侧均发送带签名的 POST /agent/v1/ip，不发 DELETE
	a.probeIPsOnce(ctx)
	got := takeCalls()
	if len(got) != 2 {
		t.Fatalf("dual-stack expected 2 calls, got %v", got)
	}

	// 2. IPv6 瞬时失败 1-2 次（本机路由仍在）：防抖不发 DELETE
	v6OK = false
	a.probeIPsOnce(ctx)
	a.probeIPsOnce(ctx)
	got = takeCalls()
	if len(got) != 2 {
		t.Fatalf("transient glitch should only POST v4 twice without DELETE, got %v", got)
	}

	// 3. 第 3 次连续失败：触发 DELETE /agent/v1/ip/ipv6
	a.probeIPsOnce(ctx)
	got = takeCalls()
	if len(got) != 2 || got[1] != "DELETE /agent/v1/ip/ipv6 " {
		t.Fatalf("3rd consecutive failure should trigger DELETE ipv6, got %v", got)
	}

	// 4. 已清理后再次探测仍失败：不再重复发送 DELETE
	a.probeIPsOnce(ctx)
	got = takeCalls()
	if len(got) != 1 || got[0] != "POST /agent/v1/ip tcp4" {
		t.Fatalf("already cleared family should not repeat DELETE, got %v", got)
	}

	// 5. IPv6 恢复后重新 POST，之后若无默认路由则第 1 次失败即立即清理
	v6OK = true
	a.probeIPsOnce(ctx)
	got = takeCalls()
	if len(got) != 2 {
		t.Fatalf("recovery expected 2 POSTs, got %v", got)
	}

	v6OK = false
	hasV6Route = false
	a.probeIPsOnce(ctx)
	got = takeCalls()
	if len(got) != 2 || got[1] != "DELETE /agent/v1/ip/ipv6 " {
		t.Fatalf("missing default route should clear immediately, got %v", got)
	}

	// 6. 两侧同时失败（断网）：绝不清理任何一侧
	v4OK = false
	v6OK = false
	hasV6Route = false
	a.probeIPsOnce(ctx)
	if got := takeCalls(); len(got) != 0 {
		t.Fatalf("both unreachable should make 0 calls, got %v", got)
	}
}

func TestProcHasDefaultRoute(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "net"), 0o755); err != nil {
		t.Fatal(err)
	}
	route4 := "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
		"eth0\t00000000\t010011AC\t0003\t0\t0\t100\t00000000\t0\t0\t0\n"
	route6Empty := "fe800000000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 eth0\n"
	if err := os.WriteFile(filepath.Join(dir, "net", "route"), []byte(route4), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "net", "ipv6_route"), []byte(route6Empty), 0o600); err != nil {
		t.Fatal(err)
	}

	if known, has := procHasDefaultRoute(dir, familyIPv4); !known || !has {
		t.Fatalf("expected ipv4 default route, got known=%v has=%v", known, has)
	}
	if known, has := procHasDefaultRoute(dir, familyIPv6); !known || has {
		t.Fatalf("expected no ipv6 default route, got known=%v has=%v", known, has)
	}
}

func TestIPProbeStartupSLAACDebounceAndQuickRetry(t *testing.T) {
	var pub ed25519.PublicKey
	var mu sync.Mutex
	var calls []string
	var v6Ready bool

	okResp := func() *http.Response {
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(""))}
	}

	a := newTestProbeAgent(t, "https://panel.example.com", &pub)
	a.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		mu.Unlock()
		return okResp(), nil
	})}
	a.HasDefaultRoute = func(family string) (bool, bool) {
		if family == familyIPv6 {
			mu.Lock()
			ready := v6Ready
			mu.Unlock()
			return true, ready
		}
		return true, true
	}
	a.IPProbeClient = func(network string) *http.Client {
		return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			mu.Lock()
			ready := v6Ready
			mu.Unlock()
			if network == "tcp6" && !ready {
				return nil, errors.New("slaac pending")
			}
			mu.Lock()
			calls = append(calls, r.Method+" "+r.URL.Path+" "+network)
			mu.Unlock()
			return okResp(), nil
		})}
	}

	// 启动首次探测：IPv6 尚未通过 SLAAC 获得默认路由，不应立即发 DELETE，且返回 needsRetry=true
	if retry := a.probeIPsOnce(context.Background()); !retry {
		t.Fatal("expected needsRetry=true on startup ipv6 absence")
	}
	mu.Lock()
	got := append([]string(nil), calls...)
	calls = nil
	mu.Unlock()
	if len(got) != 1 || got[0] != "POST /agent/v1/ip tcp4" {
		t.Fatalf("startup probe should not prematurely DELETE ipv6, got %v", got)
	}

	// SLAAC 完成前如果依然缺失，第 2 次探测确认后才发送 DELETE
	if retry := a.probeIPsOnce(context.Background()); retry {
		t.Fatal("expected needsRetry=false after ipv6 cleared")
	}
	mu.Lock()
	got = append([]string(nil), calls...)
	calls = nil
	mu.Unlock()
	if len(got) != 2 || got[1] != "DELETE /agent/v1/ip/ipv6" {
		t.Fatalf("2nd consecutive absent startup probe should DELETE ipv6, got %v", got)
	}

	// 验证 ipProbeLoop 在启动失败后会按 IPProbeRetryDelay 快速重试，在 SLAAC 就绪后不发 DELETE 直接上报 IPv6
	a2 := newTestProbeAgent(t, "https://panel.example.com", &pub)
	a2.IPProbeInterval = time.Hour
	a2.IPProbeRetryDelay = 15 * time.Millisecond
	var attempts int
	a2.HTTPClient = a.HTTPClient
	a2.HasDefaultRoute = func(family string) (bool, bool) {
		if family == familyIPv6 {
			mu.Lock()
			ready := attempts >= 2
			mu.Unlock()
			return true, ready
		}
		return true, true
	}
	a2.IPProbeClient = func(network string) *http.Client {
		return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			mu.Lock()
			defer mu.Unlock()
			if network == "tcp6" {
				attempts++
				if attempts < 2 {
					return nil, errors.New("slaac pending")
				}
			}
			calls = append(calls, r.Method+" "+r.URL.Path+" "+network)
			return okResp(), nil
		})}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		a2.ipProbeLoop(ctx)
	}()
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range calls {
			if c == "POST /agent/v1/ip tcp6" {
				return true
			}
		}
		return false
	})
	cancel()
	<-done
	mu.Lock()
	for _, c := range calls {
		if strings.HasPrefix(c, "DELETE ") {
			t.Fatalf("unexpected DELETE during startup SLAAC recovery: %v", calls)
		}
	}
	mu.Unlock()
}
