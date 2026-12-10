package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/Jazee6/air-node/agent/internal/diag"
	"github.com/Jazee6/air-node/agent/internal/helper"
	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const (
	syncDiagTimeout      = 7500 * time.Millisecond
	streamingDiagTimeout = 45 * time.Second
	speedtestDiagTimeout = 30 * time.Second
)

type xrayDiagProvider interface {
	Logs() (string, bool)
	DiagProbe() *xray.DiagProbeConfig
}

func (a *Agent) appliedStateCopy() *protocol.DesiredState {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.applied.State == nil {
		return nil
	}
	cp := *a.applied.State
	return &cp
}

func (a *Agent) diagSecrets(state *protocol.DesiredState) []string {
	var extra []string
	if a.ID != nil && len(a.ID.PrivateKey) > 0 {
		extra = append(extra, base64.RawURLEncoding.EncodeToString(a.ID.PrivateKey))
	}
	if p, ok := a.Xray.(xrayDiagProvider); ok {
		if cfg := p.DiagProbe(); cfg != nil {
			extra = append(extra, cfg.Password, cfg.Token)
		}
	}
	return diag.CollectSecrets(state, extra...)
}

func (a *Agent) resolveDiagProxy(outboundTag string, state *protocol.DesiredState) (*diag.ProxyEndpoint, string, error) {
	tag := outboundTag
	if tag == "" || tag == "direct" {
		return nil, "direct", nil
	}
	if state == nil {
		return nil, tag, errors.New("outbound_not_found")
	}
	found := false
	for _, o := range state.Outbounds {
		if o.Tag == tag {
			found = true
			break
		}
	}
	if !found {
		return nil, tag, errors.New("outbound_not_found")
	}
	if !a.Xray.Running() {
		return nil, tag, errors.New("xray_not_running")
	}
	p, ok := a.Xray.(xrayDiagProvider)
	if !ok {
		return nil, tag, errors.New("diag_probe_unavailable")
	}
	cfg := p.DiagProbe()
	if cfg == nil {
		return nil, tag, errors.New("diag_probe_unavailable")
	}
	return &diag.ProxyEndpoint{
		Address:  cfg.Address(),
		Username: cfg.Username(tag),
		Password: cfg.Password,
	}, tag, nil
}

func (a *Agent) handleRunDiagnostic(ctx context.Context, req *protocol.RunDiagnostic) {
	dctx, cancel := context.WithTimeout(ctx, syncDiagTimeout)
	defer cancel()
	start := time.Now()
	state := a.appliedStateCopy()

	res := protocol.DiagnosticResult{
		Type:        "diagnostic_result",
		ID:          newID(),
		RequestID:   req.ID,
		Kind:        req.Kind,
		OutboundTag: req.OutboundTag,
	}

	switch req.Kind {
	case protocol.DiagnosticXrayLogs:
		var raw string
		var truncated bool
		if p, ok := a.Xray.(xrayDiagProvider); ok {
			raw, truncated = p.Logs()
		}
		redacted, redTrunc := diag.Redact(raw, a.diagSecrets(state))
		res.OK = true
		res.Data = mustMarshalJSON(protocol.LogsDiagnosticData{
			Lines:     redacted,
			Truncated: truncated || redTrunc,
			Bytes:     len(redacted),
		})

	case protocol.DiagnosticAgentLogs:
		var raw string
		var truncated bool
		if a.AgentLogs != nil {
			raw, truncated = a.AgentLogs.Snapshot()
		}
		redacted, redTrunc := diag.Redact(raw, a.diagSecrets(state))
		res.OK = true
		res.Data = mustMarshalJSON(protocol.LogsDiagnosticData{
			Lines:     redacted,
			Truncated: truncated || redTrunc,
			Bytes:     len(redacted),
		})

	case protocol.DiagnosticSelfCheck:
		var hs *protocol.HelperStatus
		if a.HelperStatus != "" {
			if st, err := helper.ReadStatus(a.HelperStatus); err == nil {
				hs = st
			}
		}
		var selfPEM, acmePEM string
		if a.SelfSigned != nil {
			selfPEM = a.SelfSigned.PEM
		}
		if state != nil && state.AcmeCertificate != nil {
			acmePEM = state.AcmeCertificate.PEM
		}
		var snap *nodetraffic.Snapshot
		if a.NodeTraffic != nil {
			s := a.NodeTraffic.Snapshot()
			snap = &s
		}
		data := diag.RunSelfCheck(diag.SelfCheckInput{
			Now:           a.now(),
			SentAt:        req.SentAt,
			XrayRunning:   a.Xray.Running(),
			XrayVersion:   a.Xray.Version(),
			State:         state,
			SelfSignedPEM: selfPEM,
			ACMEPEM:       acmePEM,
			Helper:        hs,
			Traffic:       snap,
		})
		res.OK = true
		res.Data = mustMarshalJSON(data)

	case protocol.DiagnosticOutboundPing:
		proxy, tag, err := a.resolveDiagProxy(req.OutboundTag, state)
		res.OutboundTag = tag
		if err != nil {
			res.OK = false
			res.Error = err.Error()
			break
		}
		data := diag.RunOutboundPing(dctx, diag.ClientOptions{
			Proxy:                proxy,
			Timeout:              6 * time.Second,
			AllowLoopbackForTest: a.DiagAllowLoopback,
		}, a.DiagTargets)
		res.OK = true
		res.Data = mustMarshalJSON(data)

	default:
		res.OK = false
		res.Error = fmt.Sprintf("unsupported diagnostic kind %q", req.Kind)
	}

	res.DurationMs = time.Since(start).Milliseconds()
	a.sendDiagnosticResult(ctx, res)
}

