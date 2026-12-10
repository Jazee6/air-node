#!/usr/bin/env bash
# AirNode 节点安装脚本，作为 GitHub Release 附件发布（控制面不对外提供脚本）：
#   curl -fsSL https://github.com/Jazee6/air-node/releases/latest/download/install.sh | sudo bash -s -- --server <控制面地址> --token <接入令牌>
# 卸载：
#   curl -fsSL https://github.com/Jazee6/air-node/releases/latest/download/install.sh | sudo bash -s -- --uninstall
set -euo pipefail

# Agent 发布附件的下载前缀；Release 工作流发布时把它固定为本次版本的地址，保证脚本与二进制同版本
RELEASE_BASE="https://github.com/Jazee6/air-node/releases/latest/download"
PROJECT_URL="https://github.com/Jazee6/air-node"

AIRNODE_USER="airnode"
STATE_DIR="/var/lib/airnode"
BIN="/usr/local/bin/airnode-agent"
UNIT="/etc/systemd/system/airnode-agent.service"
HELPER_SERVICE="/etc/systemd/system/airnode-helper.service"
HELPER_PATH="/etc/systemd/system/airnode-helper.path"
HELPER_TIMER="/etc/systemd/system/airnode-helper.timer"
HELPER_DIR="/var/lib/airnode-helper"

SERVER=""
TOKEN=""
BINARY_URL=""
ACTION="install"
TUNE=1
TMP_DIR=""

cleanup_tmp() {
  [ -n "${TMP_DIR:-}" ] && rm -rf "$TMP_DIR"
}
trap cleanup_tmp EXIT

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: install.sh [--server URL --token TOKEN] [--binary-url URL] [--no-tune] [--uninstall]

  --server URL        AirNode control plane URL, e.g. https://panel.example.com (required with --token)
  --token TOKEN       enrollment token shown in the AirNode admin UI
  --binary-url URL    download airnode-agent from URL instead of GitHub Releases
  --no-tune           do not apply node tuning (network, swap and limits, time sync, firewall);
                      only takes effect on first enrollment, change it later in the admin UI
  --uninstall         stop the agent and remove all AirNode files from this node
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --server)
      [ $# -ge 2 ] || die "--server requires a value"
      SERVER="$2"; shift 2 ;;
    --token)
      [ $# -ge 2 ] || die "--token requires a value"
      TOKEN="$2"; shift 2 ;;
    --binary-url)
      [ $# -ge 2 ] || die "--binary-url requires a value"
      BINARY_URL="$2"; shift 2 ;;
    --no-tune) TUNE=0; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ -n "$TOKEN" ]; then
  [ -n "$SERVER" ] || die "--server is required with --token"
  case "$SERVER" in
    https://*|http://*) ;;
    *) die "--server must be an http(s) URL: $SERVER" ;;
  esac
  # 去掉末尾的 /，与控制面的 origin 保持一致
  while [ "${SERVER%/}" != "$SERVER" ]; do SERVER="${SERVER%/}"; done
fi

[ "$(id -u)" -eq 0 ] || die "please run as root (use sudo)"
command -v systemctl >/dev/null 2>&1 || die "systemd is required"

uninstall() {
  log "Stopping airnode-agent"
  systemctl disable --now airnode-agent.service >/dev/null 2>&1 || true
  systemctl disable --now airnode-helper.timer airnode-helper.path airnode-helper.service >/dev/null 2>&1 || true
  # 先还原节点调优、防火墙规则与端口跳跃转发，再删除二进制
  if [ -x "$BIN" ]; then
    log "Reverting node tuning and firewall rules"
    "$BIN" helper --revert-all --state-dir "$STATE_DIR" || log "Some changes could not be reverted, see the messages above"
  fi
  # 兜底清理：即使二进制已缺失或 --revert-all 失败，也在删除 HELPER_DIR 前关闭 swapfile 并移除 AirNode 管理的系统配置
  local swapfile="$HELPER_DIR/swapfile"
  if [ -f "$swapfile" ] || grep -qF "$swapfile" /proc/swaps 2>/dev/null; then
    swapoff "$swapfile" >/dev/null 2>&1 || true
  fi
  if [ -f /etc/fstab ] && awk -v p="$swapfile" '$1 == p { found=1 } END { exit !found }' /etc/fstab; then
    local tmp_fstab
    tmp_fstab="$(mktemp /etc/fstab.airnode-XXXXXX)"
    awk -v p="$swapfile" '$1 != p' /etc/fstab >"$tmp_fstab"
    chmod --reference=/etc/fstab "$tmp_fstab" 2>/dev/null || chmod 0644 "$tmp_fstab"
    mv "$tmp_fstab" /etc/fstab
  fi
  rm -f \
    /etc/sysctl.d/90-airnode.conf \
    /etc/modules-load.d/airnode.conf \
    /etc/security/limits.d/90-airnode.conf \
    /etc/systemd/system.conf.d/90-airnode.conf
  rm -f "$UNIT" "$HELPER_SERVICE" "$HELPER_PATH" "$HELPER_TIMER"
  systemctl daemon-reload
  rm -f "$BIN" "$BIN.old"
  rm -rf "$STATE_DIR" "$HELPER_DIR" || log "Could not remove all state directories (swapfile may still be active)"
  if id "$AIRNODE_USER" >/dev/null 2>&1; then
    userdel "$AIRNODE_USER" >/dev/null 2>&1 || true
  fi
  log "AirNode has been removed from this node"
}

