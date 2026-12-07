package helper

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/release"
)

// Agent 自升级（ADR-0006）：Agent 只写下 {version, id}；发布地址编译在二进制中（或由 root 所有的
// 命令行参数指定），清单必须由内嵌公钥签名，版本必须比本二进制新（防止回滚到有漏洞的旧版本）。

const (
	// UpgradeFile 是 Agent 写入的升级请求（与 desired.json 同目录）
	UpgradeFile    = "upgrade.json"
	maxUpgradeSize = 1 << 10
	// AgentUnit 是升级后需要重启的服务
	AgentUnit = "airnode-agent.service"
)

var upgradeIDRe = regexp.MustCompile(`^[0-9A-Za-z_-]{1,64}$`)

// UpgradeRequest 是 Agent 写给 helper 的升级请求。
type UpgradeRequest struct {
	Version string `json:"version"`
	ID      string `json:"id"`
}

// Encode 返回升级请求的 JSON 编码。
func (r UpgradeRequest) Encode() []byte {
	raw, _ := json.Marshal(r)
	return append(raw, '\n')
}

// ParseUpgrade 严格解析升级请求。
func ParseUpgrade(raw []byte) (*UpgradeRequest, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var r UpgradeRequest
	if err := dec.Decode(&r); err != nil {
		return nil, fmt.Errorf("invalid upgrade.json: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid upgrade.json: trailing data")
	}
	if !release.ValidVersion(r.Version) {
		return nil, fmt.Errorf("invalid upgrade.json: version %q", r.Version)
	}
	if !upgradeIDRe.MatchString(r.ID) {
		return nil, errors.New("invalid upgrade.json: id")
	}
	return &r, nil
}

// Upgrader 下载、验签并安装 Agent 的新版本。
type Upgrader struct {
	// Binary 是要替换的二进制（helper 自身，取自 os.Executable）
	Binary string
	// CurrentVersion 是本二进制的版本；"dev" 构建不做版本比较
	CurrentVersion string
	// ReleaseBase 默认为 release.DefaultBase，必须是 https
	ReleaseBase string
	Client      *http.Client
	// Keys 为空时使用 TrustedKeys 返回的公钥
	Keys []ed25519.PublicKey
	// TrustedKeys 返回内嵌的发布公钥，默认为 release.TrustedKeys
	TrustedKeys func() ([]ed25519.PublicKey, error)
	GOARCH      string
	// HealthDelay 是重启后检查服务状态前的等待时间；为 0 时不检查
	HealthDelay time.Duration
}

// upgrade 处理 upgrade.json 中尚未处理过的请求，结果记入 record；返回值为 nil 表示没有新请求。
func (h *Helper) upgrade(ctx context.Context, rec *record) *protocol.AgentUpgrade {
	if h.UpgradePath == "" || h.Upgrader == nil {
		return nil
	}
	raw, err := readUntrusted(h.path(h.UpgradePath), maxUpgradeSize)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var req *UpgradeRequest
	if err == nil {
		req, err = ParseUpgrade(raw)
	}
	if err != nil {
		sum := sha256.Sum256(raw)
		id := "invalid-" + hex.EncodeToString(sum[:8])
		if rec.UpgradeID == id {
			return nil
		}
		rec.UpgradeID = id
		res := &protocol.AgentUpgrade{ID: id, Version: "", State: protocol.UpgradeFailed, Message: tail(err.Error(), 1000), At: h.now().UnixMilli()}
		h.logger().Error("reject upgrade request", "err", err)
		rec.Upgrade = res
		return res
	}
	if rec.UpgradeID == req.ID {
		// 已处理过（helper 每次运行都会看到这个文件）：不重复下载
		return nil
	}
	rec.UpgradeID = req.ID
	res := h.Upgrader.Install(ctx, h.Run, req.Version)
	res.ID, res.At = req.ID, h.now().UnixMilli()
	rec.Upgrade = res
	h.logger().Info("agent upgrade", "version", req.Version, "state", res.State, "message", res.Message)
	return res
}

// Install 安装 version 并重启 Agent；结果的 ID 与 At 由调用方填写。
func (u *Upgrader) Install(ctx context.Context, run Runner, version string) *protocol.AgentUpgrade {
	res := &protocol.AgentUpgrade{Version: version}
	if err := u.install(ctx, run, version); err != nil {
		res.State, res.Message = protocol.UpgradeFailed, tail(err.Error(), 1000)
		if errors.Is(err, release.ErrNoTrustedKeys) {
			res.State = protocol.UpgradeUnsupported
		}
		return res
	}
	res.State = protocol.UpgradeSucceeded
	return res
}

