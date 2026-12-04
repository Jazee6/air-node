#!/usr/bin/env bash
# AirNode 节点安装脚本，由控制面渲染下发：
#   curl -fsSL <控制面>/install.sh | sudo bash -s -- --token <接入令牌>
# 卸载：
#   curl -fsSL <控制面>/install.sh | sudo bash -s -- --uninstall
set -euo pipefail

SERVER="__AIRNODE_SERVER__"
RELEASE_BASE="__AIRNODE_RELEASE_BASE__"

AIRNODE_USER="airnode"
STATE_DIR="/var/lib/airnode"
BIN="/usr/local/bin/airnode-agent"
UNIT="/etc/systemd/system/airnode-agent.service"

TOKEN=""
BINARY_URL=""
ACTION="install"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: install.sh [--token TOKEN] [--binary-url URL] [--uninstall]

  --token TOKEN       enrollment token shown in the AirNode admin UI
  --binary-url URL    download airnode-agent from URL instead of GitHub Releases
  --no-tune           reserved: skip node tuning
  --uninstall         stop the agent and remove all AirNode files from this node
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --binary-url) BINARY_URL="${2:-}"; shift 2 ;;
    --no-tune) shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "please run as root (use sudo)"
command -v systemctl >/dev/null 2>&1 || die "systemd is required"

uninstall() {
  log "Stopping airnode-agent"
  systemctl disable --now airnode-agent.service >/dev/null 2>&1 || true
  rm -f "$UNIT"
  systemctl daemon-reload
  rm -f "$BIN"
  rm -rf "$STATE_DIR"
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

ensure_deps() {
  if command -v curl >/dev/null 2>&1 && [ -d /etc/ssl/certs ]; then return; fi
  log "Installing curl and CA certificates"
  if [ "$PKG" = "apt" ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null
  else
    if command -v dnf >/dev/null 2>&1; then dnf install -y -q curl ca-certificates; else yum install -y -q curl ca-certificates; fi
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
}

install_binary() {
  local url="${BINARY_URL:-$RELEASE_BASE/airnode-agent-linux-$ARCH}"
  local tmp
  tmp="$(mktemp)"
  log "Downloading airnode-agent from $url"
  curl -fsSL --retry 3 -o "$tmp" "$url" || { rm -f "$tmp"; die "download failed: $url"; }
  # 二进制归 root 所有，airnode 用户不可写（ADR-0006）
  install -o root -g root -m 0755 "$tmp" "$BIN"
  rm -f "$tmp"
  "$BIN" version
}

enroll() {
  if [ -z "$TOKEN" ]; then
    [ -f "$STATE_DIR/identity.json" ] || die "--token is required for the first installation"
    log "Already enrolled, keeping the existing identity"
    return
  fi
  log "Enrolling this node"
  # 以 airnode 身份运行，私钥文件归 airnode 所有且权限为 0600
  runuser -u "$AIRNODE_USER" -- "$BIN" enroll --server "$SERVER" --token "$TOKEN" --state-dir "$STATE_DIR" --os "$OS_NAME"
}

install_unit() {
  log "Installing systemd unit"
  cat >"$UNIT" <<EOF
[Unit]
Description=AirNode Agent
Documentation=$SERVER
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
install_unit
log "Done. Check the node in the AirNode admin UI; logs: journalctl -u airnode-agent -f"
