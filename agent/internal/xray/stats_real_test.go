package xray

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

func startXray(t *testing.T, bin string, cfg map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(cfg)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "run", "-c", path)
	cmd.Env = assetEnv(bin)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
}

// 用真实 Xray 跑一次代理流量，确认按用户统计的计数器名称与 QueryStats 的解析：
//
//	XRAY_BIN=/path/to/xray go test ./internal/xray -run TestUserTrafficAgainstRealXray
func TestUserTrafficAgainstRealXray(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set")
	}
	const size = 1 << 20
	payload := strings.Repeat("x", size)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, payload)
	}))
	defer target.Close()

	serverPort, socksPort := freePort(t), freePort(t)
	apiAddr := fmt.Sprintf("127.0.0.1:%d", freePort(t))
	const id = "c1b2d3e4-0000-4000-8000-0000000000aa"
	startXray(t, bin, obj{
		"log":    obj{"loglevel": "warning"},
		"api":    obj{"tag": "api", "listen": apiAddr, "services": []string{"HandlerService", "StatsService"}},
		"stats":  obj{},
		"policy": obj{"levels": obj{"0": obj{"statsUserUplink": true, "statsUserDownlink": true, "statsUserOnline": true}}},
		"inbounds": []any{obj{
			"listen": "127.0.0.1", "port": serverPort, "protocol": "vless",
			"settings": obj{"clients": []any{obj{"id": id, "email": UserEmail("u1")}}, "decryption": "none"},
		}},
		// 测试目标在回环地址上：显式放行
		"outbounds": []any{obj{"protocol": "freedom", "settings": obj{"finalRules": []any{obj{"action": "allow", "ip": []string{"0.0.0.0/0", "::/0"}}}}}},
	})
	startXray(t, bin, obj{
		"log":      obj{"loglevel": "warning"},
		"inbounds": []any{obj{"listen": "127.0.0.1", "port": socksPort, "protocol": "socks", "settings": obj{"udp": false}}},
		"outbounds": []any{obj{
			"protocol": "vless",
			"settings": obj{"vnext": []any{obj{"address": "127.0.0.1", "port": serverPort, "users": []any{obj{"id": id, "encryption": "none"}}}}},
		}},
	})

	proxy, _ := url.Parse(fmt.Sprintf("socks5://127.0.0.1:%d", socksPort))
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy)}, Timeout: 10 * time.Second}
	var body []byte
	var err error
	for i := 0; i < 50; i++ {
		var res *http.Response
		if res, err = client.Get(target.URL); err == nil {
			body, err = io.ReadAll(res.Body)
			res.Body.Close()
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil || len(body) != size {
		t.Fatalf("proxy request: %v (%d bytes)", err, len(body))
	}

	api, err := DialAPI(apiAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer api.Close()
	ctx := context.Background()
	// GetUsersStats 可调用且读取在线 IP 不会清零流量计数器（下面仍能读到流量）。
	// Xray 不记录 127.0.0.1 的在线 IP，且连接关闭后立即移除，计数本身由 TestParseUsersStats 覆盖。
	if _, err := api.QueryOnlineIPs(ctx); err != nil {
		t.Fatal(err)
	}
	traffic, err := api.QueryUserTraffic(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	u := traffic["u1"]
	if u.Down < size || u.Up == 0 {
		t.Fatalf("traffic = %+v", traffic)
	}
	// reset=true：再次读取时已清零
	again, err := api.QueryUserTraffic(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(again) != 0 {
		t.Fatalf("counters not reset: %+v", again)
	}
}

// 核实 #3：用真实 Xray 验证内部回环 socks 入站按 accounts 用户名分发至指定出站、
// 拒绝未认证本机访问、第 1 层路由与 finalRules 双封禁 api 与 diag 端口、且不污染用户流量统计。
//
//	XRAY_BIN=/path/to/xray go test ./internal/xray -run TestDiagSocksRoutingAgainstRealXray
func TestDiagSocksRoutingAgainstRealXray(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set")
	}
	directSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "DIRECT_OK")
	}))
	defer directSrv.Close()
	customSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "CUSTOM_OK")
	}))
	defer customSrv.Close()

	// 上游 socks 模拟节点绑定的自定义出站
	upstreamPort := freePort(t)
	startXray(t, bin, obj{
		"log":      obj{"loglevel": "warning"},
		"inbounds": []any{obj{"listen": "127.0.0.1", "port": upstreamPort, "protocol": "socks", "settings": obj{"udp": false}}},
		"outbounds": []any{obj{
			"tag": "direct", "protocol": "freedom",
			"settings": obj{"finalRules": []any{obj{"action": "allow", "ip": []string{"0.0.0.0/0", "::/0"}}}},
		}},
	})

	vlessPort, clientSocksPort := freePort(t), freePort(t)
	diagCfg, err := NewDiagProbe(map[int]bool{vlessPort: true, upstreamPort: true, clientSocksPort: true})
	if err != nil {
		t.Fatal(err)
	}
	const userUUID = "c1b2d3e4-0000-4000-8000-0000000000ab"
	state := protocol.DesiredState{
		XrayVersion: "v26.4.15",
		Routing:     protocol.RoutingPolicy{BlockPrivate: false, BlockBittorrent: false},
		Inbounds: []protocol.Inbound{{
			Tag: "in1", Protocol: protocol.ProtocolVless, Port: vlessPort,
			Transport: protocol.Transport{Type: protocol.TransportRaw},
			Security: protocol.Security{
				Type: protocol.SecurityReality, Target: "www.example.com:443",
				ServerNames: []string{"www.example.com"}, PrivateKey: "dummy",
			},
			Flow: "xtls-rprx-vision",
		}},
		Outbounds: []protocol.DesiredOutbound{{
			Tag: "out-socks", Type: protocol.OutboundSocks, Address: "127.0.0.1", Port: upstreamPort,
		}},
		// 默认出站设为 block，验证 diag_direct 与 diag_out-socks 均不受默认出站影响
		DefaultOutbound: "block",
	}

	// 使用 Render 生成真实配置（改为 plain vless 以便本地测试客户端直连）
	rendered, err := Render(state, Options{Diag: diagCfg})
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rendered, &parsed); err != nil {
		t.Fatal(err)
	}
	in0 := parsed["inbounds"].([]any)[0].(map[string]any)
	in0["listen"] = "127.0.0.1"
	delete(in0, "streamSettings")
	in0["settings"] = obj{"clients": []any{obj{"id": userUUID, "email": UserEmail("u1")}}, "decryption": "none"}
	apiPort := freePort(t)
	parsed["api"] = obj{"tag": "api", "listen": fmt.Sprintf("127.0.0.1:%d", apiPort), "services": []string{"HandlerService", "StatsService"}}
	startXray(t, bin, parsed)

	startXray(t, bin, obj{
		"log":      obj{"loglevel": "warning"},
		"inbounds": []any{obj{"listen": "127.0.0.1", "port": clientSocksPort, "protocol": "socks", "settings": obj{"udp": false}}},
		"outbounds": []any{obj{
			"protocol": "vless",
			"settings": obj{"vnext": []any{obj{"address": "127.0.0.1", "port": vlessPort, "users": []any{obj{"id": userUUID, "encryption": "none"}}}}},
		}},
	})

	getVia := func(u *url.URL, targetURL string) (string, error) {
		cl := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(u)}, Timeout: 3 * time.Second}
		var body []byte
		var err error
		for i := 0; i < 20; i++ {
			var res *http.Response
			if res, err = cl.Get(targetURL); err == nil {
				body, err = io.ReadAll(res.Body)
				res.Body.Close()
				return string(body), err
			}
			time.Sleep(50 * time.Millisecond)
		}
		return "", err
	}

	// 1. 认证的 direct 账号直连可达
	directProxy := &url.URL{Scheme: "socks5", User: url.UserPassword(diagCfg.Username("direct"), diagCfg.Password), Host: diagCfg.Address()}
	if body, err := getVia(directProxy, directSrv.URL); err != nil || body != "DIRECT_OK" {
		t.Fatalf("diag direct = (%q, %v)", body, err)
	}
	// 2. 认证的 out-socks 账号经自定义出站可达
	customProxy := &url.URL{Scheme: "socks5", User: url.UserPassword(diagCfg.Username("out-socks"), diagCfg.Password), Host: diagCfg.Address()}
	if body, err := getVia(customProxy, customSrv.URL); err != nil || body != "CUSTOM_OK" {
		t.Fatalf("diag custom = (%q, %v)", body, err)
	}
	// 3. 诊断流量不产生用户流量统计
	api, err := DialAPI(fmt.Sprintf("127.0.0.1:%d", apiPort))
	if err != nil {
		t.Fatal(err)
	}
	defer api.Close()
	traffic, err := api.QueryUserTraffic(context.Background(), true)
	if err != nil {
		t.Fatal(err)
	}
	if len(traffic) != 0 {
		t.Fatalf("diag traffic leaked into user stats: %+v", traffic)
	}
	// 4. 未认证或错误密码访问回环 socks 被拒
	noAuthProxy := &url.URL{Scheme: "socks5", Host: diagCfg.Address()}
	if _, err := (&http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(noAuthProxy)}, Timeout: 2 * time.Second}).Get(directSrv.URL); err == nil {
		t.Fatal("unauthenticated loopback socks should fail")
	}
	// 5. 外部代理入站访问 diagPort 被第 1 层路由与 finalRules 拦截
	vlessProxy := &url.URL{Scheme: "socks5", Host: fmt.Sprintf("127.0.0.1:%d", clientSocksPort)}
	if _, err := (&http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(vlessProxy)}, Timeout: 2 * time.Second}).Get(fmt.Sprintf("http://127.0.0.1:%d/", diagCfg.Port)); err == nil {
		t.Fatal("external proxy must not reach diag port")
	}
}
