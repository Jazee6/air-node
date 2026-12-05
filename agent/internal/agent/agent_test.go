package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

type fakeXray struct {
	mu      sync.Mutex
	applied []protocol.DesiredState
	fail    bool
	// err 在记录之后返回（例如 *xray.VersionError：其余部分已生效）
	err error
	// stops 是 Stop 的调用次数；stopped 为 true 时直到下一次 Apply 都不在运行
	stops   int
	stopped bool
}

func (f *fakeXray) Stop() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stops++
	f.stopped = true
}

func (f *fakeXray) Apply(_ context.Context, s protocol.DesiredState) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail {
		return errors.New("boom")
	}
	f.applied = append(f.applied, s)
	f.stopped = false
	return f.err
}
func (f *fakeXray) Version() *string { v := "v26.11.9"; return &v }
func (f *fakeXray) Running() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.stopped
}

// 假的控制面：校验签名，然后把收到的消息转交给测试
type fakeControlPlane struct {
	pub  ed25519.PublicKey
	recv chan map[string]any
	send chan any
}

func (cp *fakeControlPlane) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ts, _ := strconv.ParseInt(r.Header.Get(protocol.HeaderTimestamp), 10, 64)
	sig, _ := base64.RawURLEncoding.DecodeString(r.Header.Get(protocol.HeaderSignature))
	payload := protocol.SigningPayload(r.Header.Get(protocol.HeaderNode), ts, r.URL.Path)
	if r.URL.Path != protocol.ConnectPath || !ed25519.Verify(cp.pub, []byte(payload), sig) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	ws, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ctx := r.Context()
	go func() {
		for v := range cp.send {
			data, _ := json.Marshal(v)
			if err := ws.Write(ctx, websocket.MessageText, data); err != nil {
				return
			}
		}
		// 关闭 send 即断开连接，用于测试重连
		_ = ws.Close(websocket.StatusGoingAway, "bye")
	}()
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		if string(data) == protocol.HeartbeatPing {
			_ = ws.Write(ctx, websocket.MessageText, []byte(protocol.HeartbeatPong))
			continue
		}
		var m map[string]any
		_ = json.Unmarshal(data, &m)
		cp.recv <- m
	}
}

func next(t *testing.T, ch chan map[string]any, typ string) map[string]any {
	t.Helper()
	for {
		select {
		case m := <-ch:
			if m["type"] == "status" && typ != "status" {
				continue
			}
			if m["type"] != typ {
				t.Fatalf("got %v, want type %s", m, typ)
			}
			return m
		case <-time.After(5 * time.Second):
			t.Fatalf("timeout waiting for %s", typ)
		}
	}
}

func state(port int) protocol.DesiredState {
	return protocol.DesiredState{
		XrayVersion: "v26.11.9",
		Routing:     protocol.RoutingPolicy{BlockPrivate: true},
		Inbounds:    []protocol.Inbound{{Tag: "in1", Protocol: "vless", Port: port}},
		Users:       []protocol.User{},
	}
}

func TestAgentSyncsWithControlPlane(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 16), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()
	defer close(cp.send)

	dir := t.TempDir()
	xr := &fakeXray{}
	a := &Agent{
		ID:       &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir: dir,
		Xray:     xr,
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),

		RetryInterval: 200 * time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	hello := next(t, cp.recv, "hello")
	if hello["revision"].(float64) != 0 || hello["protocolVersion"].(float64) != 1 {
		t.Fatalf("hello = %v", hello)
	}

	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: state(443)}
	ack := next(t, cp.recv, "ack")
	if ack["ok"] != true || ack["revision"].(float64) != 1 {
		t.Fatalf("ack = %v", ack)
	}

	// 连续的 patch 直接应用
	cp.send <- protocol.Patch{Type: "patch", ID: "p1", BaseRevision: 1, Revision: 2, Ops: []protocol.PatchOp{
		{Op: "upsert_user", User: &protocol.User{ID: "u1", Credential: "c1", PeriodStart: 1000}},
	}}
	ack = next(t, cp.recv, "ack")
	if ack["revision"].(float64) != 2 {
		t.Fatalf("ack = %v", ack)
	}
	xr.mu.Lock()
	if last := xr.applied[len(xr.applied)-1]; len(last.Users) != 1 || last.Users[0].ID != "u1" {
		t.Fatalf("patch not applied: %+v", last)
	}
	xr.mu.Unlock()

	// 不连续的 patch：重新发送 hello 请求全量同步
	cp.send <- protocol.Patch{Type: "patch", ID: "p2", BaseRevision: 7, Revision: 8, Ops: nil}
	if h := next(t, cp.recv, "hello"); h["revision"].(float64) != 2 {
		t.Fatalf("hello = %v", h)
	}

	// 应用失败时 ack 报错且 revision 不变
	xr.mu.Lock()
	xr.fail = true
	xr.mu.Unlock()
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d3", Revision: 3, State: state(8443)}
	ack = next(t, cp.recv, "ack")
	if ack["ok"] != false || ack["revision"].(float64) != 2 {
		t.Fatalf("ack = %v", ack)
	}

	// 失败后定时重试，恢复后成功
	xr.mu.Lock()
	xr.fail = false
	xr.mu.Unlock()
	ack = next(t, cp.recv, "ack")
	if ack["ok"] != true || ack["revision"].(float64) != 3 {
		t.Fatalf("retry ack = %v", ack)
	}

	// 已应用的状态落盘，权限 0600
	info, err := os.Stat(dir + "/" + appliedFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("applied file: %v %v", err, info)
	}

	status := next(t, cp.recv, "status")
	if status["xray"].(map[string]any)["running"] != true {
		t.Fatalf("status = %v", status)
	}
}

