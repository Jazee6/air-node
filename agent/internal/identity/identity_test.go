package identity

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// 跨语言 fixture：控制面的 workerd 测试用同一份数据验签
func TestSignatureMatchesSharedFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../packages/protocol/fixtures/crypto/ed25519-signature.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Seed, PublicKey, NodeID, Path, Signature string
		Timestamp                                int64
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	seed, _ := base64.RawURLEncoding.DecodeString(f.Seed)
	id := &Identity{NodeID: f.NodeID, PrivateKey: ed25519.NewKeyFromSeed(seed)}
	if PublicKeyString(id.PrivateKey) != f.PublicKey {
		t.Fatal("public key differs from fixture")
	}
	h := http.Header{}
	id.SignHeaders(h, f.Path, time.Unix(f.Timestamp, 0))
	if h.Get(protocol.HeaderSignature) != f.Signature {
		t.Fatalf("signature = %s, want %s", h.Get(protocol.HeaderSignature), f.Signature)
	}
}

func TestSaveLoadAndSign(t *testing.T) {
	dir := t.TempDir()
	key, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	id := &Identity{Server: "https://cp.example", NodeID: "node1", PrivateKey: key}
	if err := id.Save(dir); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, FileName))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("perm = %o, want 600", perm)
	}
	loaded, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.PrivateKey.Equal(key) || loaded.NodeID != "node1" || loaded.Server != "https://cp.example" {
		t.Fatal("loaded identity differs")
	}

	h := http.Header{}
	now := time.Unix(1700000000, 0)
	loaded.SignHeaders(h, protocol.ConnectPath, now)
	if h.Get(protocol.HeaderTimestamp) != "1700000000" || h.Get(protocol.HeaderNode) != "node1" {
		t.Fatalf("headers %v", h)
	}
	sig, err := base64.RawURLEncoding.DecodeString(h.Get(protocol.HeaderSignature))
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public().(ed25519.PublicKey)
	if !ed25519.Verify(pub, []byte("node1|1700000000|/agent/v1/connect"), sig) {
		t.Fatal("signature does not verify")
	}
	if len(PublicKeyString(key)) != 43 {
		t.Fatal("public key should be 43 base64url chars")
	}
}