func (u *Upgrader) install(ctx context.Context, run Runner, version string) error {
	keys := u.Keys
	if len(keys) == 0 {
		load := u.TrustedKeys
		if load == nil {
			load = release.TrustedKeys
		}
		var err error
		if keys, err = load(); err != nil {
			return err
		}
		if len(keys) == 0 {
			return release.ErrNoTrustedKeys
		}
	}
	if !release.ValidVersion(version) {
		return fmt.Errorf("invalid version %q", version)
	}
	if u.CurrentVersion != "dev" {
		if !release.ValidVersion(u.CurrentVersion) {
			return fmt.Errorf("installed version %q cannot be compared", u.CurrentVersion)
		}
		cmp, err := release.CompareVersions(version, u.CurrentVersion)
		if err != nil {
			return fmt.Errorf("compare versions: %w", err)
		}
		if cmp <= 0 {
			return fmt.Errorf("%s is not newer than the installed %s (downgrades are refused)", version, u.CurrentVersion)
		}
	}
	base := strings.TrimRight(u.ReleaseBase, "/")
	if base == "" {
		base = release.DefaultBase
	}
	if !strings.HasPrefix(base, "https://") {
		return fmt.Errorf("release base must be https: %s", base)
	}
	goarch := u.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	dir := base + "/" + version + "/"

	manifestRaw, err := u.fetch(ctx, dir+release.ManifestFile, release.MaxManifestSize)
	if err != nil {
		return fmt.Errorf("download manifest: %w", err)
	}
	sig, err := u.fetch(ctx, dir+release.SignatureFile, release.MaxSignatureSize)
	if err != nil {
		return fmt.Errorf("download signature: %w", err)
	}
	if err := release.Verify(keys, manifestRaw, sig); err != nil {
		return err
	}
	m, err := release.ParseManifest(manifestRaw)
	if err != nil {
		return err
	}
	if m.Version != version {
		return fmt.Errorf("manifest is for %s, not %s", m.Version, version)
	}
	art, err := m.Artifact("linux", goarch)
	if err != nil {
		return err
	}

	tmp, err := u.download(ctx, dir+art.Name, art)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	out, err := run.Run(ctx, nil, tmp, "version")
	if err != nil {
		return fmt.Errorf("new binary does not run: %w", err)
	}
	if got := strings.TrimSpace(out); got != "airnode-agent "+version {
		return fmt.Errorf("new binary reports %q", tail(got, 100))
	}

	// 保留旧版本（硬链接，不留空窗），再原子替换
	old := u.Binary + ".old"
	_ = os.Remove(old)
	if err := os.Link(u.Binary, old); err != nil {
		return fmt.Errorf("keep old binary: %w", err)
	}
	if err := os.Rename(tmp, u.Binary); err != nil {
		return fmt.Errorf("replace binary: %w", err)
	}
	if _, err := run.Run(ctx, nil, "systemctl", "restart", AgentUnit); err != nil {
		return u.rollback(ctx, run, old, fmt.Errorf("restart agent: %w", err))
	}
	if u.HealthDelay > 0 {
		// Restart=always 下崩溃循环的服务也可能恰好处于 active：同时比较自动重启次数
		before := restarts(ctx, run)
		select {
		case <-ctx.Done():
			// 健康检查未完成前被中断：回滚到旧二进制，避免磁盘上残留未验证的新版本与失败状态不一致
			return u.rollback(ctx, run, old, fmt.Errorf("upgrade interrupted during health check: %w", ctx.Err()))
		case <-time.After(u.HealthDelay):
		}
		_, err := run.Run(ctx, nil, "systemctl", "is-active", "--quiet", AgentUnit)
		if err != nil || restarts(ctx, run) != before {
			return u.rollback(ctx, run, old, errors.New("new agent did not stay running"))
		}
	}
	return nil
}

