package xray

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/tlscert"
)

// testOptions 生成一张临时自签证书，供渲染 TLS 入站
func testOptions(t *testing.T) Options {
	t.Helper()
	cert, err := tlscert.Ensure(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return Options{SelfSignedCert: cert.CertFile, SelfSignedKey: cert.KeyFile}
}

func loadDesired(t *testing.T, name string) protocol.DesiredStateMessage {
	t.Helper()
	raw, err := os.ReadFile("../../../packages/protocol/fixtures/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var msg protocol.DesiredStateMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatal(err)
	}
	return msg
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"v26.4.15", "v26.4.15", 0},
		{"v26.11.9", "v26.4.15", 1},
		{"v26.3.27", "v26.4.15", -1},
		{"v25.12.31", "v26.1.1", -1},
	}
	for _, c := range cases {
		got, err := CompareVersions(c.a, c.b)
		if err != nil || got != c.want {
			t.Errorf("CompareVersions(%s, %s) = %d, %v", c.a, c.b, got, err)
		}
	}
	if _, err := CompareVersions("latest", "v1.0.0"); err == nil {
		t.Error("expected error")
	}
}

func TestParseDigest(t *testing.T) {
	dgst := "MD5= 17349769d85d6d0c5043b25c30da9673\nSHA1= 4b9d50003e0ba1b67b375bfd0a51019c50a26f57\nSHA2-256= b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82\nSHA2-512= 9eb4\n"
	got, err := ParseDigest([]byte(dgst))
	if err != nil || got != "b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82" {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := ParseDigest([]byte("MD5= x")); err == nil {
		t.Fatal("expected error")
	}
}

func fakeRelease(t *testing.T, tamper bool) *httptest.Server {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range map[string]string{"xray": "#!/bin/sh\n", "geoip.dat": "ip", "geosite.dat": "site", "README.md": "x"} {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(body))
	}
	_ = zw.Close()
	archive := buf.Bytes()
	sum := sha256.Sum256(archive)
	digest := hex.EncodeToString(sum[:])
	if tamper {
		digest = strings.Repeat("0", 64)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v26.11.9/Xray-linux-64.zip":
			_, _ = w.Write(archive)
		case "/v26.11.9/Xray-linux-64.zip.dgst":
			fmt.Fprintf(w, "MD5= abc\nSHA2-256= %s\n", digest)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestInstallerVerifiesAndExtracts(t *testing.T) {
	srv := fakeRelease(t, false)
	in := &Installer{Dir: t.TempDir(), ReleaseBase: srv.URL, GOARCH: "amd64"}
	bin, err := in.Ensure(context.Background(), "v26.11.9")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(bin)
	if err != nil || info.Mode().Perm()&0o100 == 0 {
		t.Fatalf("xray not executable: %v", err)
	}
	for _, f := range []string{"geoip.dat", "geosite.dat"} {
		if _, err := os.Stat(filepath.Join(filepath.Dir(bin), f)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(bin), "README.md")); err == nil {
		t.Fatal("unexpected file extracted")
	}
	// 已安装时不再下载
	srv.Close()
	if _, err := in.Ensure(context.Background(), "v26.11.9"); err != nil {
		t.Fatal(err)
	}
}

func TestInstallerRejectsChecksumMismatch(t *testing.T) {
	srv := fakeRelease(t, true)
	in := &Installer{Dir: t.TempDir(), ReleaseBase: srv.URL, GOARCH: "amd64"}
	if _, err := in.Ensure(context.Background(), "v26.11.9"); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("expected checksum error, got %v", err)
	}
	if _, err := os.Stat(in.Binary("v26.11.9")); err == nil {
		t.Fatal("binary must not be installed")
	}
}

func TestInstallerRejectsOldVersion(t *testing.T) {
	in := &Installer{Dir: t.TempDir(), GOARCH: "amd64"}
	if _, err := in.Ensure(context.Background(), "v26.3.27"); err == nil {
		t.Fatal("expected minimum version error")
	}
}

// 设置 XRAY_BIN 时，用真实的 Xray 校验渲染结果：
//
//	XRAY_BIN=/path/to/xray go test ./internal/xray -run TestRenderedConfigPassesXrayTest
func TestRenderedConfigPassesXrayTest(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set")
	}
	opts := testOptions(t)
	// acme 证书：fixture 中的证书链与对应私钥（仅供测试）
	acmeMsg := loadDesired(t, "desired-state-acme.json")
	opts.AcmeCert = filepath.Join(t.TempDir(), "acme.crt")
	acmeKey, err := filepath.Abs("../../../packages/protocol/fixtures/crypto/acme-leaf.key")
	if err != nil {
		t.Fatal(err)
	}
	opts.AcmeKey = acmeKey
	if err := os.WriteFile(opts.AcmeCert, []byte(acmeMsg.State.AcmeCertificate.PEM), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range []string{"desired-state.json", "desired-state-tls.json", "desired-state-acme.json", "desired-state-outbounds.json"} {
		msg := loadDesired(t, fixture)
		for _, routing := range []protocol.RoutingPolicy{{BlockPrivate: true}, {BlockPrivate: false, BlockBittorrent: true}} {
			msg.State.Routing = routing
			cfg, err := Render(msg.State, opts)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, cfg, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := testConfig(context.Background(), bin, path); err != nil {
				t.Fatalf("%s routing %+v: %v", fixture, routing, err)
			}
		}
	}
}

func TestRender(t *testing.T) {
	raw, _ := os.ReadFile("../../../packages/protocol/fixtures/desired-state.json")
	var msg protocol.DesiredStateMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatal(err)
	}
	cfg, err := Render(msg.State, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(cfg, &got); err != nil {
		t.Fatal(err)
	}
	api := got["api"].(map[string]any)
	if api["listen"] != "127.0.0.1:10085" {
		t.Errorf("api listen = %v", api["listen"])
	}
	in := got["inbounds"].([]any)[0].(map[string]any)
	clients := in["settings"].(map[string]any)["clients"].([]any)
	if len(clients) != 2 {
		t.Fatalf("clients = %d, want 2 users", len(clients))
	}
	first := clients[0].(map[string]any)
	if first["email"] != "01JDV7Q4ZB8M6N1K2P3R4S5T71" || first["flow"] != "xtls-rprx-vision" || first["id"] != "c1b2d3e4-0000-4000-8000-000000000001" {
		t.Errorf("client = %v", first)
	}
	reality := in["streamSettings"].(map[string]any)["realitySettings"].(map[string]any)
	if reality["target"] != "www.example.com:443" || reality["privateKey"] == "" {
		t.Errorf("reality = %v", reality)
	}
	rules := got["routing"].(map[string]any)["rules"].([]any)
	if len(rules) != 2 {
		t.Errorf("rules = %v, want api block + private block", rules)
	}
	privateRule := rules[1].(map[string]any)["ip"].([]any)
	var privateIPs []string
	for _, v := range privateRule {
		privateIPs = append(privateIPs, v.(string))
	}
	for _, wantCIDR := range []string{"64:ff9b::/96", "fec0::/10"} {
		if !slices.Contains(privateIPs, wantCIDR) {
			t.Errorf("privateCIDRs missing %s: %v", wantCIDR, privateIPs)
		}
	}

	msg.State.Routing = protocol.RoutingPolicy{BlockPrivate: false, BlockBittorrent: true}
	cfg, err = Render(msg.State, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cfg), `"bittorrent"`) || !strings.Contains(string(cfg), `"action": "allow"`) {
		t.Errorf("routing not rendered: %s", cfg)
	}
	// BlockPrivate=false 时依然无条件屏蔽本机 Xray gRPC API（routing.rules 与 freedom finalRules 均置于 allow 之前）
	var openCfg map[string]any
	if err := json.Unmarshal(cfg, &openCfg); err != nil {
		t.Fatal(err)
	}
	openRules := openCfg["routing"].(map[string]any)["rules"].([]any)
	if len(openRules) < 2 {
		t.Fatalf("open rules = %v", openRules)
	}
	apiRoute := openRules[0].(map[string]any)
	if apiRoute["port"] != "10085" || apiRoute["outboundTag"] != "block" {
		t.Fatalf("first routing rule must block api port 10085: %v", apiRoute)
	}
	outbounds := openCfg["outbounds"].([]any)
	directSettings := outbounds[0].(map[string]any)["settings"].(map[string]any)
	finalRules := directSettings["finalRules"].([]any)
	if len(finalRules) != 2 {
		t.Fatalf("finalRules = %v, want api block then allow", finalRules)
	}
	apiFinal := finalRules[0].(map[string]any)
	allowFinal := finalRules[1].(map[string]any)
	if apiFinal["action"] != "block" || apiFinal["port"] != "10085" || allowFinal["action"] != "allow" {
		t.Fatalf("finalRules order/content invalid: %v", finalRules)
	}
	var apiIPs []string
	for _, v := range apiFinal["ip"].([]any) {
		apiIPs = append(apiIPs, v.(string))
	}
	for _, wantCIDR := range []string{"127.0.0.0/8", "::1/128"} {
		if !slices.Contains(apiIPs, wantCIDR) {
			t.Errorf("api finalRule missing %s: %v", wantCIDR, apiIPs)
		}
	}

	msg.State.Inbounds[0].Security.Type = "tls"
	if _, err := Render(msg.State, Options{}); err == nil {
		t.Error("expected unsupported security error")
	}
}