func (a *Agent) handleStartDiagnostic(ctx context.Context, req *protocol.StartDiagnostic) {
	reject := func(code string) {
		a.send(ctx, protocol.DiagnosticAccepted{
			Type:  "diagnostic_accepted",
			ID:    newID(),
			JobID: req.JobID,
			OK:    false,
			Error: code,
		})
	}
	if req.Kind != protocol.DiagnosticStreamingUnlock && req.Kind != protocol.DiagnosticSpeedtest {
		reject("unsupported_diagnostic_kind")
		return
	}
	state := a.appliedStateCopy()
	proxy, tag, err := a.resolveDiagProxy(req.OutboundTag, state)
	if err != nil {
		reject(err.Error())
		return
	}
	var snap *nodetraffic.Snapshot
	if a.NodeTraffic != nil {
		s := a.NodeTraffic.Snapshot()
		snap = &s
	}
	if req.Kind == protocol.DiagnosticSpeedtest {
		if err := diag.CheckSpeedtestAllowed(snap, a.DiagLimits); err != nil {
			reject(err.Error())
			return
		}
	}
	// 单节点异步诊断并发锁（并发上限 1）
	if !a.diagRunning.CompareAndSwap(false, true) {
		reject("diagnostic_busy")
		return
	}

	a.send(ctx, protocol.DiagnosticAccepted{
		Type:  "diagnostic_accepted",
		ID:    newID(),
		JobID: req.JobID,
		OK:    true,
	})

	go func() {
		defer a.diagRunning.Store(false)
		timeout := streamingDiagTimeout
		if req.Kind == protocol.DiagnosticSpeedtest {
			timeout = speedtestDiagTimeout
		}
		dctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		start := time.Now()
		res := protocol.DiagnosticResult{
			Type:        "diagnostic_result",
			ID:          newID(),
			JobID:       req.JobID,
			Kind:        req.Kind,
			OutboundTag: tag,
		}
		switch req.Kind {
		case protocol.DiagnosticStreamingUnlock:
			data := diag.RunStreamingUnlock(dctx, diag.ClientOptions{
				Proxy:                proxy,
				AllowLoopbackForTest: a.DiagAllowLoopback,
			}, a.DiagTargets)
			res.OK = true
			res.Data = mustMarshalJSON(data)
		case protocol.DiagnosticSpeedtest:
			data, err := diag.RunSpeedtest(dctx, diag.ClientOptions{
				Proxy:                proxy,
				AllowLoopbackForTest: a.DiagAllowLoopback,
			}, a.DiagTargets, a.DiagLimits, snap)
			if err != nil {
				res.OK = false
				res.Error = err.Error()
			} else {
				res.OK = true
				res.Data = mustMarshalJSON(data)
			}
		}
		res.DurationMs = time.Since(start).Milliseconds()
		a.sendDiagnosticResult(ctx, res)
	}()
}

// sendDiagnosticResult 严格校验单次诊断结果体积 <= 64 KiB 后上报。
func (a *Agent) sendDiagnosticResult(ctx context.Context, res protocol.DiagnosticResult) {
	if raw, err := json.Marshal(res); err != nil || len(raw) > protocol.MaxDiagnosticResultBytes {
		res.OK = false
		res.Data = nil
		res.Error = "diagnostic_result_too_large"
	}
	a.send(ctx, res)
}

func mustMarshalJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return json.RawMessage(b)
}
