package xray

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

func TestAlterInboundEncoding(t *testing.T) {
	op := typedMessage(typeAddUser, addUserOperation(user("u1", typedMessage(typeVless, vlessAccount("id-1", "xtls-rprx-vision")))))
	req := alterInboundRequest("in1", op)

	// 逐层解码，确认字段编号与嵌套结构
	fields := map[protowire.Number][]byte{}
	if err := eachField(req, func(n protowire.Number, _ protowire.Type, v []byte) error { fields[n] = v; return nil }); err != nil {
		t.Fatal(err)
	}
	if string(fields[1]) != "in1" {
		t.Fatalf("tag = %q", fields[1])
	}
	tm := map[protowire.Number][]byte{}
	_ = eachField(fields[2], func(n protowire.Number, _ protowire.Type, v []byte) error { tm[n] = v; return nil })
	if string(tm[1]) != typeAddUser {
		t.Fatalf("type = %q", tm[1])
	}
	// AddUserOperation.user → User
	var u []byte
	_ = eachField(tm[2], func(n protowire.Number, _ protowire.Type, v []byte) error { u = v; return nil })
	emails, err := parseUserEmails(appendMessage(nil, 1, u))
	if err != nil || !slices.Equal(emails, []string{"u1"}) {
		t.Fatalf("emails = %v %v", emails, err)
	}
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// 对真实 Xray 校验手工编码的 AlterInbound：
//
//	XRAY_BIN=/path/to/xray go test ./internal/xray -run TestAPIAgainstRealXray
func TestAPIAgainstRealXray(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set")
	}
	msg := loadDesired(t, "desired-state.json")
	msg.State.Inbounds[0].Port = freePort(t)
	// 加上 Hysteria2 入站，校验其账号类型的手工编码
	hy := loadDesired(t, "desired-state-tls.json").State.Inbounds[1]
	hy.Port = freePort(t)
	msg.State.Inbounds = append(msg.State.Inbounds, hy)
	cfg, err := Render(msg.State, testOptions(t))
	if err != nil {
		t.Fatal(err)
	}
	// 测试时 API 改用空闲端口，避免与本机已有的 Xray 冲突
	apiAddr := fmt.Sprintf("127.0.0.1:%d", freePort(t))
	var obj map[string]any
	_ = json.Unmarshal(cfg, &obj)
	obj["api"].(map[string]any)["listen"] = apiAddr
	cfg, _ = json.Marshal(obj)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "run", "-c", path)
	cmd.Env = assetEnv(bin)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })

	api, err := DialAPI(apiAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer api.Close()
	ctx := context.Background()
	tag := msg.State.Inbounds[0].Tag

	var emails []string
	for i := 0; i < 50; i++ {
		if emails, err = api.InboundUserEmails(ctx, tag); err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	if len(emails) != 2 {
		t.Fatalf("initial users = %v", emails)
	}

	if err := api.AddVlessUser(ctx, tag, "new-user", "c1b2d3e4-0000-4000-8000-0000000000ff", "xtls-rprx-vision"); err != nil {
		t.Fatal(err)
	}
	emails, _ = api.InboundUserEmails(ctx, tag)
	if !slices.Contains(emails, "new-user") {
		t.Fatalf("user not added: %v", emails)
	}
	if err := api.AddVlessUser(ctx, tag, "new-user", "c1b2d3e4-0000-4000-8000-0000000000ee", "xtls-rprx-vision"); err == nil {
		t.Fatal("adding an existing email should fail")
	}
	if err := api.RemoveUser(ctx, tag, "new-user"); err != nil {
		t.Fatal(err)
	}
	if err := api.RemoveUser(ctx, tag, "01JDV7Q4ZB8M6N1K2P3R4S5T71"); err != nil {
		t.Fatal(err)
	}
	emails, _ = api.InboundUserEmails(ctx, tag)
	if !slices.Equal(emails, []string{"01JDV7Q4ZB8M6N1K2P3R4S5T72"}) {
		t.Fatalf("users after remove = %v", emails)
	}

	// Hysteria2：热增删用户
	if err := api.AddHysteriaUser(ctx, hy.Tag, "hy-user", "c1b2d3e4-0000-4000-8000-0000000000aa"); err != nil {
		t.Fatal(err)
	}
	emails, _ = api.InboundUserEmails(ctx, hy.Tag)
	if !slices.Contains(emails, "hy-user") || len(emails) != 3 {
		t.Fatalf("hysteria users = %v", emails)
	}
	if err := api.RemoveUser(ctx, hy.Tag, "hy-user"); err != nil {
		t.Fatal(err)
	}
	emails, _ = api.InboundUserEmails(ctx, hy.Tag)
	if slices.Contains(emails, "hy-user") {
		t.Fatalf("hysteria user not removed: %v", emails)
	}

	// StatsService：手工编码的 QueryStats 能被真实 Xray 接受（还没有流量时结果为空）
	if _, err := api.QueryUserTraffic(ctx, true); err != nil {
		t.Fatal(err)
	}
}
