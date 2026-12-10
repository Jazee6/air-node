// Package diag 实现节点诊断的纯 Go 预定义探测与只读检查（ADR-0014）。
// 所有任务均以非特权 airnode 用户在 Agent 进程内完成，不调用外部脚本，不经 helper 提权。
package diag

import (
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// RingBuffer 是并发安全的内存环形字节缓冲，用于保留最近 32 KiB 的日志尾部。
type RingBuffer struct {
	mu        sync.Mutex
	maxBytes  int
	buf       []byte
	truncated bool
}

// NewRingBuffer 创建上限为 maxBytes 字节的环形缓冲；maxBytes <= 0 时默认 32 KiB。
func NewRingBuffer(maxBytes int) *RingBuffer {
	if maxBytes <= 0 {
		maxBytes = protocol.MaxDiagnosticLogBytes
	}
	return &RingBuffer{maxBytes: maxBytes}
}

func (r *RingBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(p) >= r.maxBytes {
		r.buf = append(r.buf[:0], p[len(p)-r.maxBytes:]...)
		r.truncated = true
		return len(p), nil
	}
	r.buf = append(r.buf, p...)
	if len(r.buf) > r.maxBytes {
		drop := len(r.buf) - r.maxBytes
		copy(r.buf, r.buf[drop:])
		r.buf = r.buf[:r.maxBytes]
		r.truncated = true
	}
	return len(p), nil
}

// Snapshot 返回当前缓冲内容的合法 UTF-8 副本及是否发生过截断。
func (r *RingBuffer) Snapshot() (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.buf
	truncated := r.truncated
	// 截断可能落在多字节 UTF-8 字符中间，前进到下一个合法字符起点
	for len(b) > 0 && !utf8.RuneStart(b[0]) {
		b = b[1:]
		truncated = true
	}
	return string(b), truncated
}

// Reset 清空缓冲区。
func (r *RingBuffer) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = nil
	r.truncated = false
}

var (
	rePEMKey      = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	rePEMKeyStart = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*$`)
	rePEMKeyEnd   = regexp.MustCompile(`(?s)^.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	reUUID        = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	reURLCreds    = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s]+):([^/@\s]+)@`)
	reAuthHeader  = regexp.MustCompile(`(?i)\b(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s"',;]+)`)
	reKVSecret    = regexp.MustCompile(`(?i)("?(?:password|pass|secret|secretKey|privateKey|token|auth|credential|signature|x-airnode-signature)"?\s*[:=]\s*"?)([^\s"',}\]]+)`)
)

// Redact 在日志离开节点前脱敏凭据、UUID、私钥与认证信息，并截断至不超过 MaxDiagnosticLogBytes 字节。
func Redact(text string, extraSecrets []string) (redacted string, truncated bool) {
	out := text
	// 先替换运行时已知明文秘密（长度 >= 6，避免误伤短词）
	for _, secret := range extraSecrets {
		if len(secret) >= 6 {
			out = strings.ReplaceAll(out, secret, "[REDACTED]")
		}
	}
	out = rePEMKey.ReplaceAllString(out, "[REDACTED-KEY]")
	out = rePEMKeyStart.ReplaceAllString(out, "[REDACTED-KEY]")
	out = rePEMKeyEnd.ReplaceAllString(out, "[REDACTED-KEY]")
	out = reURLCreds.ReplaceAllString(out, "${1}[REDACTED]@")
	out = reAuthHeader.ReplaceAllString(out, "${1}[REDACTED]")
	out = reKVSecret.ReplaceAllString(out, "${1}[REDACTED]")
	out = reUUID.ReplaceAllString(out, "[REDACTED-UUID]")
	if len(out) > protocol.MaxDiagnosticLogBytes {
		start := len(out) - protocol.MaxDiagnosticLogBytes
		for start < len(out) && !utf8.RuneStart(out[start]) {
			start++
		}
		out = out[start:]
		truncated = true
	}
	return out, truncated
}

// CollectSecrets 从期望状态与诊断认证信息中收集需要脱敏的明文秘密。
func CollectSecrets(state *protocol.DesiredState, extra ...string) []string {
	var secrets []string
	for _, s := range extra {
		if len(s) >= 6 {
			secrets = append(secrets, s)
		}
	}
	if state == nil {
		return secrets
	}
	for _, u := range state.Users {
		if len(u.Credential) >= 6 {
			secrets = append(secrets, u.Credential)
		}
	}
	for _, rc := range state.RelayCredentials {
		if len(rc.Credential) >= 6 {
			secrets = append(secrets, rc.Credential)
		}
	}
	for _, in := range state.Inbounds {
		if len(in.Security.PrivateKey) >= 6 {
			secrets = append(secrets, in.Security.PrivateKey)
		}
	}
	for _, o := range state.Outbounds {
		for _, v := range []string{o.SecretKey, o.Password, o.UUID, o.Auth} {
			if len(v) >= 6 {
				secrets = append(secrets, v)
			}
		}
	}
	return secrets
}
