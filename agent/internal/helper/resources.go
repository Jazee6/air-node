package helper

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	limitsConf        = "/etc/security/limits.d/90-airnode.conf"
	systemdLimitsConf = "/etc/systemd/system.conf.d/90-airnode.conf"
	fstab             = "/etc/fstab"
	// swapfile 位于 helper 自己的目录
	swapfile = StatusDir + "/swapfile"

	gib = int64(1) << 30
	// 内存不超过这个值且没有 swap 时创建 swapfile
	swapMemoryLimit = 2 * gib
	nofile          = 1048576
)

func (h *Helper) effectiveNofile() int {
	limit := nofile
	raw, err := os.ReadFile(h.path("/proc/sys/fs/nr_open"))
	if err == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && n > 0 && n < limit {
			limit = n
		}
	}
	return limit
}

func (h *Helper) resources(ctx context.Context, rec *record, enabled bool) protocol.HelperItem {
	if !enabled {
		return h.revertResources(ctx, rec)
	}
	limit := h.effectiveNofile()
	limitsBody := fmt.Sprintf("# Managed by AirNode (airnode-agent helper). Revert from the AirNode admin UI.\n* soft nofile %d\n* hard nofile %d\nroot soft nofile %d\nroot hard nofile %d\n", limit, limit, limit, limit)
	systemdBody := fmt.Sprintf("# Managed by AirNode (airnode-agent helper). Revert from the AirNode admin UI.\n[Manager]\nDefaultLimitNOFILE=%d\n", limit)
	if err := writeManaged(h.path(limitsConf), limitsBody); err != nil {
		return failed(err)
	}
	if err := writeManaged(h.path(systemdLimitsConf), systemdBody); err != nil {
		return failed(err)
	}
	rec.Limits = true
	msg := fmt.Sprintf("nofile %d", limit)
	swap, err := h.ensureSwap(ctx, rec)
	if err != nil {
		return protocol.HelperItem{State: protocol.ItemFailed, Message: tail(msg+"; swap: "+err.Error(), 1000)}
	}
	return on(msg + "; " + swap)
}

// ensureSwap 在内存不超过 2 GiB 且没有 swap 时创建 swapfile，返回说明
func (h *Helper) ensureSwap(ctx context.Context, rec *record) (string, error) {
	path := h.path(swapfile)
	if rec.Swapfile {
		if _, err := os.Stat(path); err == nil {
			if !h.swapActive(swapfile) {
				if _, err := h.Run.Run(ctx, nil, "swapon", swapfile); err != nil {
					return "", err
				}
			}
			return "swapfile active", nil
		}
		// 文件已不存在：按需重新创建
		rec.Swapfile = false
	}
	if virt, _ := h.Run.Run(ctx, nil, "systemd-detect-virt", "--container"); strings.TrimSpace(virt) != "" &&
		strings.TrimSpace(virt) != "none" {
		return "swap skipped (container: " + strings.TrimSpace(virt) + ")", nil
	}
	mem, err := h.memTotal()
	if err != nil {
		return "", err
	}
	if mem > swapMemoryLimit {
		return "swap skipped (memory > 2 GiB)", nil
	}
	if h.hasSwap() {
		return "swap already present", nil
	}
	size := gib
	if mem > gib {
		size = 2 * gib
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(h.path(StatusDir), &st); err == nil {
		if free := int64(st.Bavail) * int64(st.Bsize); free < size+gib {
			return fmt.Sprintf("swap skipped (only %d MiB free disk)", free>>20), nil
		}
	}
	if err := h.createSwap(ctx, size); err != nil {
		return "", err
	}
	rec.Swapfile = true
	return fmt.Sprintf("swapfile %d GiB created", size/gib), nil
}

func (h *Helper) createSwap(ctx context.Context, size int64) error {
	path := h.path(swapfile)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		// 文件已存在或其他打开错误：不要误删可能原本就存在的文件
		return err
	}
	f.Close()

	swappedOn := false
	cleanup := func() {
		if swappedOn {
			_, _ = h.Run.Run(ctx, nil, "swapoff", swapfile)
		}
		_ = os.Remove(path)
	}

	writeZeroAndEnable := func() error {
		if _, err := h.Run.Run(ctx, nil, "dd", "if=/dev/zero", "of="+swapfile, "bs=1M",
			"count="+strconv.FormatInt(size>>20, 10), "status=none"); err != nil {
			return err
		}
		if err := os.Chmod(path, 0o600); err != nil {
			return err
		}
		if _, err := h.Run.Run(ctx, nil, "mkswap", swapfile); err != nil {
			return err
		}
		_, err := h.Run.Run(ctx, nil, "swapon", swapfile)
		return err
	}

	if _, err := h.Run.Run(ctx, nil, "fallocate", "-l", strconv.FormatInt(size, 10), swapfile); err == nil {
		if err := os.Chmod(path, 0o600); err != nil {
			cleanup()
			return err
		}
		if _, err := h.Run.Run(ctx, nil, "mkswap", swapfile); err != nil {
			cleanup()
			return err
		}
		if _, err := h.Run.Run(ctx, nil, "swapon", swapfile); err != nil {
			// Btrfs/XFS 等文件系统上 fallocate 可能成功但 swapon 拒绝带空洞的文件：
			// 删除后改用 dd 写零并重试 mkswap + swapon
			_ = os.Remove(path)
			f2, createErr := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if createErr != nil {
				return fmt.Errorf("swapon after fallocate failed (%v); recreate swapfile: %w", err, createErr)
			}
			f2.Close()
			if ddErr := writeZeroAndEnable(); ddErr != nil {
				cleanup()
				return ddErr
			}
		}
	} else {
		// 部分文件系统不支持 fallocate：改用写零
		if err := writeZeroAndEnable(); err != nil {
			cleanup()
			return err
		}
	}
	swappedOn = true

	if err := h.editFstab(func(lines []string) []string {
		return append(lines, swapfile+" none swap sw 0 0 # airnode")
	}); err != nil {
		cleanup()
		return err
	}
	return nil
}

