package tlscert

import (
	"crypto/x509"
	"encoding/pem"
	"os"
	"strings"
	"testing"
	"time"
)

func TestEnsureGeneratesOnceAndReuses(t *testing.T) {
	dir := t.TempDir() + "/tls"
	first, err := Ensure(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(first.ServerName, ".invalid") || !strings.HasPrefix(first.PEM, "-----BEGIN CERTIFICATE-----") {
		t.Fatalf("unexpected %+v", first)
	}
	info, err := os.Stat(first.KeyFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key mode = %v, %v", info.Mode(), err)
	}
	// 再次调用复用同一张证书：指纹固定不能因重启而失效
	second, err := Ensure(dir)
	if err != nil {
		t.Fatal(err)
	}
	if second.PEM != first.PEM || second.ServerName != first.ServerName {
		t.Fatal("certificate regenerated")
	}
}

func TestCertificateVerifiesAsItsOwnRoot(t *testing.T) {
	s, err := Ensure(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(s.PEM))
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	// sing-box 把内联 PEM 作为信任根并按 server_name 校验
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	if _, err := cert.Verify(x509.VerifyOptions{Roots: roots, DNSName: s.ServerName, CurrentTime: time.Now().Add(10 * 365 * 24 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
}

func TestEnsureRejectsCorruptFiles(t *testing.T) {
	dir := t.TempDir()
	s, err := Ensure(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.KeyFile, []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 不悄悄重新生成：那会让已导入的订阅失效
	if _, err := Ensure(dir); err == nil {
		t.Fatal("expected error for corrupt key")
	}
}