// restarts 返回服务被自动重启的次数（读取失败时为空字符串）
func restarts(ctx context.Context, run Runner) string {
	out, err := run.Run(ctx, nil, "systemctl", "show", "-p", "NRestarts", "--value", AgentUnit)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// rollback 换回旧二进制并重启（使用脱离父取消信号的短超时上下文，确保取消时也能完成回滚）
func (u *Upgrader) rollback(ctx context.Context, run Runner, old string, cause error) error {
	if err := os.Rename(old, u.Binary); err != nil {
		return fmt.Errorf("%w; rollback failed: %v", cause, err)
	}
	rbCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if _, err := run.Run(rbCtx, nil, "systemctl", "restart", AgentUnit); err != nil {
		return fmt.Errorf("%w; rolled back, restart failed: %v", cause, err)
	}
	return fmt.Errorf("%w; rolled back", cause)
}

func (u *Upgrader) client() *http.Client {
	var c http.Client
	if u.Client != nil {
		c = *u.Client
	} else {
		c.Timeout = 10 * time.Minute
	}
	prev := c.CheckRedirect
	c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if req.URL.Scheme != "https" {
			return fmt.Errorf("refusing redirect to non-https URL: %s", req.URL.Scheme)
		}
		if prev != nil {
			return prev(req, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	return &c
}

func (u *Upgrader) get(ctx context.Context, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	res, err := u.client().Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, fmt.Errorf("GET %s: %s", url, res.Status)
	}
	return res, nil
}

func (u *Upgrader) fetch(ctx context.Context, url string, limit int64) ([]byte, error) {
	res, err := u.get(ctx, url)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, fmt.Errorf("GET %s: response too large", url)
	}
	return raw, nil
}

// download 下载压缩包到临时文件并校验大小与 SHA-256，再从中解压出 airnode-agent 到目标同目录的临时文件（0755）。
func (u *Upgrader) download(ctx context.Context, url string, art *release.Artifact) (string, error) {
	res, err := u.get(ctx, url)
	if err != nil {
		return "", fmt.Errorf("download archive: %w", err)
	}
	defer res.Body.Close()
	dir := filepath.Dir(u.Binary)
	af, err := os.CreateTemp(dir, ".airnode-agent-archive-*")
	if err != nil {
		return "", err
	}
	archivePath := af.Name()
	defer os.Remove(archivePath)

	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(af, h), io.LimitReader(res.Body, art.Size+1))
	if err != nil {
		af.Close()
		return "", fmt.Errorf("download archive: %w", err)
	}
	if n != art.Size {
		af.Close()
		return "", fmt.Errorf("archive size %d does not match the manifest (%d)", n, art.Size)
	}
	if hex.EncodeToString(h.Sum(nil)) != art.SHA256 {
		af.Close()
		return "", errors.New("archive checksum does not match the manifest")
	}
	if _, err := af.Seek(0, io.SeekStart); err != nil {
		af.Close()
		return "", err
	}
	tmp, err := extractBinary(af, dir)
	af.Close()
	if err != nil {
		return "", err
	}
	return tmp, nil
}

// extractBinary 从已验签校验的 .tar.gz 中提取唯一的 airnode-agent 普通文件（限制解压体积防炸弹）。
func extractBinary(r io.Reader, dir string) (string, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return "", fmt.Errorf("open gzip archive: %w", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var tmp string
	found := false
	cleanup := func(err error) (string, error) {
		if tmp != "" {
			os.Remove(tmp)
		}
		return "", err
	}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return cleanup(fmt.Errorf("read tar archive: %w", err))
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		if path.Clean(hdr.Name) != release.BinaryName {
			continue
		}
		if found {
			return cleanup(fmt.Errorf("archive contains duplicate %s entries", release.BinaryName))
		}
		found = true
		f, err := os.CreateTemp(dir, ".airnode-agent-*")
		if err != nil {
			return "", err
		}
		tmp = f.Name()
		n, err := io.Copy(f, io.LimitReader(tr, release.MaxBinarySize+1))
		if err != nil {
			f.Close()
			return cleanup(fmt.Errorf("extract binary: %w", err))
		}
		if n == 0 || n > release.MaxBinarySize {
			f.Close()
			return cleanup(fmt.Errorf("extracted binary size %d is out of range", n))
		}
		if err := f.Chmod(0o755); err != nil {
			f.Close()
			return cleanup(err)
		}
		if err := f.Sync(); err != nil {
			f.Close()
			return cleanup(err)
		}
		if err := f.Close(); err != nil {
			return cleanup(err)
		}
	}
	if !found {
		return cleanup(fmt.Errorf("archive does not contain %s", release.BinaryName))
	}
	return tmp, nil
}
