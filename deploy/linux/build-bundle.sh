#!/usr/bin/env bash
set -euo pipefail

# Build a portable Linux deployment bundle in dist/whatsupai-linux-bundle/
# and dist/whatsupai-linux-bundle.tar.gz.
# Contains read-only shared code (web standalone + backend/whatsapp + systemd +
# caddy + scripts) with ZERO .env files, ZERO auth/, and ZERO SQLite DBs.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WEB_DIR="$ROOT_DIR/web"
DAEMON_DIR="$ROOT_DIR/backend/whatsapp"
LINUX_DIR="$ROOT_DIR/deploy/linux"
DIST_DIR="$ROOT_DIR/dist"
BUNDLE_DIR="$DIST_DIR/whatsupai-linux-bundle"
TARBALL="$DIST_DIR/whatsupai-linux-bundle.tar.gz"

echo "==> 1/4 Building Next.js standalone output..."
(cd "$WEB_DIR" && npm run build)

STANDALONE_DIR="$WEB_DIR/.next/standalone"
if [[ ! -f "$STANDALONE_DIR/server.js" ]]; then
  echo "ERROR: Expected $STANDALONE_DIR/server.js (check output: 'standalone' in web/next.config.ts)" >&2
  exit 1
fi

echo "==> 2/4 Staging portable Linux bundle..."
rm -rf "$BUNDLE_DIR"
mkdir -p "$BUNDLE_DIR/web/.next" "$BUNDLE_DIR/backend/whatsapp" "$BUNDLE_DIR/systemd" "$BUNDLE_DIR/caddy" "$BUNDLE_DIR/scripts"

# Web standalone + static assets (never copy .env* or .data/)
rsync -a --delete \
  --exclude='.env*' \
  --exclude='.data' \
  "$STANDALONE_DIR/" "$BUNDLE_DIR/web/"
mkdir -p "$BUNDLE_DIR/web/.next/static"
rsync -a --delete "$WEB_DIR/.next/static/" "$BUNDLE_DIR/web/.next/static/"
if [[ -d "$WEB_DIR/public" ]]; then
  rsync -a --delete "$WEB_DIR/public/" "$BUNDLE_DIR/web/public/"
fi

# WhatsApp daemon (never copy auth/, media/, *.db*, .env*)
rsync -a --delete \
  --exclude='auth' \
  --exclude='media' \
  --exclude='*.db' \
  --exclude='*.db-*' \
  --exclude='.env*' \
  "$DAEMON_DIR/" "$BUNDLE_DIR/backend/whatsapp/"

cp "$LINUX_DIR/systemd/"* "$BUNDLE_DIR/systemd/"
cp "$LINUX_DIR/caddy/"* "$BUNDLE_DIR/caddy/"
cp "$LINUX_DIR/scripts/"* "$BUNDLE_DIR/scripts/"
chmod +x "$BUNDLE_DIR/scripts/"*.sh "$BUNDLE_DIR/caddy/render-caddyfile.mjs"
cp "$LINUX_DIR/shared.env.example" "$BUNDLE_DIR/shared.env.example"

echo "==> 3/4 Verifying Linux x64 native prebuilds and bundle hygiene..."
for prebuild in \
  "$BUNDLE_DIR/web/node_modules/better-sqlite3/prebuilds/linux-x64.node" \
  "$BUNDLE_DIR/backend/whatsapp/node_modules/better-sqlite3/prebuilds/linux-x64.node"; do
  if [[ ! -f "$prebuild" ]]; then
    echo "ERROR: Missing Linux x64 better-sqlite3 prebuild: $prebuild" >&2
    exit 1
  fi
done

if find "$BUNDLE_DIR" \( -name '.env' -o -name '.env.local' -o -name '*.db' -o -name '*.db-*' -o -name 'auth' \) | grep -q .; then
  echo "ERROR: Bundle contains forbidden secret or mutable state files!" >&2
  exit 1
fi

echo "==> 4/4 Packing $TARBALL..."
rm -f "$TARBALL"
tar -C "$DIST_DIR" -czf "$TARBALL" "whatsupai-linux-bundle"
echo "Built Linux bundle: $TARBALL ($(du -h "$TARBALL" | awk '{print $1}'))"
