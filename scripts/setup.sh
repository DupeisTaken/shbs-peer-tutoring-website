#!/usr/bin/env bash
# One-time host setup for a fresh Ubuntu server (run as root or with sudo).
# Installs Docker + Compose from Docker's official signed APT repository and
# configures the host INPUT policy for 22/80/443.
# Docker-published ports and SSH source/auth policy require the deployment review.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (sudo)." >&2
  exit 1
fi

echo "[setup] Installing Docker Engine + Compose plugin from Docker's signed Ubuntu APT repository…"
if ! command -v docker >/dev/null 2>&1; then
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  EXPECTED_DOCKER_GPG_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
  ACTUAL_DOCKER_GPG_FPR="$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | awk -F: '$1 == "fpr" { print $10; exit }')"
  if [ "$ACTUAL_DOCKER_GPG_FPR" != "$EXPECTED_DOCKER_GPG_FPR" ]; then
    rm -f /etc/apt/keyrings/docker.asc
    echo "[setup] Refusing Docker APT key with unexpected fingerprint: ${ACTUAL_DOCKER_GPG_FPR:-<empty>} (expected ${EXPECTED_DOCKER_GPG_FPR})." >&2
    exit 1
  fi
  # shellcheck source=/dev/null
  UBUNTU_CODENAME="$(. /etc/os-release && printf '%s' "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")"
  if [ -z "$UBUNTU_CODENAME" ]; then
    echo "[setup] Could not determine Ubuntu codename from /etc/os-release." >&2
    exit 1
  fi
  ARCH="$(dpkg --print-architecture)"
  cat >/etc/apt/sources.list.d/docker.list <<EOF
deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME} stable
EOF
  apt-get update
  apt-get install -y \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin
fi
docker --version
docker compose version

# Optional: let a non-root deploy user run docker without sudo.
if [ -n "${DEPLOY_USER:-}" ]; then
  echo "[setup] Warning: membership in the 'docker' group grants root-equivalent host privileges. Restrict SSH access and sudo policy for $DEPLOY_USER accordingly." >&2
  usermod -aG docker "$DEPLOY_USER"
  echo "[setup] Added $DEPLOY_USER to the docker group (re-login required)."
fi

echo "[setup] Configuring UFW host policy (22/80/443; review Docker forwarding separately)…"
if ! command -v ufw >/dev/null 2>&1; then
  apt-get update && apt-get install -y ufw
fi
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable
ufw status verbose

sysctl_key_configured() {
  local key="$1" f
  for f in /etc/sysctl.conf /etc/sysctl.d/*.conf; do
    [ -f "$f" ] || continue
    if grep -Eq "^[[:space:]]*${key//./\\.}[[:space:]]*=" "$f"; then
      return 0
    fi
  done
  return 1
}

# Optional bounded swapfile for <= 4 GiB hosts with zero existing swap so short
# blue/green overlap windows page cleanly instead of OOM-killing Postgres/Caddy.
if [ "${SETUP_SKIP_SWAP:-0}" != "1" ] && [ -r /proc/meminfo ]; then
  if [ -z "$(swapon --show --noheadings 2>/dev/null || true)" ] && [ ! -e /swapfile ] && [ ! -L /swapfile ]; then
    mem_total_kib="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
    root_fstype="$(df -PT / | awk 'NR==2 { print $2 }')"
    root_avail_kib="$(df -Pk / | awk 'NR==2 { print $4 }')"
    swap_mib="${SETUP_SWAP_MIB:-2048}"
    if [[ ! "$swap_mib" =~ ^[0-9]+$ ]] || (( 10#$swap_mib < 256 || 10#$swap_mib > 4096 )); then
      echo "[setup] SETUP_SWAP_MIB must be an integer between 256 and 4096 (got '${swap_mib}')." >&2
      exit 1
    fi
    swap_mib=$(( 10#$swap_mib ))
    swap_kib=$(( swap_mib * 1024 ))
    if [[ "$mem_total_kib" =~ ^[0-9]+$ && "$root_avail_kib" =~ ^[0-9]+$ ]] && \
       (( 10#$mem_total_kib <= 4194304 && 10#$root_avail_kib >= swap_kib + 8388608 )) && \
       [ "$root_fstype" != "btrfs" ]; then
      echo "[setup] Creating ${swap_mib} MiB /swapfile for 2-4 GiB host blue/green overlap headroom…"
      swapfile_created_by_setup=1
      cleanup_incomplete_swapfile() {
        if [ "${swapfile_created_by_setup:-0}" = "1" ]; then
          swapoff /swapfile >/dev/null 2>&1 || true
          rm -f -- /swapfile
        fi
      }
      trap cleanup_incomplete_swapfile EXIT
      (umask 077 && dd if=/dev/zero of=/swapfile bs=1M count="$swap_mib" status=none)
      chmod 600 /swapfile
      mkswap /swapfile >/dev/null
      swapon /swapfile
      swapfile_created_by_setup=0
      trap - EXIT
      if ! grep -Eq '^[[:space:]]*/swapfile[[:space:]]' /etc/fstab; then
        printf '/swapfile none swap sw 0 0\n' >> /etc/fstab
      fi
      if [ ! -f /etc/sysctl.d/99-shbs-swap.conf ]; then
        swap_sysctl_conf=""
        if ! sysctl_key_configured "vm.swappiness"; then
          swap_sysctl_conf="${swap_sysctl_conf}vm.swappiness = 10\n"
        fi
        if ! sysctl_key_configured "vm.vfs_cache_pressure"; then
          swap_sysctl_conf="${swap_sysctl_conf}vm.vfs_cache_pressure = 50\n"
        fi
        if [ -n "$swap_sysctl_conf" ]; then
          printf '%b' "$swap_sysctl_conf" >/etc/sysctl.d/99-shbs-swap.conf
          sysctl -p /etc/sysctl.d/99-shbs-swap.conf >/dev/null 2>&1 || true
        fi
      fi
    fi
  fi
fi

# Conditionally raise UDP socket buffers for Caddy HTTP/3 (QUIC) without lowering
# any higher host-tuned kernel limits.
if command -v sysctl >/dev/null 2>&1; then
  cur_rmem="$(sysctl -n net.core.rmem_max 2>/dev/null || printf '0')"
  cur_wmem="$(sysctl -n net.core.wmem_max 2>/dev/null || printf '0')"
  quic_conf=""
  if [[ "$cur_rmem" =~ ^[0-9]+$ ]] && (( 10#$cur_rmem < 7500000 )) && ! sysctl_key_configured "net.core.rmem_max"; then
    quic_conf="${quic_conf}net.core.rmem_max = 7500000\n"
  fi
  if [[ "$cur_wmem" =~ ^[0-9]+$ ]] && (( 10#$cur_wmem < 7500000 )) && ! sysctl_key_configured "net.core.wmem_max"; then
    quic_conf="${quic_conf}net.core.wmem_max = 7500000\n"
  fi
  if [ -n "$quic_conf" ] && [ ! -f /etc/sysctl.d/99-shbs-quic.conf ]; then
    printf '%b' "$quic_conf" >/etc/sysctl.d/99-shbs-quic.conf
    sysctl -p /etc/sysctl.d/99-shbs-quic.conf >/dev/null 2>&1 || true
  fi
fi

echo "[setup] Done."