func TestInstallerRejectsNonHTTPSRedirectAndExtractOverflow(t *testing.T) {
	in := &Installer{Dir: t.TempDir()}
	client := in.httpClient(true)
	req := &http.Request{URL: &url.URL{Scheme: "http", Host: "example.com", Path: "/xray.zip"}}
	if err := client.CheckRedirect(req, []*http.Request{{}}); err == nil || !strings.Contains(err.Error(), "non-https") {
		t.Fatalf("expected non-https redirect error, got %v", err)
	}
	httpsReq := &http.Request{URL: &url.URL{Scheme: "https", Host: "objects.githubusercontent.com", Path: "/xray.zip"}}
	if err := client.CheckRedirect(httpsReq, []*http.Request{{}}); err != nil {
		t.Fatalf("unexpected error for https redirect: %v", err)
	}

	// extractFile 严格拒绝超过上限的文件
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("xray")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("1234567890")); err != nil {
		t.Fatal(err)
	}
	_ = zw.Close()
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), "xray")
	if err := extractFile(zr.File[0], dst, 0o755, 5); err == nil || !strings.Contains(err.Error(), "exceeds size limit") {
		t.Fatalf("expected size limit error, got %v", err)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("oversized extracted file should be removed, stat err = %v", err)
	}
}

func TestTailUTF8Safe(t *testing.T) {
	s := "错误信息：你好世界中文测试"
	got := tail(s, 7)
	if !utf8.ValidString(got) {
		t.Fatalf("tail produced invalid UTF-8: %q", got)
	}
	if !strings.HasPrefix(got, "…") {
		t.Fatalf("expected ellipsis prefix: %q", got)
	}
}