func (h *Helper) revertResources(ctx context.Context, rec *record) protocol.HelperItem {
	if rec.Swapfile {
		if h.swapActive(swapfile) {
			if _, err := h.Run.Run(ctx, nil, "swapoff", swapfile); err != nil {
				return failed(fmt.Errorf("swapoff: %w", err))
			}
		}
		if err := h.editFstab(func(lines []string) []string {
			out := lines[:0]
			for _, l := range lines {
				if !strings.HasPrefix(strings.TrimSpace(l), swapfile+" ") {
					out = append(out, l)
				}
			}
			return out
		}); err != nil {
			return failed(err)
		}
		if err := os.Remove(h.path(swapfile)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return failed(err)
		}
		rec.Swapfile = false
	}
	if rec.Limits {
		for _, p := range []string{limitsConf, systemdLimitsConf} {
			if err := os.Remove(h.path(p)); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return failed(err)
			}
		}
		rec.Limits = false
	}
	return off()
}

func (h *Helper) editFstab(fn func([]string) []string) error {
	path := h.path(fstab)
	raw, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	content := strings.TrimRight(string(raw), "\n")
	var lines []string
	if content != "" {
		lines = strings.Split(content, "\n")
	}
	lines = fn(lines)
	mode := os.FileMode(0o644)
	if info, err := os.Stat(path); err == nil {
		mode = info.Mode().Perm()
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return identity.WriteFileAtomic(path, []byte(strings.Join(lines, "\n")+"\n"), mode)
}

func (h *Helper) memTotal() (int64, error) {
	f, err := os.Open(h.path("/proc/meminfo"))
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[0] == "MemTotal:" {
			kb, err := strconv.ParseInt(fields[1], 10, 64)
			if err != nil {
				return 0, err
			}
			return kb << 10, nil
		}
	}
	return 0, errors.New("MemTotal not found in /proc/meminfo")
}

// swapEntries 返回 /proc/swaps 中的设备或文件
func (h *Helper) swapEntries() []string {
	raw, err := os.ReadFile(h.path("/proc/swaps"))
	if err != nil {
		return nil
	}
	var out []string
	for i, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if i == 0 || len(fields) == 0 {
			continue
		}
		out = append(out, fields[0])
	}
	return out
}

func (h *Helper) hasSwap() bool { return len(h.swapEntries()) > 0 }

func (h *Helper) swapActive(path string) bool {
	for _, e := range h.swapEntries() {
		if e == path {
			return true
		}
	}
	return false
}
