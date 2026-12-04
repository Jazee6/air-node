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
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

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
	raw, _ := os.ReadFile("../../../packages/protocol/fixtures/desired-state.json")
	var msg protocol.DesiredStateMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatal(err)
	}
	for _, routing := range []protocol.RoutingPolicy{{BlockPrivate: true}, {BlockPrivate: false, BlockBittorrent: true}} {
		msg.State.Routing = routing
		cfg, err := Render(msg.State)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, cfg, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := testConfig(context.Background(), bin, path); err != nil {
			t.Fatalf("routing %+v: %v", routing, err)
		}
	}
}

func TestRender(t *testing.T) {
	raw, _ := os.ReadFile("../../../packages/protocol/fixtures/desired-state.json")
	var msg protocol.DesiredStateMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatal(err)
	}
	cfg, err := Render(msg.State)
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
	if len(rules) != 1 {
		t.Errorf("rules = %v, want only private block", rules)
	}

	msg.State.Routing = protocol.RoutingPolicy{BlockPrivate: false, BlockBittorrent: true}
	cfg, _ = Render(msg.State)
	if !strings.Contains(string(cfg), `"bittorrent"`) || !strings.Contains(string(cfg), `"action": "allow"`) {
		t.Errorf("routing not rendered: %s", cfg)
	}

	msg.State.Inbounds[0].Security.Type = "tls"
	if _, err := Render(msg.State); err == nil {
		t.Error("expected unsupported security error")
	}
}
