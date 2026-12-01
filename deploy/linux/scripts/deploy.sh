#!/usr/bin/env bash
set -euo pipefail

# Build the portable Linux bundle locally and deploy it over SSH to an
# Ubuntu/Debian x64 host under /opt/whatsupai/.
#
# Usage:
#   SSH_TARGET=ubuntu@my-host ./deploy/linux/scripts/deploy.sh
# Optional env vars:
#   SSH_PORT=22
#   WHATSUPAI_BASE_DIR=/opt/whatsupai
#   CADDY_TLS=internal|tailscale|off
#   CADDY_HOST=whatsupai.tailnet.ts.net
#   CADDY_AUTH_USER=team
#   CADDY_AUTH_HASH='$2a$14$...'

SSH_TARGET="${SSH_TARGET:-${1:-}}"
if [[ -z "$SSH_TARGET" ]]; then
  echo "Usage: SSH_TARGET=user@host $0" >&2
  exit 1
fi

SSH_PORT="${SSH_PORT:-22}"
BASE_DIR="${WHATSUPAI_BASE_DIR:-/opt/whatsupai}"
CADDY_TLS="${CADDY_TLS:-internal}"
CADDY_HOST="${CADDY_HOST:-}"
CADDY_AUTH_USER="${CADDY_AUTH_USER:-}"
CADDY_AUTH_HASH="${CADDY_AUTH_HASH:-}"
ALLOW_NO_AUTH="${ALLOW_NO_AUTH:-0}"

if [[ "$CADDY_TLS" != "off" && ( -z "$CADDY_AUTH_USER" || -z "$CADDY_AUTH_HASH" ) && "$ALLOW_NO_AUTH" != "1" ]]; then
  echo "ERROR: CADDY_AUTH_USER and CADDY_AUTH_HASH are required when CADDY_TLS=$CADDY_TLS." >&2
  echo "Generate a hash with: caddy hash-password --plaintext 'your-team-password'" >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TARBALL="$ROOT_DIR/dist/whatsupai-linux-bundle.tar.gz"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

"$ROOT_DIR/deploy/linux/build-bundle.sh"

echo "==> Uploading bundle to $SSH_TARGET..."
scp -P "$SSH_PORT" "$TARBALL" "$SSH_TARGET:/tmp/whatsupai-linux-bundle-${STAMP}.tar.gz"

echo "==> Installing release $STAMP on $SSH_TARGET..."
ssh -p "$SSH_PORT" "$SSH_TARGET" bash -s -- "$STAMP" "$BASE_DIR" "$CADDY_TLS" "$CADDY_HOST" "$CADDY_AUTH_USER" "$CADDY_AUTH_HASH" "$ALLOW_NO_AUTH" <<'REMOTE'
set -euo pipefail
STAMP="$1"
BASE_DIR="$2"
CADDY_TLS="$3"
CADDY_HOST="$4"
CADDY_AUTH_USER="$5"
CADDY_AUTH_HASH="$6"
ALLOW_NO_AUTH="$7"

TAR="/tmp/whatsupai-linux-bundle-${STAMP}.tar.gz"
REL_DIR="$BASE_DIR/releases/$STAMP"
sudo mkdir -p "$REL_DIR"
sudo tar -xzf "$TAR" -C "$REL_DIR" --strip-components=1
rm -f "$TAR"

sudo bash "$REL_DIR/scripts/setup-host.sh" "$REL_DIR"

# Verify native better-sqlite3 loads on this Linux host before flipping symlink.
node -e "require('$REL_DIR/web/node_modules/better-sqlite3')"
node -e "require('$REL_DIR/backend/whatsapp/node_modules/better-sqlite3')"

# Render and validate Caddyfile BEFORE flipping current symlink or overwriting /etc/caddy/Caddyfile.
TMP_CADDYFILE=""
cleanup_tmp() {
  if [[ -n "$TMP_CADDYFILE" ]]; then
    rm -f "$TMP_CADDYFILE"
  fi
}
trap cleanup_tmp EXIT

if [[ -f "$BASE_DIR/instances.json" ]]; then
  TMP_CADDYFILE="$(mktemp /tmp/whatsupai-Caddyfile.XXXXXX)"
  sudo env \
    WHATSUPAI_BASE_DIR="$BASE_DIR" \
    CADDY_TLS="$CADDY_TLS" \
    CADDY_HOST="$CADDY_HOST" \
    CADDY_AUTH_USER="$CADDY_AUTH_USER" \
    CADDY_AUTH_HASH="$CADDY_AUTH_HASH" \
    ALLOW_NO_AUTH="$ALLOW_NO_AUTH" \
    node "$REL_DIR/caddy/render-caddyfile.mjs" \
      --instances "$BASE_DIR/instances.json" \
      --portal-dir "$REL_DIR/portal" \
      --portal-root "$BASE_DIR/current/portal" \
      --caddyfile "$TMP_CADDYFILE"
  sudo caddy validate --config "$TMP_CADDYFILE" --adapter caddyfile
fi

# Persist Caddy settings so subsequent add-instance.sh runs preserve TLS + auth.
if [[ -n "$CADDY_TLS" || -n "$CADDY_HOST" || -n "$CADDY_AUTH_USER" || -n "$CADDY_AUTH_HASH" ]]; then
  sudo tee "$BASE_DIR/caddy.env" >/dev/null <<CADDYENV
CADDY_TLS=$CADDY_TLS
CADDY_HOST=$CADDY_HOST
CADDY_AUTH_USER=$CADDY_AUTH_USER
CADDY_AUTH_HASH='$CADDY_AUTH_HASH'
CADDYENV
  sudo chmod 0600 "$BASE_DIR/caddy.env"
fi

sudo ln -sfn "$REL_DIR" "$BASE_DIR/current"

if [[ -n "$TMP_CADDYFILE" ]]; then
  sudo install -m 0644 "$TMP_CADDYFILE" /etc/caddy/Caddyfile.new
  sudo mv -f /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
  sudo systemctl reload caddy || sudo systemctl restart caddy
fi

# Restart all active instances and verify /api/health.
for inst in "$BASE_DIR/instances"/*; do
  [[ -d "$inst" ]] || continue
  slug="$(basename "$inst")"
  if sudo systemctl is-enabled "whatsupai@${slug}.target" >/dev/null 2>&1; then
    sudo systemctl restart "whatsupai-daemon@${slug}.service" "whatsupai-web@${slug}.service"
    WEB_PORT="$(grep -E '^WEB_PORT=' "$inst/instance.env" | cut -d= -f2)"
    for i in $(seq 1 30); do
      if curl -sf "http://127.0.0.1:${WEB_PORT}/api/health" >/dev/null 2>&1; then
        echo "Healthy: $slug (127.0.0.1:${WEB_PORT})"
        break
      fi
      sleep 0.5
    done
  fi
done

echo "Deploy $STAMP complete."
REMOTE