func TestApplyPatch(t *testing.T) {
	s := state(443)
	s.Users = []protocol.User{{ID: "a", Credential: "1"}, {ID: "b", Credential: "2"}}
	out, err := ApplyPatch(s, []protocol.PatchOp{
		{Op: "upsert_user", User: &protocol.User{ID: "a", Credential: "9"}},
		{Op: "remove_user", UserID: "b"},
		{Op: "upsert_user", User: &protocol.User{ID: "c", Credential: "3"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Users) != 2 || out.Users[0].Credential != "9" || out.Users[1].ID != "c" {
		t.Fatalf("users = %+v", out.Users)
	}
	if len(s.Users) != 2 || s.Users[1].ID != "b" {
		t.Fatal("original state must not be modified")
	}
	if _, err := ApplyPatch(s, []protocol.PatchOp{{Op: "nope"}}); err == nil {
		t.Fatal("expected error")
	}
}

func TestConnectURL(t *testing.T) {
	if got := connectURL("https://cp.example/"); got != "wss://cp.example/agent/v1/connect" {
		t.Fatal(got)
	}
	if got := connectURL("http://localhost:5173"); got != "ws://localhost:5173/agent/v1/connect" {
		t.Fatal(got)
	}
}

// 应用很慢时（例如首次下载 Xray）断连，不得中断进行中的应用；重连后照常回执
type blockingXray struct {
	started chan context.Context
	release chan struct{}
}

func (b *blockingXray) Apply(ctx context.Context, _ protocol.DesiredState) error {
	b.started <- ctx
	select {
	case <-b.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (b *blockingXray) Version() *string { return nil }
func (b *blockingXray) Running() bool    { return false }
func (b *blockingXray) Stop()            {}

func TestSlowApplySurvivesReconnect(t *testing.T) {
	key, _ := identity.NewKey()
	xr := &blockingXray{started: make(chan context.Context, 1), release: make(chan struct{})}
	reconnected := make(chan struct{})
	acks := make(chan map[string]any, 4)
	var conns atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		ctx := r.Context()
		n := conns.Add(1)
		if _, _, err := ws.Read(ctx); err != nil { // hello
			return
		}
		if n == 1 {
			data, _ := json.Marshal(protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: state(443)})
			_ = ws.Write(ctx, websocket.MessageText, data)
			// 等 Agent 开始应用后立即断开
			time.Sleep(200 * time.Millisecond)
			return
		}
		close(reconnected)
		for {
			_, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			var m map[string]any
			if json.Unmarshal(data, &m) == nil && m["type"] == "ack" {
				acks <- m
			}
		}
	}))
	defer srv.Close()

	a := &Agent{
		ID:       &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir: t.TempDir(),
		Xray:     xr,
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	var applyCtx context.Context
	select {
	case applyCtx = <-xr.started:
	case <-time.After(5 * time.Second):
		t.Fatal("apply not started")
	}
	select {
	case <-reconnected:
	case <-time.After(5 * time.Second):
		t.Fatal("agent did not reconnect while applying")
	}
	if applyCtx.Err() != nil {
		t.Fatal("apply context was cancelled by the disconnect")
	}
	close(xr.release)
	select {
	case ack := <-acks:
		if ack["ok"] != true || ack["revision"].(float64) != 1 {
			t.Fatalf("ack = %v", ack)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no ack after reconnect")
	}
}

func TestEffectiveAndNextExpiry(t *testing.T) {
	now := time.UnixMilli(10_000)
	past, future, far := int64(10_000), int64(10_500), int64(10_000+int64(time.Hour/time.Millisecond))
	st := protocol.DesiredState{Users: []protocol.User{
		{ID: "expired", ExpiresAt: &past},
		{ID: "soon", ExpiresAt: &future},
		{ID: "later", ExpiresAt: &far},
		{ID: "forever"},
	}}
	eff := Effective(st, now)
	if len(eff.Users) != 3 || eff.Users[0].ID != "soon" {
		t.Fatalf("effective = %v", eff.Users)
	}
	if len(st.Users) != 4 {
		t.Fatal("Effective must not modify the input")
	}
	if d, ok := NextExpiry(st.Users, now); !ok || d != 500*time.Millisecond {
		t.Fatalf("next = %v %v", d, ok)
	}
	if d, ok := NextExpiry([]protocol.User{{ID: "later", ExpiresAt: &far}}, now); !ok || d != time.Minute {
		t.Fatalf("next expiry must be capped: %v", d)
	}
	if _, ok := NextExpiry([]protocol.User{{ID: "forever"}}, now); ok {
		t.Fatal("no expiry expected")
	}
}

// ADR-0004：与控制面断连时，到期的用户仍会在本地被移除，已应用的 revision 不变
func TestLocalExpiryWhileDisconnected(t *testing.T) {
	key, _ := identity.NewKey()
	dir := t.TempDir()
	expires := time.Now().Add(300 * time.Millisecond).UnixMilli()
	st := state(443)
	st.Users = []protocol.User{{ID: "u1", Credential: "c1", ExpiresAt: &expires}, {ID: "u2", Credential: "c2"}}
	raw, _ := json.Marshal(applied{Revision: 7, State: &st})
	if err := os.WriteFile(dir+"/"+appliedFile, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	xr := &fakeXray{}
	a := &Agent{
		// 不可达的控制面
		ID:       &identity.Identity{Server: "http://127.0.0.1:1", NodeID: "node1", PrivateKey: key},
		StateDir: dir,
		Xray:     xr,
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	deadline := time.Now().Add(3 * time.Second)
	for {
		xr.mu.Lock()
		n := len(xr.applied)
		var last protocol.DesiredState
		if n > 0 {
			last = xr.applied[n-1]
		}
		xr.mu.Unlock()
		if n >= 2 {
			if len(last.Users) != 1 || last.Users[0].ID != "u2" {
				t.Fatalf("users after expiry = %v", last.Users)
			}
			break
		}
		if n == 1 && len(last.Users) != 2 {
			t.Fatalf("initial users = %v", last.Users)
		}
		if time.Now().After(deadline) {
			t.Fatal("expired user was not removed locally")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if a.revision() != 7 {
		t.Fatalf("revision = %d, want 7", a.revision())
	}
}

type fakeCSR struct{ hostnames []string }

func (f *fakeCSR) NewCSR(hostnames []string) (string, error) {
	f.hostnames = hostnames
	return "-----BEGIN CERTIFICATE REQUEST-----\nZmFrZQ==\n-----END CERTIFICATE REQUEST-----\n", nil
}

// 正在应用（例如下载 Xray）时也要立即回复 csr_request：控制面只等待有限的时间
func TestCSRRequestAnsweredDuringSlowApply(t *testing.T) {
	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 16), send: make(chan any, 16)}
	srv := httptest.NewServer(cp)
	defer srv.Close()
	defer close(cp.send)

	xr := &blockingXray{started: make(chan context.Context, 1), release: make(chan struct{})}
	defer close(xr.release)
	csr := &fakeCSR{}
	a := &Agent{
		ID:       &identity.Identity{Server: srv.URL, NodeID: "node1", PrivateKey: key},
		StateDir: t.TempDir(),
		Xray:     xr,
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		CSR:      csr,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	next(t, cp.recv, "hello")
	cp.send <- protocol.DesiredStateMessage{Type: "desired_state", ID: "d1", Revision: 1, State: state(443)}
	select {
	case <-xr.started:
	case <-time.After(5 * time.Second):
		t.Fatal("apply not started")
	}
	cp.send <- protocol.CsrRequest{Type: "csr_request", ID: "r1", Hostnames: []string{"a.example.com"}}
	reply := next(t, cp.recv, "csr")
	if reply["requestId"] != "r1" || csr.hostnames[0] != "a.example.com" {
		t.Fatalf("csr = %v", reply)
	}
}