func TestRenderAcmeInbounds(t *testing.T) {
	msg := loadDesired(t, "desired-state-acme.json")
	if _, err := Render(msg.State, testOptions(t)); err == nil || !strings.Contains(err.Error(), "acme certificate is not available") {
		t.Fatalf("expected missing acme certificate error, got %v", err)
	}
	cfg, err := Render(msg.State, Options{AcmeCert: "/state/tls/acme-1.crt", AcmeKey: "/state/tls/acme-1.key"})
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(cfg), `"/state/tls/acme-1.crt"`); n != 3 {
		t.Fatalf("acme certificate used by %d inbounds: %s", n, cfg)
	}
}

func TestRenderTLSInbounds(t *testing.T) {
	msg := loadDesired(t, "desired-state-tls.json")
	// 没有自签证书时不能渲染 TLS 入站
	if _, err := Render(msg.State, Options{}); err == nil || !strings.Contains(err.Error(), "self-signed") {
		t.Fatalf("expected missing certificate error, got %v", err)
	}
	opts := Options{SelfSignedCert: "/state/tls/self-signed.crt", SelfSignedKey: "/state/tls/self-signed.key"}
	cfg, err := Render(msg.State, opts)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Inbounds []struct {
			Protocol string         `json:"protocol"`
			Settings map[string]any `json:"settings"`
			Stream   map[string]any `json:"streamSettings"`
		} `json:"inbounds"`
	}
	if err := json.Unmarshal(cfg, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Inbounds) != 4 {
		t.Fatalf("inbounds = %d", len(got.Inbounds))
	}
	hy := got.Inbounds[1]
	if hy.Protocol != "hysteria" || hy.Stream["network"] != "hysteria" {
		t.Fatalf("hysteria inbound = %+v", hy)
	}
	client := hy.Settings["clients"].([]any)[0].(map[string]any)
	if client["auth"] != "c1b2d3e4-0000-4000-8000-000000000001" || client["email"] != "01JDV7Q4ZB8M6N1K2P3R4S5T71" {
		t.Fatalf("hysteria client = %v", client)
	}
	tls := hy.Stream["tlsSettings"].(map[string]any)
	cert := tls["certificates"].([]any)[0].(map[string]any)
	if cert["certificateFile"] != opts.SelfSignedCert || cert["keyFile"] != opts.SelfSignedKey {
		t.Fatalf("certificates = %v", cert)
	}
	xhttp := got.Inbounds[2]
	if xhttp.Stream["xhttpSettings"].(map[string]any)["path"] != "/a1b2c3" {
		t.Fatalf("xhttp = %v", xhttp.Stream)
	}
	// XHTTP 与 WS 上的用户不能带 flow
	for _, in := range got.Inbounds[2:] {
		c := in.Settings["clients"].([]any)[0].(map[string]any)
		if _, ok := c["flow"]; ok {
			t.Fatalf("unexpected flow on %v", in.Stream["network"])
		}
	}
	if got.Inbounds[3].Stream["wsSettings"].(map[string]any)["path"] != "/ws" {
		t.Fatalf("ws = %v", got.Inbounds[3].Stream)
	}
}

