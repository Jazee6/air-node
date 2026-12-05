// Package tlscert 管理 Agent 在本节点生成的自签证书（ADR-0002）。
//
// 没有 DNS Zone 时，TLS 入站（Hysteria2、XHTTP、WS）使用这张证书；控制面据 hello 上报的证书
// 在订阅中下发指纹或内联 PEM 做证书固定，绝不降级为 insecure。证书一旦生成就长期复用：
// 重新生成会让所有已导入的订阅失效。私钥只保存在本节点。
package tlscert

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
)

const (
	certFile = "self-signed.crt"
	keyFile  = "self-signed.key"

	// validity 足够长：sing-box 以内联 PEM 作为信任根校验，会检查有效期
	validity = 20 * 365 * 24 * time.Hour
)

// SelfSigned 是本节点的自签证书。
type SelfSigned struct {
	CertFile string
	KeyFile  string
	// PEM 是叶子证书
	PEM string
	// ServerName 是证书 SAN 中的域名，客户端以此作为 SNI
	ServerName string
}

// Ensure 读取 dir 下的自签证书；不存在或损坏时生成新的。
func Ensure(dir string) (*SelfSigned, error) {
	s := &SelfSigned{CertFile: filepath.Join(dir, certFile), KeyFile: filepath.Join(dir, keyFile)}
	if err := s.load(); err == nil {
		return s, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("self-signed certificate in %s is unusable (delete it to regenerate): %w", dir, err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := s.generate(time.Now()); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *SelfSigned) load() error {
	certPEM, err := os.ReadFile(s.CertFile)
	if err != nil {
		return err
	}
	keyPEM, err := os.ReadFile(s.KeyFile)
	if err != nil {
		return err
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return err
	}
	leaf := pair.Leaf
	if leaf == nil {
		if leaf, err = x509.ParseCertificate(pair.Certificate[0]); err != nil {
			return err
		}
	}
	if len(leaf.DNSNames) == 0 {
		return errors.New("certificate has no DNS name")
	}
	s.PEM, s.ServerName = string(certPEM), leaf.DNSNames[0]
	return nil
}

func (s *SelfSigned) generate(now time.Time) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return err
	}
	// 随机的保留域名：不暴露 AirNode 字样，也不会与真实域名冲突
	label := make([]byte, 6)
	if _, err := rand.Read(label); err != nil {
		return err
	}
	name := hex.EncodeToString(label) + ".invalid"
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: name},
		DNSNames:              []string{name},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(validity),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	// 先写私钥：证书存在即表示私钥已就绪
	if err := identity.WriteFileAtomic(s.KeyFile, keyPEM, 0o600); err != nil {
		return err
	}
	if err := identity.WriteFileAtomic(s.CertFile, certPEM, 0o644); err != nil {
		return err
	}
	s.PEM, s.ServerName = string(certPEM), name
	return nil
}
