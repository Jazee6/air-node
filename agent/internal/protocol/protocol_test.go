package protocol

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

// golden fixtures 与 packages/protocol 共用
const fixtureDir = "../../../packages/protocol/fixtures"

func fixtureTypes() map[string]func() any {
	return map[string]func() any{
		"hello.json":                        func() any { return &Hello{} },
		"hello-fresh.json":                  func() any { return &Hello{} },
		"desired-state.json":                func() any { return &DesiredStateMessage{} },
		"desired-state-tls.json":            func() any { return &DesiredStateMessage{} },
		"desired-state-acme.json":           func() any { return &DesiredStateMessage{} },
		"csr-request.json":                  func() any { return &CsrRequest{} },
		"upgrade-agent.json":                func() any { return &UpgradeAgent{} },
		"csr.json":                          func() any { return &Csr{} },
		"hello-cert.json":                   func() any { return &Hello{} },
		"hello-v2.json":                     func() any { return &Hello{} },
		"desired-state-outbounds.json":      func() any { return &DesiredStateMessage{} },
		"patch.json":                        func() any { return &Patch{} },
		"ack-ok.json":                       func() any { return &Ack{} },
		"ack-error.json":                    func() any { return &Ack{} },
		"status.json":                       func() any { return &Status{} },
		"enroll-request.json":               func() any { return &EnrollRequest{} },
		"enroll-request-tuning.json":        func() any { return &EnrollRequest{} },
		"desired-state-tuning.json":         func() any { return &DesiredStateMessage{} },
		"status-helper.json":                func() any { return &Status{} },
		"enroll-response.json":              func() any { return &EnrollResponse{} },
		"usage-flush.json":                  func() any { return &UsageFlush{} },
		"usage-flush-ack.json":              func() any { return &UsageFlushAck{} },
		"request-live-usage.json":           func() any { return &RequestLiveUsage{} },
		"live-usage.json":                   func() any { return &LiveUsage{} },
		"desired-state-node-traffic.json":   func() any { return &DesiredStateMessage{} },
		"status-node-traffic.json":          func() any { return &Status{} },
		"status-node-traffic-error.json":    func() any { return &Status{} },
		"desired-state-ip-limit.json":       func() any { return &DesiredStateMessage{} },
		"status-ip-limit.json":              func() any { return &Status{} },
		"ip-limit-event.json":               func() any { return &IPLimitEvent{} },
		"run-diagnostic.json":               func() any { return &RunDiagnostic{} },
		"start-diagnostic.json":             func() any { return &StartDiagnostic{} },
		"diagnostic-accepted.json":          func() any { return &DiagnosticAccepted{} },
		"diagnostic-result-logs.json":       func() any { return &DiagnosticResult{} },
		"diagnostic-result-self-check.json": func() any { return &DiagnosticResult{} },
		"diagnostic-result-ping.json":       func() any { return &DiagnosticResult{} },
		"diagnostic-result-streaming.json":  func() any { return &DiagnosticResult{} },
		"diagnostic-result-speedtest.json":  func() any { return &DiagnosticResult{} },
	}
}

func TestFixturesAreAllRegistered(t *testing.T) {
	entries, err := os.ReadDir(fixtureDir)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, e := range entries {
		if filepath.Ext(e.Name()) == ".json" {
			got = append(got, e.Name())
		}
	}
	var want []string
	for name := range fixtureTypes() {
		want = append(want, name)
	}
	sort.Strings(got)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("fixtures = %v, registered = %v", got, want)
	}
}

// 每个 fixture 解码为 Go 结构体再编码，语义上必须与原 JSON 相同（不丢字段、不多字段）
func TestFixturesRoundTrip(t *testing.T) {
	for name, newValue := range fixtureTypes() {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(fixtureDir, name))
			if err != nil {
				t.Fatal(err)
			}
			value := newValue()
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(value); err != nil {
				t.Fatalf("decode: %v", err)
			}
			encoded, err := json.Marshal(value)
			if err != nil {
				t.Fatal(err)
			}
			var want, got any
			_ = json.Unmarshal(raw, &want)
			_ = json.Unmarshal(encoded, &got)
			if !reflect.DeepEqual(want, got) {
				t.Fatalf("round trip mismatch\nwant %s\ngot  %s", raw, encoded)
			}
		})
	}
}

func TestDecodeControl(t *testing.T) {
	raw, _ := os.ReadFile(filepath.Join(fixtureDir, "patch.json"))
	msg, err := DecodeControl(raw)
	if err != nil {
		t.Fatal(err)
	}
	p, ok := msg.(*Patch)
	if !ok || p.BaseRevision != 4 || len(p.Ops) != 2 {
		t.Fatalf("unexpected %#v", msg)
	}
	raw, _ = os.ReadFile(filepath.Join(fixtureDir, "usage-flush-ack.json"))
	msg, err = DecodeControl(raw)
	if err != nil {
		t.Fatal(err)
	}
	if a, ok := msg.(*UsageFlushAck); !ok || a.LedgerEpoch == "" || len(a.Entries) != 1 {
		t.Fatalf("unexpected %#v", msg)
	}
	raw, _ = os.ReadFile(filepath.Join(fixtureDir, "run-diagnostic.json"))
	msg, err = DecodeControl(raw)
	if err != nil {
		t.Fatal(err)
	}
	if r, ok := msg.(*RunDiagnostic); !ok || r.Kind != DiagnosticOutboundPing {
		t.Fatalf("unexpected %#v", msg)
	}
	raw, _ = os.ReadFile(filepath.Join(fixtureDir, "start-diagnostic.json"))
	msg, err = DecodeControl(raw)
	if err != nil {
		t.Fatal(err)
	}
	if s, ok := msg.(*StartDiagnostic); !ok || s.Kind != DiagnosticStreamingUnlock || s.JobID == "" {
		t.Fatalf("unexpected %#v", msg)
	}
	if _, err := DecodeControl([]byte(`{"type":"nope"}`)); err == nil {
		t.Fatal("expected error for unknown type")
	}
}

func TestStatusOnlineIPsJSON(t *testing.T) {
	// nil -> 省略 onlineIps
	rawNil, err := json.Marshal(Status{Type: "status", ID: "s1"})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(rawNil, &m); err != nil {
		t.Fatal(err)
	}
	if _, ok := m["onlineIps"]; ok {
		t.Fatalf("expected onlineIps omitted, got %s", rawNil)
	}

	// 指向空 map -> 序列化为 {} 且反序列化回非 nil 空 map
	empty := map[string]int{}
	rawEmpty, err := json.Marshal(Status{Type: "status", ID: "s2", OnlineIPs: &empty})
	if err != nil {
		t.Fatal(err)
	}
	m = nil
	if err := json.Unmarshal(rawEmpty, &m); err != nil {
		t.Fatal(err)
	}
	ips, ok := m["onlineIps"].(map[string]any)
	if !ok || len(ips) != 0 {
		t.Fatalf("expected onlineIps: {}, got %s", rawEmpty)
	}
	var decoded Status
	if err := json.Unmarshal(rawEmpty, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.OnlineIPs == nil || len(*decoded.OnlineIPs) != 0 {
		t.Fatalf("expected non-nil empty map after unmarshal, got %#v", decoded.OnlineIPs)
	}
}

func TestSigningPayload(t *testing.T) {
	if got := SigningPayload("n1", 1700000000, ConnectPath); got != "n1|1700000000|/agent/v1/connect" {
		t.Fatal(got)
	}
}