func TestRenderOutboundsRoutingAndRelay(t *testing.T) {
	msg := loadDesired(t, "desired-state-outbounds.json")
	cfg, err := Render(msg.State, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(cfg, &got); err != nil {
		t.Fatal(err)
	}

	// 仅落地节点（0 用户 + 1 中继凭据）：clients 含 relay: 前缀的中继凭据
	in := got["inbounds"].([]any)[0].(map[string]any)
	clients := in["settings"].(map[string]any)["clients"].([]any)
	if len(clients) != 1 {
		t.Fatalf("clients = %d, want 1 relay credential", len(clients))
	}
	rc := clients[0].(map[string]any)
	if rc["email"] != "relay:01JDV7Q4ZB8M6N1K2P3R4S5TB1" || rc["id"] != "c1b2d3e4-0000-4000-8000-0000000000cc" || rc["flow"] != "xtls-rprx-vision" {
		t.Fatalf("relay client = %v", rc)
	}

	// 第 5 层默认出站排序：defaultOutbound (01JDV7Q4ZB8M6N1K2P3R4S5TA4) 在首位
	outbounds := got["outbounds"].([]any)
	if len(outbounds) != 7 {
		t.Fatalf("outbounds = %d, want 7 (2 builtin + 5 custom)", len(outbounds))
	}
	first := outbounds[0].(map[string]any)
	if first["tag"] != "01JDV7Q4ZB8M6N1K2P3R4S5TA4" || first["protocol"] != "vless" {
		t.Fatalf("first outbound = %v, want defaultOutbound", first)
	}
	// 验证 wireguard、socks、http TLS、hysteria2 字段
	byTag := map[string]map[string]any{}
	for _, raw := range outbounds {
		o := raw.(map[string]any)
		byTag[o["tag"].(string)] = o
	}
	wg := byTag["01JDV7Q4ZB8M6N1K2P3R4S5TA1"]["settings"].(map[string]any)
	if wg["mtu"].(float64) != 1280 || len(wg["reserved"].([]any)) != 3 {
		t.Fatalf("wg settings = %v", wg)
	}
	httpOut := byTag["01JDV7Q4ZB8M6N1K2P3R4S5TA3"]
	httpTLS := httpOut["streamSettings"].(map[string]any)["tlsSettings"].(map[string]any)
	if httpTLS["pinnedPeerCertSha256"] == "" {
		t.Fatalf("http tls missing pin: %v", httpTLS)
	}
	hyOut := byTag["01JDV7Q4ZB8M6N1K2P3R4S5TA5"]
	if hyOut["protocol"] != "hysteria" {
		t.Fatalf("hysteria outbound protocol = %v", hyOut["protocol"])
	}
	hyStream := hyOut["streamSettings"].(map[string]any)
	if hyStream["hysteriaSettings"].(map[string]any)["auth"] != "c1b2d3e4-0000-4000-8000-0000000000bb" {
		t.Fatalf("hysteria auth = %v", hyStream["hysteriaSettings"])
	}

	// 路由：第 1 层 API 封禁 -> 第 2 层 private & bt -> 第 3/4 层自定义规则，含 ips 自动切 IPIfNonMatch
	routing := got["routing"].(map[string]any)
	if routing["domainStrategy"] != "IPIfNonMatch" {
		t.Fatalf("domainStrategy = %v, want IPIfNonMatch", routing["domainStrategy"])
	}
	rules := routing["rules"].([]any)
	if len(rules) != 5 {
		t.Fatalf("rules len = %d, want 5 (api + private + bt + 2 custom)", len(rules))
	}
	if rules[0].(map[string]any)["port"] != "10085" || rules[0].(map[string]any)["outboundTag"] != "block" {
		t.Fatalf("layer 1 must block api: %v", rules[0])
	}
	if rules[3].(map[string]any)["outboundTag"] != "01JDV7Q4ZB8M6N1K2P3R4S5TA1" {
		t.Fatalf("custom rule 1 = %v", rules[3])
	}
	if rules[4].(map[string]any)["outboundTag"] != "direct" {
		t.Fatalf("custom rule 2 = %v", rules[4])
	}

	// 含自定义出站且开启 BlockPrivate 时切为 IPIfNonMatch（防止域名解析到回环/私网绕过第 1/2 层封禁）
	msg.State.RoutingRules = msg.State.RoutingRules[:1]
	cfg2, err := Render(msg.State, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var got2 map[string]any
	_ = json.Unmarshal(cfg2, &got2)
	if got2["routing"].(map[string]any)["domainStrategy"] != "IPIfNonMatch" {
		t.Fatalf("domainStrategy with custom outbounds + BlockPrivate = %v, want IPIfNonMatch", got2["routing"].(map[string]any)["domainStrategy"])
	}
	// 关闭 BlockPrivate 且不含 ips 规则时保持 AsIs，且第 1 层仍封禁 0.0.0.0/8 与 ::/128
	noPriv := msg.State
	noPriv.Routing.BlockPrivate = false
	cfg3, err := Render(noPriv, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var got3 map[string]any
	_ = json.Unmarshal(cfg3, &got3)
	if got3["routing"].(map[string]any)["domainStrategy"] != "AsIs" {
		t.Fatalf("domainStrategy without ips & BlockPrivate=false = %v, want AsIs", got3["routing"].(map[string]any)["domainStrategy"])
	}
	layer1IPs := got3["routing"].(map[string]any)["rules"].([]any)[0].(map[string]any)["ip"].([]any)
	hasUnspecifiedV4, hasUnspecifiedV6 := false, false
	for _, raw := range layer1IPs {
		if raw == "0.0.0.0/8" {
			hasUnspecifiedV4 = true
		}
		if raw == "::/128" {
			hasUnspecifiedV6 = true
		}
	}
	if !hasUnspecifiedV4 || !hasUnspecifiedV6 {
		t.Fatalf("layer-1 apiLoopbackCIDRs missing unspecified CIDRs: %v", layer1IPs)
	}

	// 未知默认出站报错
	bad := msg.State
	bad.DefaultOutbound = "missing"
	if _, err := Render(bad, Options{}); err == nil {
		t.Fatal("expected error for unknown defaultOutbound")
	}
}

func TestRenderDiagLoopbackInbound(t *testing.T) {
	msg := loadDesired(t, "desired-state-outbounds.json")
	diagCfg := &DiagProbeConfig{
		Port:     45678,
		Token:    "0123456789abcdef0123456789abcdef",
		Password: "fedcba9876543210fedcba9876543210",
	}
	cfg, err := Render(msg.State, Options{Diag: diagCfg})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(cfg, &got); err != nil {
		t.Fatal(err)
	}

	// 检查 __airnode_diag 入站仅监听 127.0.0.1 且带密码认证与账号列表
	inbounds := got["inbounds"].([]any)
	diagIn := inbounds[len(inbounds)-1].(map[string]any)
	if diagIn["tag"] != DiagInboundTag || diagIn["listen"] != "127.0.0.1" || int(diagIn["port"].(float64)) != 45678 || diagIn["protocol"] != "socks" {
		t.Fatalf("diag inbound = %v", diagIn)
	}
	settings := diagIn["settings"].(map[string]any)
	if settings["auth"] != "password" || int(settings["userLevel"].(float64)) != 1 {
		t.Fatalf("diag settings = %v", settings)
	}
	accounts := settings["accounts"].([]any)
	if len(accounts) != 1+len(msg.State.Outbounds) {
		t.Fatalf("diag accounts = %d, want %d", len(accounts), 1+len(msg.State.Outbounds))
	}

	// 第 1 层路由与 direct finalRules 均同时封禁 10085 与 diagPort
	rules := got["routing"].(map[string]any)["rules"].([]any)
	layer1 := rules[0].(map[string]any)
	if layer1["port"] != "10085,45678" || layer1["outboundTag"] != "block" {
		t.Fatalf("layer 1 must block api and diag port: %v", layer1)
	}
	var directOut map[string]any
	for _, raw := range got["outbounds"].([]any) {
		o := raw.(map[string]any)
		if o["tag"] == "direct" {
			directOut = o
			break
		}
	}
	finalRules := directOut["settings"].(map[string]any)["finalRules"].([]any)
	if finalRules[0].(map[string]any)["port"] != "10085,45678" {
		t.Fatalf("direct finalRules[0] = %v", finalRules[0])
	}

	// 诊断分发规则出现在自定义规则之前，且末尾带兜底 block
	foundDirectDispatch := false
	foundFallbackBlock := false
	for _, raw := range rules {
		r := raw.(map[string]any)
		inTags, ok := r["inboundTag"].([]any)
		if !ok || len(inTags) != 1 || inTags[0] != DiagInboundTag {
			continue
		}
		if users, ok := r["user"].([]any); ok && len(users) == 1 && users[0] == diagCfg.Username("direct") && r["outboundTag"] == "direct" {
			foundDirectDispatch = true
		}
		if _, hasUser := r["user"]; !hasUser && r["outboundTag"] == "block" {
			foundFallbackBlock = true
		}
	}
	if !foundDirectDispatch || !foundFallbackBlock {
		t.Fatalf("missing diag dispatch (%v) or fallback block (%v)", foundDirectDispatch, foundFallbackBlock)
	}
}
