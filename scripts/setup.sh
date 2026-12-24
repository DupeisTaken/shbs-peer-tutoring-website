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

echo "[setup] Done."
