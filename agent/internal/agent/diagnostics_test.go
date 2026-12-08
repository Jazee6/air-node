package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/diag"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

type diagFakeXray struct {
	fakeXray
	logs string
	diag *xray.DiagProbeConfig
}

func (f *diagFakeXray) Logs() (string, bool)             { return f.logs, false }
func (f *diagFakeXray) DiagProbe() *xray.DiagProbeConfig { return f.diag }

func TestAgentDiagnosticsSyncAndAsyncConcurrencyAndCap(t *testing.T) {
	slowDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ping":
			w.WriteHeader(http.StatusNoContent)
		case "/trace":
			_, _ = io.WriteString(w, "ip=198.51.100.7\nloc=US\n")
		case "/slow":
			<-slowDone
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	key, _ := identity.NewKey()
	cp := &fakeControlPlane{pub: key.Public().(ed25519.PublicKey), recv: make(chan map[string]any, 32), send: make(chan any, 32)}
	cpSrv := httptest.NewServer(cp)
	defer cpSrv.Close()
	defer close(cp.send)

	logBuf := diag.NewRingBuffer(protocol.MaxDiagnosticLogBytes)
	logger := slog.New(slog.NewTextHandler(logBuf, nil))
	logger.Info("agent boot", "secret", "super-secret-value-123")

	fx := &diagFakeXray{
		logs: "xray line user c1b2d3e4-0000-4000-8000-000000000001 connected\n",
		diag: &xray.DiagProbeConfig{Port: 45555, Token: "tok1234567890", Password: "diagpass-secret-999"},
	}

	dir := t.TempDir()
	meter := &fakeMeter{tx: 1000}
	nt := nodetraffic.Open(filepath.Join(dir, "nt.json"), meter, logger)
	capBytes := int64(500)
	nt.Configure(&protocol.NodeTraffic{CapBytes: &capBytes, Direction: protocol.DirectionOut, PeriodStart: 1}, time.Now())
	_ = nt.Observe(time.Now())
	meter.set(1600)
	_ = nt.Observe(time.Now()) // used = 600 >= 500 -> OverCap

	a := &Agent{
		ID:                &identity.Identity{Server: cpSrv.URL, NodeID: "node1", PrivateKey: key},
		StateDir:          dir,
		Xray:              fx,
		Log:               logger,
		AgentLogs:         logBuf,
		NodeTraffic:       nt,
		DiagAllowLoopback: true,
		DiagTargets: diag.ProbeTargets{
			PingURL:           srv.URL + "/ping",
			TraceURL:          srv.URL + "/trace",
			NetflixNonOrigURL: srv.URL + "/slow",
			NetflixOrigURL:    srv.URL + "/slow",
			DisneyURL:         srv.URL + "/ok",
			YouTubeURL:        srv.URL + "/ok",
			OpenAITraceURL:    srv.URL + "/trace",
			ClaudeTraceURL:    srv.URL + "/trace",
			ClaudeLoginURL:    srv.URL + "/ok",
			TikTokURL:         srv.URL + "/ok",
			GeminiURL:         srv.URL + "/ok",
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = a.Run(ctx) }()

	// 等 hello
	next(t, cp.recv, "hello")

	// 1. 同步 xray_logs：UUID 已脱敏
	cp.send <- protocol.RunDiagnostic{Type: "run_diagnostic", ID: "req-1", Kind: protocol.DiagnosticXrayLogs}
	res1 := expectDiagResult(t, cp.recv, "req-1", "")
	if !res1.OK {
		t.Fatalf("xray_logs failed: %+v", res1)
	}
	var logsData protocol.LogsDiagnosticData
	_ = json.Unmarshal(res1.Data, &logsData)
	if strings.Contains(logsData.Lines, "c1b2d3e4-0000-4000-8000-000000000001") || !strings.Contains(logsData.Lines, "[REDACTED-UUID]") {
		t.Fatalf("xray_logs not redacted: %q", logsData.Lines)
	}

	// 2. 同步 agent_logs：密钥已脱敏
	cp.send <- protocol.RunDiagnostic{Type: "run_diagnostic", ID: "req-2", Kind: protocol.DiagnosticAgentLogs}
	res2 := expectDiagResult(t, cp.recv, "req-2", "")
	var agentLogs protocol.LogsDiagnosticData
	_ = json.Unmarshal(res2.Data, &agentLogs)
	if strings.Contains(agentLogs.Lines, "super-secret-value-123") {
		t.Fatalf("agent_logs secret leaked: %q", agentLogs.Lines)
	}

	// 3. 节点超限时拒绝 speedtest
	cp.send <- protocol.StartDiagnostic{Type: "start_diagnostic", ID: "st-cap", JobID: "job-cap", Kind: protocol.DiagnosticSpeedtest}
	accCap := expectDiagAccepted(t, cp.recv, "job-cap")
	if accCap.OK || accCap.Error != "node_over_cap" {
		t.Fatalf("expected node_over_cap rejection, got %+v", accCap)
	}

	// 4. 启动一个慢速 streaming_unlock，随后立刻启动第二个异步任务应被并发锁拒绝
	cp.send <- protocol.StartDiagnostic{Type: "start_diagnostic", ID: "st-1", JobID: "job-1", Kind: protocol.DiagnosticStreamingUnlock}
	acc1 := expectDiagAccepted(t, cp.recv, "job-1")
	if !acc1.OK {
		t.Fatalf("job-1 should be accepted: %+v", acc1)
	}
	cp.send <- protocol.StartDiagnostic{Type: "start_diagnostic", ID: "st-2", JobID: "job-2", Kind: protocol.DiagnosticStreamingUnlock}
	acc2 := expectDiagAccepted(t, cp.recv, "job-2")
	if acc2.OK || acc2.Error != "diagnostic_busy" {
		t.Fatalf("job-2 should be rejected with diagnostic_busy, got %+v", acc2)
	}

	// 放行慢速请求，等待 job-1 完成上报 diagnostic_result
	close(slowDone)
	resJob := expectDiagResult(t, cp.recv, "", "job-1")
	if !resJob.OK || resJob.Kind != protocol.DiagnosticStreamingUnlock {
		t.Fatalf("job-1 result = %+v", resJob)
	}
}

func expectDiagResult(t *testing.T, ch <-chan map[string]any, reqID, jobID string) protocol.DiagnosticResult {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case m := <-ch:
			if m["type"] != "diagnostic_result" {
				continue
			}
			raw, _ := json.Marshal(m)
			var r protocol.DiagnosticResult
			if err := json.Unmarshal(raw, &r); err != nil {
				t.Fatal(err)
			}
			if (reqID != "" && r.RequestID == reqID) || (jobID != "" && r.JobID == jobID) {
				return r
			}
		case <-deadline:
			t.Fatalf("timeout waiting for diagnostic_result req=%q job=%q", reqID, jobID)
		}
	}
}

func expectDiagAccepted(t *testing.T, ch <-chan map[string]any, jobID string) protocol.DiagnosticAccepted {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case m := <-ch:
			if m["type"] != "diagnostic_accepted" {
				continue
			}
			raw, _ := json.Marshal(m)
			var a protocol.DiagnosticAccepted
			if err := json.Unmarshal(raw, &a); err != nil {
				t.Fatal(err)
			}
			if a.JobID == jobID {
				return a
			}
		case <-deadline:
			t.Fatalf("timeout waiting for diagnostic_accepted job=%q", jobID)
		}
	}
}
