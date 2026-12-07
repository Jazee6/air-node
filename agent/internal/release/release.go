// Package release 定义 Agent 发布清单（manifest.json）及其 Ed25519 签名（ADR-0006）。
// CI 用私钥签名清单；helper 用内嵌的公钥验签后才会替换节点上的二进制。
package release

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	// DefaultBase 是 Agent 的发布地址；清单位于 <base>/<version>/manifest.json
	DefaultBase   = "https://github.com/Jazee6/air-node/releases/download"
	ManifestFile  = "manifest.json"
	SignatureFile = "manifest.json.sig"
	// BinaryName 是发布压缩包内可执行文件的名称
	BinaryName = "airnode-agent"

	MaxManifestSize  = 64 << 10
	MaxSignatureSize = 1 << 10
	MaxBinarySize    = 128 << 20

	// signingContext 做域分隔：签名只对 AirNode 发布清单有效
	signingContext = "airnode-agent-release-manifest-v1\n"
)

var (
	versionRe  = regexp.MustCompile(`^v(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$`)
	artifactRe = regexp.MustCompile(`^airnode-agent-linux-(amd64|arm64)\.tar\.gz$`)
	sha256Re   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// ValidVersion 报告 v 是否是发布版本号（vMAJOR.MINOR.PATCH）。
func ValidVersion(v string) bool { return versionRe.MatchString(v) }

// CompareVersions 比较两个合法的版本号，返回 -1、0 或 1；任一版本号非法时返回错误。
func CompareVersions(a, b string) (int, error) {
	pa, pb := versionRe.FindStringSubmatch(a), versionRe.FindStringSubmatch(b)
	if pa == nil {
		return 0, fmt.Errorf("invalid version %q", a)
	}
	if pb == nil {
		return 0, fmt.Errorf("invalid version %q", b)
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(pa[i])
		y, _ := strconv.Atoi(pb[i])
		if x != y {
			if x < y {
				return -1, nil
			}
			return 1, nil
		}
	}
	return 0, nil
}

// Artifact 是清单中的一个二进制。
type Artifact struct {
	Name   string `json:"name"`
	OS     string `json:"os"`
	Arch   string `json:"arch"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Manifest 是一个版本的发布清单。
type Manifest struct {
	Version   string     `json:"version"`
	Artifacts []Artifact `json:"artifacts"`
}

// Encode 返回清单的 JSON 编码（签名针对这些字节）。
func (m Manifest) Encode() []byte {
	raw, _ := json.MarshalIndent(m, "", "  ")
	return append(raw, '\n')
}

// Artifact 返回指定平台的二进制。
func (m *Manifest) Artifact(goos, goarch string) (*Artifact, error) {
	for i := range m.Artifacts {
		if a := &m.Artifacts[i]; a.OS == goos && a.Arch == goarch {
			return a, nil
		}
	}
	return nil, fmt.Errorf("release %s has no %s/%s binary", m.Version, goos, goarch)
}

// ParseManifest 严格解析清单：拒绝未知字段，校验版本号、文件名、摘要与大小。
func ParseManifest(raw []byte) (*Manifest, error) {
	if len(raw) > MaxManifestSize {
		return nil, errors.New("manifest is too large")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var m Manifest
	if err := dec.Decode(&m); err != nil {
		return nil, fmt.Errorf("invalid manifest: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid manifest: trailing data")
	}
	if !ValidVersion(m.Version) {
		return nil, fmt.Errorf("invalid manifest: version %q", m.Version)
	}
	if len(m.Artifacts) == 0 || len(m.Artifacts) > 8 {
		return nil, errors.New("invalid manifest: artifacts")
	}
	seen := map[string]bool{}
	for _, a := range m.Artifacts {
		if !artifactRe.MatchString(a.Name) || a.Name != "airnode-agent-"+a.OS+"-"+a.Arch+".tar.gz" || seen[a.Name] {
			return nil, fmt.Errorf("invalid manifest: artifact %q", a.Name)
		}
		seen[a.Name] = true
		if !sha256Re.MatchString(a.SHA256) || a.Size <= 0 || a.Size > MaxBinarySize {
			return nil, fmt.Errorf("invalid manifest: artifact %q digest or size", a.Name)
		}
	}
	return &m, nil
}

// Build 由发布压缩包生成清单（CI 调用）。文件名必须是 airnode-agent-linux-<arch>.tar.gz。
func Build(version string, files []string) (Manifest, error) {
	if !ValidVersion(version) {
		return Manifest{}, fmt.Errorf("invalid version %q (want vMAJOR.MINOR.PATCH)", version)
	}
	m := Manifest{Version: version, Artifacts: []Artifact{}}
	for _, file := range files {
		name := filepath.Base(file)
		match := artifactRe.FindStringSubmatch(name)
		if match == nil {
			return Manifest{}, fmt.Errorf("unexpected file name %q", name)
		}
		f, err := os.Open(file)
		if err != nil {
			return Manifest{}, err
		}
		h := sha256.New()
		size, err := io.Copy(h, f)
		f.Close()
		if err != nil {
			return Manifest{}, err
		}
		m.Artifacts = append(m.Artifacts, Artifact{
			Name: name, OS: "linux", Arch: match[1], SHA256: hex.EncodeToString(h.Sum(nil)), Size: size,
		})
	}
	if _, err := ParseManifest(m.Encode()); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

func message(manifest []byte) []byte {
	return append([]byte(signingContext), manifest...)
}

// Sign 返回清单签名文件的内容（base64）。
func Sign(key ed25519.PrivateKey, manifest []byte) []byte {
	return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(key, message(manifest))) + "\n")
}

// Verify 用任一受信任的公钥验证清单签名。
func Verify(keys []ed25519.PublicKey, manifest, signature []byte) error {
	if len(keys) == 0 {
		return ErrNoTrustedKeys
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(signature)))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return errors.New("malformed manifest signature")
	}
	msg := message(manifest)
	for _, k := range keys {
		if ed25519.Verify(k, msg, sig) {
			return nil
		}
	}
	return errors.New("manifest signature does not match any trusted key")
}

// ErrNoTrustedKeys 表示本构建没有内嵌任何发布公钥：无法验签，也就不能自升级。
var ErrNoTrustedKeys = errors.New("this build has no trusted release keys (agent/internal/release/trusted_keys.txt is empty)")

//go:embed trusted_keys.txt
var trustedKeys string

// TrustedKeys 返回内嵌的发布公钥（每行一个 base64 编码的 Ed25519 公钥，# 开头为注释；可同时保留多个以轮换）。
func TrustedKeys() ([]ed25519.PublicKey, error) { return ParseKeys(trustedKeys) }

// ParseKeys 解析公钥列表。
func ParseKeys(text string) ([]ed25519.PublicKey, error) {
	var keys []ed25519.PublicKey
	sc := bufio.NewScanner(strings.NewReader(text))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, err := ParsePublicKey(line)
		if err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	return keys, nil
}

// ParsePublicKey 解析 base64 编码的 Ed25519 公钥。
func ParsePublicKey(s string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("invalid release public key %q", s)
	}
	return ed25519.PublicKey(raw), nil
}

// ParsePrivateKey 解析 base64 编码的 Ed25519 私钥种子（32 字节）。
func ParsePrivateKey(s string) (ed25519.PrivateKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil || len(raw) != ed25519.SeedSize {
		return nil, errors.New("invalid signing key: want base64 of a 32-byte Ed25519 seed")
	}
	return ed25519.NewKeyFromSeed(raw), nil
}

// EncodePrivateKey 返回私钥种子的 base64 编码。
func EncodePrivateKey(k ed25519.PrivateKey) string {
	return base64.StdEncoding.EncodeToString(k.Seed())
}

// EncodePublicKey 返回公钥的 base64 编码。
func EncodePublicKey(k ed25519.PublicKey) string { return base64.StdEncoding.EncodeToString(k) }
