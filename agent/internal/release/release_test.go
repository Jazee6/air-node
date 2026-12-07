package release

import (
	"crypto/ed25519"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSignAndVerify(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	other, _, _ := ed25519.GenerateKey(rand.Reader)
	dir := t.TempDir()
	bin := filepath.Join(dir, "airnode-agent-linux-amd64.tar.gz")
	if err := os.WriteFile(bin, []byte("binary"), 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := Build("v1.2.3", []string{bin})
	if err != nil {
		t.Fatal(err)
	}
	raw := m.Encode()
	sig := Sign(priv, raw)
	if err := Verify([]ed25519.PublicKey{other, pub}, raw, sig); err != nil {
		t.Fatal(err)
	}
	if err := Verify([]ed25519.PublicKey{other}, raw, sig); err == nil {
		t.Fatal("verified with the wrong key")
	}
	tampered := []byte(strings.Replace(string(raw), "v1.2.3", "v1.2.4", 1))
	if err := Verify([]ed25519.PublicKey{pub}, tampered, sig); err == nil {
		t.Fatal("verified a tampered manifest")
	}
	if err := Verify(nil, raw, sig); err != ErrNoTrustedKeys {
		t.Fatal(err)
	}
	parsed, err := ParseManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	a, err := parsed.Artifact("linux", "amd64")
	if err != nil || a.Size != 6 {
		t.Fatal(a, err)
	}
	if _, err := parsed.Artifact("linux", "arm64"); err == nil {
		t.Fatal("expected missing arch")
	}
	// 私钥与公钥的文本编码可以往返
	k, err := ParsePrivateKey(EncodePrivateKey(priv))
	if err != nil || !k.Equal(priv) {
		t.Fatal(err)
	}
	keys, err := ParseKeys("# comment\n\n" + EncodePublicKey(pub) + "\n")
	if err != nil || len(keys) != 1 || !keys[0].Equal(pub) {
		t.Fatal(keys, err)
	}
}

func TestParseManifestRejects(t *testing.T) {
	good := `{"version":"v1.0.0","artifacts":[{"name":"airnode-agent-linux-amd64.tar.gz","os":"linux","arch":"amd64","sha256":"` +
		strings.Repeat("a", 64) + `","size":10}]}`
	if _, err := ParseManifest([]byte(good)); err != nil {
		t.Fatal(err)
	}
	for name, raw := range map[string]string{
		"unknown field":  strings.Replace(good, `"version"`, `"url":"x","version"`, 1),
		"bad version":    strings.Replace(good, "v1.0.0", "1.0.0", 1),
		"name mismatch":  strings.Replace(good, `"arch":"amd64"`, `"arch":"arm64"`, 1),
		"not archive":    strings.Replace(good, "airnode-agent-linux-amd64.tar.gz", "airnode-agent-linux-amd64", 1),
		"path name":      strings.Replace(good, "airnode-agent-linux-amd64.tar.gz", "../airnode-agent-linux-amd64.tar.gz", 1),
		"bad digest":     strings.Replace(good, strings.Repeat("a", 64), "zz", 1),
		"oversize":       strings.Replace(good, `"size":10`, `"size":999999999999`, 1),
		"trailing obj":   good + "{}",
		"trailing brace": good + "}",
		"trailing brack": good + "]",
	} {
		if _, err := ParseManifest([]byte(raw)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestCompareVersions(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want int
	}{{"v1.2.3", "v1.2.3", 0}, {"v1.10.0", "v1.9.9", 1}, {"v0.9.0", "v1.0.0", -1}} {
		got, err := CompareVersions(c.a, c.b)
		if err != nil || got != c.want {
			t.Errorf("%s vs %s = %d, %v", c.a, c.b, got, err)
		}
	}
	if _, err := CompareVersions("dev", "v1.0.0"); err == nil {
		t.Error("expected error for invalid version a")
	}
	if _, err := CompareVersions("v1.0.0", "bad"); err == nil {
		t.Error("expected error for invalid version b")
	}
	for _, v := range []string{"dev", "v1.2", "v01.2.3", "v1.2.3-rc.1", "v1.2.3\n"} {
		if ValidVersion(v) {
			t.Errorf("%q accepted", v)
		}
	}
}