detect_os() {
  [ -r /etc/os-release ] || die "cannot detect OS: /etc/os-release is missing"
  # shellcheck disable=SC1091
  . /etc/os-release
  case " ${ID:-} ${ID_LIKE:-} " in
    *" debian "*|*" ubuntu "*) PKG="apt" ;;
    *" rhel "*|*" centos "*|*" fedora "*|*" rocky "*|*" almalinux "*) PKG="dnf" ;;
    *) die "unsupported OS: ${PRETTY_NAME:-unknown} (Debian/Ubuntu/RHEL family only)" ;;
  esac
  OS_NAME="${PRETTY_NAME:-${ID:-linux}}"
}

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) die "unsupported architecture: $(uname -m) (amd64/arm64 only)" ;;
  esac
}

pkg_install() {
  if [ "$PKG" = "apt" ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q "$@"
  else
    yum install -y -q "$@"
  fi
}

has_unit() {
  local out
  out="$(systemctl list-unit-files --no-legend --no-pager "$1" 2>/dev/null || true)"
  printf '%s\n' "$out" | awk -v u="$1" '$1 == u { found=1 } END { exit !found }'
}

ensure_deps() {
  local pkgs=()
  command -v curl >/dev/null 2>&1 && [ -d /etc/ssl/certs ] || pkgs+=(curl ca-certificates)
  command -v tar >/dev/null 2>&1 || pkgs+=(tar)
  command -v gzip >/dev/null 2>&1 || pkgs+=(gzip)
  # Hysteria2 端口跳跃的 UDP 转发与原生 nftables 防火墙联动都需要 nft
  command -v nft >/dev/null 2>&1 || pkgs+=(nftables)
  if [ ${#pkgs[@]} -gt 0 ]; then
    log "Installing ${pkgs[*]}"
    pkg_install "${pkgs[@]}" || log "Could not install ${pkgs[*]}; continuing"
  fi
  # 时间同步单独安装，避免与既有 NTP 套件冲突时连带导致 nftables 未安装
  if [ "$TUNE" = 1 ] && [ -n "$TOKEN" ] && ! has_unit chronyd.service && ! has_unit chrony.service &&
    ! has_unit systemd-timesyncd.service && ! has_unit ntp.service && ! has_unit ntpd.service &&
    ! has_unit ntpsec.service && ! has_unit openntpd.service; then
    local ntp_pkg="chrony"
    [ "$PKG" = "apt" ] && ntp_pkg="systemd-timesyncd"
    log "Installing $ntp_pkg"
    if pkg_install "$ntp_pkg"; then
      if [ "$ntp_pkg" = "chrony" ]; then systemctl enable --now chronyd >/dev/null 2>&1 || true; fi
    else
      log "Could not install $ntp_pkg; continuing"
    fi
  fi
}

ensure_user() {
  if ! id "$AIRNODE_USER" >/dev/null 2>&1; then
    log "Creating user $AIRNODE_USER"
    local nologin
    nologin="$(command -v nologin || echo /sbin/nologin)"
    useradd --system --home-dir "$STATE_DIR" --no-create-home --shell "$nologin" "$AIRNODE_USER"
  fi
  install -d -o "$AIRNODE_USER" -g "$AIRNODE_USER" -m 0750 "$STATE_DIR"
  # Agent 在这里写入 helper 的期望状态；helper 自己的目录归 root 所有，airnode 只能读取（ADR-0006）
  install -d -o "$AIRNODE_USER" -g "$AIRNODE_USER" -m 0755 "$STATE_DIR/helper"
  install -d -o root -g root -m 0755 "$HELPER_DIR"
}

verify_sha256() {
  local file="$1" asset="$2" sums_file="$3" expected actual
  expected="$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1; exit }' "$sums_file")"
  [ -n "$expected" ] || die "checksum for $asset not found in SHA256SUMS"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{ print $1 }')"
  else
    die "sha256sum or shasum is required to verify the download"
  fi
  [ "$actual" = "$expected" ] || die "checksum mismatch for $asset (got $actual, expected $expected)"
  log "Verified SHA-256 checksum for $asset"
}

install_binary() {
  local asset="airnode-agent-linux-$ARCH.tar.gz"
  local url="${BINARY_URL:-$RELEASE_BASE/$asset}"
  local dir archive bin url_path
  TMP_DIR="$(mktemp -d)"
  dir="$TMP_DIR"
  archive="$dir/download"
  log "Downloading airnode-agent from $url"
  curl -fsSL --retry 3 -o "$archive" "$url" || die "download failed: $url"
  if [ -z "$BINARY_URL" ]; then
    local sums_url="$RELEASE_BASE/SHA256SUMS"
    local sums_file="$dir/SHA256SUMS"
    log "Verifying checksum against $sums_url"
    curl -fsSL --retry 3 -o "$sums_file" "$sums_url" || die "download failed: $sums_url"
    verify_sha256 "$archive" "$asset" "$sums_file"
  else
    log "Skipping SHA256SUMS verification for custom --binary-url"
  fi
  url_path="${url%%#*}"
  url_path="${url_path%%\?*}"
  case "$url_path" in
    *.tar.gz|*.tgz)
      tar -xzf "$archive" -C "$dir" airnode-agent || die "failed to extract airnode-agent from $url"
      bin="$dir/airnode-agent"
      ;;
    *)
      bin="$archive"
      ;;
  esac
  # 二进制归 root 所有，airnode 用户不可写（ADR-0006）
  install -o root -g root -m 0755 "$bin" "$BIN"
  rm -rf "$TMP_DIR"
  TMP_DIR=""
  "$BIN" version
}

enroll() {
  if [ -z "$TOKEN" ]; then
    [ -f "$STATE_DIR/identity.json" ] || die "--token is required for the first installation"
    log "Already enrolled, keeping the existing identity"
    return
  fi
  log "Enrolling this node"
  # 重新接入时先停止旧 Agent 并清理旧节点遗留状态，避免旧账本与期望状态污染新节点
  if [ -f "$STATE_DIR/identity.json" ]; then
    systemctl stop airnode-agent.service >/dev/null 2>&1 || true
    rm -f "$STATE_DIR/applied.json" "$STATE_DIR/ledger.db" "$STATE_DIR/node-traffic.json"
  fi
  # 以 airnode 身份运行，私钥文件归 airnode 所有且权限为 0600
  local tune=()
  [ "$TUNE" = 1 ] && tune=(--tune)
  runuser -u "$AIRNODE_USER" -- "$BIN" enroll --server "$SERVER" --token "$TOKEN" --state-dir "$STATE_DIR" --os "$OS_NAME" "${tune[@]}"
}

install_helper_units() {
  log "Installing helper units"
  # root oneshot：desired.json 或 upgrade.json 变化时由 .path 单元触发；开机时也执行一次，恢复不会持久化的 nftables 规则
  cat >"$HELPER_SERVICE" <<EOF
[Unit]
Description=AirNode helper (node tuning, firewall and port hopping)
Documentation=$PROJECT_URL
After=network-online.target nftables.service firewalld.service ufw.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN helper --state-dir $STATE_DIR
NoNewPrivileges=true
ProtectHome=true
PrivateTmp=true
ProtectKernelLogs=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
  cat >"$HELPER_PATH" <<EOF
[Unit]
Description=Watch the AirNode helper desired state and upgrade requests

[Path]
PathChanged=$STATE_DIR/helper/desired.json
PathChanged=$STATE_DIR/helper/upgrade.json
Unit=airnode-helper.service

[Install]
WantedBy=multi-user.target
EOF
  # 定期重新执行（各项动作都是幂等的）：管理员重新加载防火墙规则后，AirNode 的规则与端口跳跃转发会被清空
  cat >"$HELPER_TIMER" <<EOF
[Unit]
Description=Periodically re-apply the AirNode helper

[Timer]
OnBootSec=5min
OnUnitActiveSec=15min
Unit=airnode-helper.service

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable airnode-helper.service >/dev/null 2>&1
  systemctl enable --now airnode-helper.path airnode-helper.timer >/dev/null 2>&1
}

install_unit() {
  log "Installing systemd unit"
  cat >"$UNIT" <<EOF
[Unit]
Description=AirNode Agent
Documentation=$PROJECT_URL
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$AIRNODE_USER
Group=$AIRNODE_USER
ExecStart=$BIN agent --state-dir $STATE_DIR
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
SystemCallArchitectures=native
ReadWritePaths=$STATE_DIR
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable airnode-agent.service >/dev/null 2>&1
  systemctl restart airnode-agent.service
}

if [ "$ACTION" = "uninstall" ]; then
  uninstall
  exit 0
fi

detect_os
detect_arch
ensure_deps
ensure_user
install_binary
enroll
install_helper_units
install_unit
log "Done. Check the node in the AirNode admin UI; logs: journalctl -u airnode-agent -f"
