#!/usr/bin/env bash
set -euo pipefail

# Idempotent Ubuntu/Debian x64 host bootstrap for WhatsUpAI multi-instance hosting.
# Run as root (or via sudo) on the target Linux host.

BASE_DIR="${WHATSUPAI_BASE_DIR:-/opt/whatsupai}"
BUNDLE_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: setup-host.sh must run as root (use sudo)." >&2
  exit 1
fi

echo "==> 1/5 Ensuring system user 'whatsupai' and directory layout under $BASE_DIR..."
if ! id -u whatsupai >/dev/null 2>&1; then
  useradd --system --home-dir "$BASE_DIR" --shell /usr/sbin/nologin whatsupai
fi
mkdir -p "$BASE_DIR/releases" "$BASE_DIR/instances" "$BASE_DIR/backups"
chown -R whatsupai:whatsupai "$BASE_DIR/instances" "$BASE_DIR/backups"

echo "==> 2/5 Checking Node.js >= 22..."
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
fi
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "Installing Node.js 22 LTS via NodeSource..."
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi
echo "Node version: $(node -v)"

echo "==> 3/5 Checking Caddy..."
if ! command -v caddy >/dev/null 2>&1; then
  echo "Installing Caddy..."
  apt-get update -qq
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -qq
  apt-get install -y -qq caddy
fi
echo "Caddy version: $(caddy version)"

echo "==> 4/5 Installing systemd unit templates..."
cp "$BUNDLE_DIR/systemd/whatsupai-daemon@.service" /etc/systemd/system/
cp "$BUNDLE_DIR/systemd/whatsupai-web@.service" /etc/systemd/system/
cp "$BUNDLE_DIR/systemd/whatsupai@.target" /etc/systemd/system/
systemctl daemon-reload

echo "==> 5/5 Initializing shared.env and instances.json if absent..."
if [[ ! -f "$BASE_DIR/shared.env" ]]; then
  cp "$BUNDLE_DIR/shared.env.example" "$BASE_DIR/shared.env"
  chown root:whatsupai "$BASE_DIR/shared.env"
  chmod 0640 "$BASE_DIR/shared.env"
  echo "Created $BASE_DIR/shared.env — populate your LLM API keys there."
fi
if grep -Eq '^[[:space:]]*(DATA_DIR|INSTANCE_ENV|SHARED_ENV|HOST|PORT)=' "$BASE_DIR/shared.env"; then
  echo "ERROR: $BASE_DIR/shared.env must NOT define DATA_DIR, INSTANCE_ENV, SHARED_ENV, HOST, or PORT (those are per-instance)." >&2
  exit 1
fi
if [[ ! -f "$BASE_DIR/instances.json" ]]; then
  echo '{"instances":[]}' > "$BASE_DIR/instances.json"
  chown root:whatsupai "$BASE_DIR/instances.json"
  chmod 0644 "$BASE_DIR/instances.json"
fi

echo "Host setup complete."
