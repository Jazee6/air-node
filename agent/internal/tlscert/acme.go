package tlscert

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/Jazee6/air-node/agent/internal/identity"
)

// pendingKeyTTL 之后仍未用上的 CSR 私钥会被清理（签发失败或被放弃的订单）
const pendingKeyTTL = 7 * 24 * time.Hour

// ACME 管理控制面经 ACME 签发的证书（ADR-0002）。
//
// 每次 CsrRequest 都生成新的私钥，以公钥（SPKI）哈希命名保存为 pending-<hash>.key：
// 控制面的签发步骤可能重试，多次生成的私钥互不覆盖。收到证书后按叶子证书的公钥找回私钥，
// 证书与私钥以叶子证书指纹命名（acme-<fp>.crt/.key）：证书变化时渲染出的 Xray 配置随之变化，
// Xray 会被重启以加载新证书。私钥从不离开本节点。
type ACME struct {
	Dir string
	// Now 返回当前时刻，便于测试；默认 time.Now
	Now func() time.Time
}

func (s *ACME) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// NewCSR 生成新私钥并保存，返回包含 hostnames 的 CSR（PEM）。
func (s *ACME) NewCSR(hostnames []string) (string, error) {
	if len(hostnames) == 0 {
		return "", errors.New("no hostnames")
	}
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return "", err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", err
	}
	hash, err := spkiHash(&key.PublicKey)
	if err != nil {
		return "", err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", err
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	if err := identity.WriteFileAtomic(filepath.Join(s.Dir, "pending-"+hash+".key"), keyPEM, 0o600); err != nil {
		return "", err
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject:  pkix.Name{CommonName: hostnames[0]},
		DNSNames: hostnames,
	}, key)
	if err != nil {
		return "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der})), nil
}

// Install 保存证书链并与对应的私钥配对，返回证书与私钥的文件路径；已安装时直接返回。
func (s *ACME) Install(chainPEM string) (certFile, keyFile string, err error) {
	leaf, err := parseLeaf(chainPEM)
	if err != nil {
		return "", "", err
	}
	sum := sha256.Sum256(leaf.Raw)
	name := "acme-" + hex.EncodeToString(sum[:8])
	certFile, keyFile = filepath.Join(s.Dir, name+".crt"), filepath.Join(s.Dir, name+".key")
	if existing, err := os.ReadFile(certFile); err == nil && bytes.Equal(existing, []byte(chainPEM)) {
		if _, err := os.Stat(keyFile); err == nil {
			return certFile, keyFile, nil
		}
	}
	hash, err := spkiHash(leaf.PublicKey)
	if err != nil {
		return "", "", err
	}
	pending := filepath.Join(s.Dir, "pending-"+hash+".key")
	keyPEM, err := os.ReadFile(pending)
	if errors.Is(err, os.ErrNotExist) {
		// 例如节点重装后状态目录被清空：只能由控制面重新签发
		return "", "", fmt.Errorf("private key for certificate %s is not on this node", strings.Join(leaf.DNSNames, ","))
	} else if err != nil {
		return "", "", err
	}
	if err := matchKey(keyPEM, leaf); err != nil {
		return "", "", err
	}
	// 先写私钥：证书存在即表示私钥已就绪
	if err := identity.WriteFileAtomic(keyFile, keyPEM, 0o600); err != nil {
		return "", "", err
	}
	if err := identity.WriteFileAtomic(certFile, []byte(chainPEM), 0o644); err != nil {
		return "", "", err
	}
	_ = os.Remove(pending)
	return certFile, keyFile, nil
}

// Prune 在新证书生效后删除其他 acme 证书与私钥，以及过期未用的 CSR 私钥；keepCert 为空时保留全部证书。
func (s *ACME) Prune(keepCert string) {
	entries, err := os.ReadDir(s.Dir)
	if err != nil {
		return
	}
	keep := strings.TrimSuffix(filepath.Base(keepCert), ".crt")
	for _, e := range entries {
		name := e.Name()
		path := filepath.Join(s.Dir, name)
		switch {
		case strings.HasPrefix(name, "acme-") && keepCert != "":
			if strings.TrimSuffix(strings.TrimSuffix(name, ".crt"), ".key") != keep {
				_ = os.Remove(path)
			}
		case strings.HasPrefix(name, "pending-"):
			if info, err := e.Info(); err == nil && s.now().Sub(info.ModTime()) > pendingKeyTTL {
				_ = os.Remove(path)
			}
		}
	}
}

func parseLeaf(chainPEM string) (*x509.Certificate, error) {
	block, _ := pem.Decode([]byte(chainPEM))
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("invalid certificate chain")
	}
	return x509.ParseCertificate(block.Bytes)
}

func spkiHash(pub crypto.PublicKey) (string, error) {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:8]), nil
}

func matchKey(keyPEM []byte, leaf *x509.Certificate) error {
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return errors.New("invalid private key")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return err
	}
	signer, ok := key.(crypto.Signer)
	if !ok {
		return errors.New("unsupported private key")
	}
	type equaler interface{ Equal(crypto.PublicKey) bool }
	if pub, ok := signer.Public().(equaler); !ok || !pub.Equal(leaf.PublicKey) {
		return errors.New("private key does not match certificate")
	}
	return nil
}
