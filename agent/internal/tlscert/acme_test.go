package tlscert

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// signCSR 扮演 CA：按 CSR 签出证书链（叶子 + CA）
func signCSR(t *testing.T, csrPEM string) string {
	t.Helper()
	block, _ := pem.Decode([]byte(csrPEM))
	if block == nil || block.Type != "CERTIFICATE REQUEST" {
		t.Fatalf("bad csr pem: %q", csrPEM)
	}
	csr, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := csr.CheckSignature(); err != nil {
		t.Fatal(err)
	}
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caDER, _ := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	ca, _ := x509.ParseCertificate(caDER)
	leafDER, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: csr.Subject, DNSNames: csr.DNSNames,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}, ca, csr.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})) +
		string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}))
}

func TestACMEInstallPairsCertificateWithItsCSRKey(t *testing.T) {
	s := &ACME{Dir: t.TempDir()}
	names := []string{"k3x9p2m7.example.com", "k3x9p2m7-cdn.example.com"}
	first, err := s.NewCSR(names)
	if err != nil {
		t.Fatal(err)
	}
	// 签发步骤重试：又生成了一把私钥，不能覆盖第一把
	second, err := s.NewCSR(names)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(first))
	csr, _ := x509.ParseCertificateRequest(block.Bytes)
	if strings.Join(csr.DNSNames, ",") != strings.Join(names, ",") || csr.Subject.CommonName != names[0] {
		t.Fatalf("csr names = %v / %q", csr.DNSNames, csr.Subject.CommonName)
	}

	chain := signCSR(t, first)
	certFile, keyFile, err := s.Install(chain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(filepath.Base(certFile), "acme-") {
		t.Fatalf("cert file = %s", certFile)
	}
	info, err := os.Stat(keyFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", info, err)
	}
	// 幂等
	again, _, err := s.Install(chain)
	if err != nil || again != certFile {
		t.Fatalf("reinstall = %s, %v", again, err)
	}

	// 用第二把私钥签出的新证书（续期）：文件名随证书变化
	renewed, _, err := s.Install(signCSR(t, second))
	if err != nil {
		t.Fatal(err)
	}
	if renewed == certFile {
		t.Fatal("renewed certificate must use a new file name")
	}
	s.Prune(renewed)
	if _, err := os.Stat(certFile); !os.IsNotExist(err) {
		t.Fatalf("old certificate should be pruned: %v", err)
	}
	if _, err := os.Stat(renewed); err != nil {
		t.Fatal(err)
	}
}

func TestACMEInstallFailsWithoutKey(t *testing.T) {
	other := &ACME{Dir: t.TempDir()}
	csr, _ := other.NewCSR([]string{"a.example.com"})
	s := &ACME{Dir: t.TempDir()}
	if _, _, err := s.Install(signCSR(t, csr)); err == nil || !strings.Contains(err.Error(), "not on this node") {
		t.Fatalf("err = %v", err)
	}
}

func TestACMEPruneExpiredPendingKeys(t *testing.T) {
	now := time.Now()
	s := &ACME{Dir: t.TempDir(), Now: func() time.Time { return now }}
	if _, err := s.NewCSR([]string{"a.example.com"}); err != nil {
		t.Fatal(err)
	}
	s.Prune("")
	if n, _ := filepath.Glob(filepath.Join(s.Dir, "pending-*.key")); len(n) != 1 {
		t.Fatalf("fresh pending key pruned: %v", n)
	}
	s.Now = func() time.Time { return now.Add(pendingKeyTTL + time.Hour) }
	s.Prune("")
	if n, _ := filepath.Glob(filepath.Join(s.Dir, "pending-*.key")); len(n) != 0 {
		t.Fatalf("expired pending key kept: %v", n)
	}
}
