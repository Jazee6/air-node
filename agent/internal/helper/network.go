package helper

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	sysctlConf  = "/etc/sysctl.d/90-airnode.conf"
	modulesConf = "/etc/modules-load.d/airnode.conf"
)

type sysctl struct{ key, value string }

// 网络调优：BBR + fq，调大 TCP/UDP 缓冲区（照顾 Hysteria2 的 QUIC）与连接队列（architecture §7.8）
var networkSysctls = []sysctl{
	{"net.core.default_qdisc", "fq"},
	{"net.ipv4.tcp_congestion_control", "bbr"},
	{"net.core.rmem_max", "16777216"},
	{"net.core.wmem_max", "16777216"},
	{"net.core.rmem_default", "1048576"},
	{"net.core.wmem_default", "1048576"},
	{"net.ipv4.tcp_rmem", "4096 131072 16777216"},
	{"net.ipv4.tcp_wmem", "4096 65536 16777216"},
	{"net.core.netdev_max_backlog", "16384"},
	{"net.core.somaxconn", "8192"},
	{"net.ipv4.tcp_max_syn_backlog", "8192"},
	{"net.ipv4.tcp_fastopen", "3"},
	{"net.ipv4.tcp_mtu_probing", "1"},
	{"net.ipv4.tcp_slow_start_after_idle", "0"},
}

func (h *Helper) procSys(key string) string {
	return h.path(filepath.Join("/proc/sys", strings.ReplaceAll(key, ".", "/")))
}

func (h *Helper) readSysctl(key string) (string, error) {
	raw, err := os.ReadFile(h.procSys(key))
	if err != nil {
		return "", err
	}
	return strings.Join(strings.Fields(string(raw)), " "), nil
}

func (h *Helper) writeSysctl(key, value string) error {
	return os.WriteFile(h.procSys(key), []byte(value+"\n"), 0o644)
}

func (h *Helper) network(ctx context.Context, rec *record, enabled bool) protocol.HelperItem {
	if !enabled {
		return h.revertNetwork(rec)
	}
	// 内核模块：内置时 modprobe 失败无妨，以可用的拥塞控制算法为准
	_, _ = h.Run.Run(ctx, nil, "modprobe", "tcp_bbr")
	available, _ := h.readSysctl("net.ipv4.tcp_available_congestion_control")
	bbr := strings.Contains(" "+available+" ", " bbr ")

	if rec.SysctlBackup == nil {
		backup := map[string]string{}
		for _, s := range networkSysctls {
			if v, err := h.readSysctl(s.key); err == nil {
				backup[s.key] = v
			}
		}
		if len(backup) == 0 {
			return unsupported("sysctl is not available (container?)")
		}
		rec.SysctlBackup = backup
		// 先保存原值再修改：中途失败也能还原
		if err := h.saveRecord(*rec); err != nil {
			return failed(err)
		}
	}

	var conf strings.Builder
	conf.WriteString("# Managed by AirNode (airnode-agent helper). Revert from the AirNode admin UI.\n")
	var skipped, applied []string
	for _, s := range networkSysctls {
		if s.key == "net.ipv4.tcp_congestion_control" && !bbr {
			skipped = append(skipped, "bbr (not available in this kernel)")
			continue
		}
		if _, ok := rec.SysctlBackup[s.key]; !ok {
			skipped = append(skipped, s.key)
			continue
		}
		if err := h.writeSysctl(s.key, s.value); err != nil {
			skipped = append(skipped, s.key)
			continue
		}
		applied = append(applied, s.key)
		fmt.Fprintf(&conf, "%s = %s\n", s.key, s.value)
	}
	if len(applied) == 0 {
		h.revertNetwork(rec)
		return unsupported("sysctl is read-only on this node (container?)")
	}
	if err := writeManaged(h.path(sysctlConf), conf.String()); err != nil {
		return failed(err)
	}
	if bbr {
		if err := writeManaged(h.path(modulesConf), "tcp_bbr\n"); err != nil {
			return failed(err)
		}
	}
	if len(skipped) > 0 {
		return on("not applied: " + strings.Join(skipped, ", "))
	}
	return on("bbr + fq")
}

func (h *Helper) revertNetwork(rec *record) protocol.HelperItem {
	if rec.SysctlBackup == nil {
		return off()
	}
	var errs []string
	for key, value := range rec.SysctlBackup {
		if err := h.writeSysctl(key, value); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, key)
		}
	}
	for _, p := range []string{sysctlConf, modulesConf} {
		if err := os.Remove(h.path(p)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return failed(err)
		}
	}
	rec.SysctlBackup = nil
	if len(errs) > 0 {
		return protocol.HelperItem{State: protocol.ItemOff, Message: "could not restore: " + strings.Join(errs, ", ")}
	}
	return off()
}

// writeManaged 写入 root 管理的配置文件
func writeManaged(path, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".airnode-tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
