package helper

import (
	"context"
	"strings"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// timeSync 确保 chrony 或 systemd-timesyncd 已启用；关闭时不做改动（architecture §7.8）
func (h *Helper) timeSync(ctx context.Context, enabled bool) protocol.HelperItem {
	if !enabled {
		return off()
	}
	for _, unit := range []string{"chronyd", "chrony"} {
		if out, _ := h.Run.Run(ctx, nil, "systemctl", "is-active", unit); strings.TrimSpace(out) == "active" {
			return on("chrony")
		}
	}
	if out, err := h.Run.Run(ctx, nil, "timedatectl", "set-ntp", "true"); err != nil {
		return unsupported("no NTP service: " + strings.TrimSpace(out))
	}
	ntp, _ := h.Run.Run(ctx, nil, "timedatectl", "show", "-p", "NTP", "--value")
	if strings.TrimSpace(ntp) != "yes" {
		return unsupported("no NTP service (install chrony or systemd-timesyncd)")
	}
	synced, _ := h.Run.Run(ctx, nil, "timedatectl", "show", "-p", "NTPSynchronized", "--value")
	if strings.TrimSpace(synced) != "yes" {
		return on("systemd-timesyncd (not synchronized yet)")
	}
	return on("systemd-timesyncd")
}
