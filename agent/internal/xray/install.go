package xray

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// DefaultReleaseBase 是 Xray 官方发布地址。
const DefaultReleaseBase = "https://github.com/XTLS/Xray-core/releases/download"

// 从压缩包中提取的文件
var bundleFiles = []string{"xray", "geoip.dat", "geosite.dat"}

// AssetName 返回当前架构对应的官方发布包名。
func AssetName(goarch string) (string, error) {
	switch goarch {
	case "amd64":
		return "Xray-linux-64.zip", nil
	case "arm64":
		return "Xray-linux-arm64-v8a.zip", nil
	default:
		return "", fmt.Errorf("unsupported architecture %q", goarch)
	}
}

// Installer 按版本下载 Xray，校验官方 .dgst 中的 SHA2-256 后解压到 dir/<version>/。
type Installer struct {
	Dir         string
	ReleaseBase string
	Client      *http.Client
	GOARCH      string
}

func (in *Installer) versionDir(version string) string { return filepath.Join(in.Dir, version) }

// Binary 返回某个版本已安装的二进制路径。
func (in *Installer) Binary(version string) string {
	return filepath.Join(in.versionDir(version), "xray")
}

// Ensure 确保指定版本已安装，返回二进制路径。
func (in *Installer) Ensure(ctx context.Context, version string) (string, error) {
	if c, err := CompareVersions(version, protocol.MinXrayVersion); err != nil {
		return "", err
	} else if c < 0 {
		return "", fmt.Errorf("xray %s is older than the minimum supported %s", version, protocol.MinXrayVersion)
	}
	bin := in.Binary(version)
	if _, err := os.Stat(bin); err == nil {
		return bin, nil
	}
	goarch := in.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	asset, err := AssetName(goarch)
	if err != nil {
		return "", err
	}
	base := in.ReleaseBase
	if base == "" {
		base = DefaultReleaseBase
	}
	url := fmt.Sprintf("%s/%s/%s", strings.TrimRight(base, "/"), version, asset)

	dgst, err := in.fetch(ctx, url+".dgst", 1<<20)
	if err != nil {
		return "", fmt.Errorf("download digest: %w", err)
	}
	want, err := ParseDigest(dgst)
	if err != nil {
		return "", err
	}
	archive, err := in.fetch(ctx, url, 200<<20)
	if err != nil {
		return "", fmt.Errorf("download xray: %w", err)
	}
	sum := sha256.Sum256(archive)
	if got := hex.EncodeToString(sum[:]); !strings.EqualFold(got, want) {
		return "", fmt.Errorf("xray %s checksum mismatch: got %s, want %s", version, got, want)
	}
	if err := in.extract(archive, version); err != nil {
		return "", err
	}
	return bin, nil
}

const lastGoodFile = "last-good"

// LastGood 返回上次成功启动的版本；没有记录或该版本已不存在时为空。
func (in *Installer) LastGood() string {
	raw, err := os.ReadFile(filepath.Join(in.Dir, lastGoodFile))
	if err != nil {
		return ""
	}
	v := strings.TrimSpace(string(raw))
	if _, err := parseVersion(v); err != nil {
		return ""
	}
	if _, err := os.Stat(in.Binary(v)); err != nil {
		return ""
	}
	return v
}

// MarkGood 记录成功启动的版本：Agent 重启后目标版本无法运行时据此回退。
func (in *Installer) MarkGood(version string) error {
	if in.LastGood() == version {
		return nil
	}
	if err := os.MkdirAll(in.Dir, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(in.Dir, lastGoodFile), []byte(version+"\n"), 0o644)
}

// Prune 删除 keep 以外的已安装版本。
func (in *Installer) Prune(keep ...string) {
	entries, err := os.ReadDir(in.Dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() || contains(keep, e.Name()) {
			continue
		}
		if _, err := parseVersion(e.Name()); err != nil {
			continue
		}
		_ = os.RemoveAll(filepath.Join(in.Dir, e.Name()))
	}
}

func (in *Installer) fetch(ctx context.Context, url string, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	client := in.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: HTTP %d", url, res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("GET %s: response too large", url)
	}
	return data, nil
}

// ParseDigest 从官方 .dgst 文件中取出 SHA2-256 值。
func ParseDigest(dgst []byte) (string, error) {
	sc := bufio.NewScanner(bytes.NewReader(dgst))
	for sc.Scan() {
		name, value, ok := strings.Cut(sc.Text(), "=")
		if ok && strings.TrimSpace(name) == "SHA2-256" {
			v := strings.TrimSpace(value)
			if len(v) == 64 {
				return v, nil
			}
		}
	}
	return "", errors.New("SHA2-256 not found in digest file")
}

func (in *Installer) extract(archive []byte, version string) error {
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return fmt.Errorf("open xray archive: %w", err)
	}
	if err := os.MkdirAll(in.Dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(in.Dir, ".install-"+version+"-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	found := map[string]bool{}
	for _, f := range zr.File {
		name := filepath.Base(f.Name)
		if f.Name != name || !contains(bundleFiles, name) {
			continue
		}
		mode := os.FileMode(0o644)
		if name == "xray" {
			mode = 0o755
		}
		if err := extractFile(f, filepath.Join(tmp, name), mode); err != nil {
			return err
		}
		found[name] = true
	}
	if !found["xray"] {
		return errors.New("xray binary not found in archive")
	}
	dst := in.versionDir(version)
	_ = os.RemoveAll(dst)
	return os.Rename(tmp, dst)
}

func extractFile(f *zip.File, dst string, mode os.FileMode) error {
	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, io.LimitReader(rc, 200<<20)); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
