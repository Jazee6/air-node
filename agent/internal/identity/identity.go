// Package identity 管理节点身份：控制面地址、nodeId 与 Ed25519 私钥。
package identity

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const FileName = "identity.json"

type Identity struct {
	Server     string             `json:"server"`
	NodeID     string             `json:"nodeId"`
	PrivateKey ed25519.PrivateKey `json:"-"`
}

type fileFormat struct {
	Server string `json:"server"`
	NodeID string `json:"nodeId"`
	// Ed25519 种子（32 字节），base64url
	Seed string `json:"seed"`
}

var enc = base64.RawURLEncoding

// NewKey 生成新的 Ed25519 私钥。
func NewKey() (ed25519.PrivateKey, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	return priv, err
}

// PublicKeyString 返回原始 32 字节公钥的 base64url。
func PublicKeyString(priv ed25519.PrivateKey) string {
	return enc.EncodeToString(priv.Public().(ed25519.PublicKey))
}

func Load(stateDir string) (*Identity, error) {
	raw, err := os.ReadFile(filepath.Join(stateDir, FileName))
	if err != nil {
		return nil, err
	}
	var f fileFormat
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("parse %s: %w", FileName, err)
	}
	seed, err := enc.DecodeString(f.Seed)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("identity: invalid private key")
	}
	if f.Server == "" || f.NodeID == "" {
		return nil, errors.New("identity: missing server or nodeId")
	}
	return &Identity{Server: f.Server, NodeID: f.NodeID, PrivateKey: ed25519.NewKeyFromSeed(seed)}, nil
}

// Save 原子地写入 identity.json，权限 0600。
func (id *Identity) Save(stateDir string) error {
	raw, err := json.MarshalIndent(fileFormat{
		Server: id.Server,
		NodeID: id.NodeID,
		Seed:   enc.EncodeToString(id.PrivateKey.Seed()),
	}, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(filepath.Join(stateDir, FileName), raw, 0o600)
}

// SignHeaders 设置连接认证所需的请求头（architecture §6.2）。
func (id *Identity) SignHeaders(h http.Header, path string, now time.Time) {
	ts := now.Unix()
	sig := ed25519.Sign(id.PrivateKey, []byte(protocol.SigningPayload(id.NodeID, ts, path)))
	h.Set(protocol.HeaderNode, id.NodeID)
	h.Set(protocol.HeaderTimestamp, strconv.FormatInt(ts, 10))
	h.Set(protocol.HeaderSignature, enc.EncodeToString(sig))
}

// WriteFileAtomic 先写临时文件再改名，避免中途崩溃留下半个文件。
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(perm); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
