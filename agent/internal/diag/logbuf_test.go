package diag

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

func TestRingBufferTruncatesUTF8Safely(t *testing.T) {
	rb := NewRingBuffer(16)
	_, _ = rb.Write([]byte("你好世界")) // 12 bytes
	got, trunc := rb.Snapshot()
	if got != "你好世界" || trunc {
		t.Fatalf("got = (%q, %v)", got, trunc)
	}
	_, _ = rb.Write([]byte("再见世界")) // total 24 > 16
	got, trunc = rb.Snapshot()
	if !trunc || !utf8.ValidString(got) || len(got) > 16 {
		t.Fatalf("truncated snapshot invalid: (%q, %v, len=%d)", got, trunc, len(got))
	}
	if !strings.HasSuffix(got, "再见世界") {
		t.Fatalf("expected suffix 再见世界, got %q", got)
	}
}

func TestRedactSecretsAndUUIDs(t *testing.T) {
	raw := strings.Join([]string{
		"user c1b2d3e4-0000-4000-8000-000000000001 connected",
		"proxy socks5://alice:supersecret99@1.2.3.4:1080",
		"Authorization: Bearer eyJhbGciOiJFZERTQSJ9.abc.def",
		`{"secretKey":"wgPrivateKeyValue123456","password":"my-db-password"}`,
		"-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEG\n-----END PRIVATE KEY-----",
		"custom secret runtime-pass-abcdef leaked here",
	}, "\n")

	out, trunc := Redact(raw, []string{"runtime-pass-abcdef"})
	if trunc {
		t.Fatalf("unexpected truncation")
	}
	for _, leaked := range []string{
		"c1b2d3e4-0000-4000-8000-000000000001",
		"supersecret99",
		"eyJhbGciOiJFZERTQSJ9",
		"wgPrivateKeyValue123456",
		"my-db-password",
		"MIGHAgEAMBMGByqGSM49AgEG",
		"runtime-pass-abcdef",
	} {
		if strings.Contains(out, leaked) {
			t.Fatalf("secret %q leaked in redacted output:\n%s", leaked, out)
		}
	}
	if !strings.Contains(out, "[REDACTED-UUID]") || !strings.Contains(out, "[REDACTED-KEY]") {
		t.Fatalf("expected redaction markers in output:\n%s", out)
	}
}

func TestRedactEnforcesMaxLogBytes(t *testing.T) {
	big := strings.Repeat("a", protocol.MaxDiagnosticLogBytes+5000)
	out, trunc := Redact(big, nil)
	if !trunc || len(out) != protocol.MaxDiagnosticLogBytes {
		t.Fatalf("len=%d trunc=%v", len(out), trunc)
	}
}
