#!/usr/bin/env bash
set -euo pipefail

# Provision or update one isolated WhatsApp instance on the Linux host,
# re-render Caddyfile + :8000 portal, reload Caddy, and enable systemd target.
#
# Usage:
#   sudo ./add-instance.sh <slug> "<Label>" <waPort> <webPort> <caddyPort> [phoneNumber]
# Example:
#   sudo ./add-instance.sh line1 "Sales Line 1" 3101 3001 8001 6591234567

if [[ $# -lt 5 ]]; then
  echo "Usage: $0 <slug> <label> <waPort> <webPort> <caddyPort> [phoneNumber]" >&2
  exit 1
fi

SLUG="$1"
LABEL="$2"
WA_PORT="$3"
WEB_PORT="$4"
CADDY_PORT="$5"
PHONE="${6:-}"

if [[ ! "$SLUG" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]]; then
  echo "ERROR: slug must match ^[a-z0-9][a-z0-9_-]{0,31}$" >&2
  exit 1
fi
if [[ ! "$LABEL" =~ ^[A-Za-z0-9\ ._-]{1,64}$ ]]; then
  echo "ERROR: label must be 1-64 safe characters ([A-Za-z0-9 ._-])" >&2
  exit 1
fi
for p in "$WA_PORT" "$WEB_PORT" "$CADDY_PORT"; do
  if [[ ! "$p" =~ ^[0-9]{2,5}$ ]] || (( p < 1024 || p > 65535 )); then
    echo "ERROR: port '$p' must be an integer in 1024..65535" >&2
    exit 1
  fi
done
if [[ "$WA_PORT" == "$WEB_PORT" || "$WA_PORT" == "$CADDY_PORT" || "$WEB_PORT" == "$CADDY_PORT" ]]; then
  echo "ERROR: waPort, webPort, and caddyPort must be distinct" >&2
  exit 1
fi
if [[ -n "$PHONE" && ! "$PHONE" =~ ^[0-9]{6,20}$ ]]; then
  echo "ERROR: phoneNumber must be 6-20 digits only" >&2
  exit 1
fi

BASE_DIR="${WHATSUPAI_BASE_DIR:-/opt/whatsupai}"
CURRENT_DIR="$BASE_DIR/current"
INST_DIR="$BASE_DIR/instances/$SLUG"
INST_ENV="$INST_DIR/instance.env"
INSTANCES_JSON="$BASE_DIR/instances.json"

if [[ -f "$INSTANCES_JSON" ]]; then
  node -e '
    const fs = require("node:fs");
    const [file, slug, waPort, webPort, caddyPort] = process.argv.slice(1);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const wanted = new Set([Number(waPort), Number(webPort), Number(caddyPort)]);
    for (const inst of data.instances || []) {
      if (inst.slug === slug) continue;
      for (const [k, v] of [["waPort", inst.waPort], ["webPort", inst.webPort], ["caddyPort", inst.caddyPort]]) {
        if (wanted.has(Number(v))) {
          console.error(`ERROR: port ${v} is already used by instance "${inst.slug}" (${k})`);
          process.exit(1);
        }
      }
    }
  ' "$INSTANCES_JSON" "$SLUG" "$WA_PORT" "$WEB_PORT" "$CADDY_PORT"
fi

mkdir -p "$INST_DIR/auth" "$INST_DIR/media"
chown -R whatsupai:whatsupai "$INST_DIR"

cat > "$INST_ENV" <<ENV
# Per-instance configuration for $SLUG ($LABEL)
INSTANCE_SLUG=$SLUG
INSTANCE_NAME=$LABEL
DATA_DIR=$INST_DIR
HOST=127.0.0.1
WA_PORT=$WA_PORT
WEB_PORT=$WEB_PORT
WA_BACKEND_URL=http://127.0.0.1:$WA_PORT
ENV
if [[ -n "$PHONE" ]]; then
  echo "WA_PHONE_NUMBER=$PHONE" >> "$INST_ENV"
fi
chown root:whatsupai "$INST_ENV"
chmod 0640 "$INST_ENV"

node -e '
const fs = require("node:fs");
const file = process.argv[1];
const entry = {
  slug: process.argv[2],
  label: process.argv[3],
  waPort: Number(process.argv[4]),
  webPort: Number(process.argv[5]),
  caddyPort: Number(process.argv[6]),
};
const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { instances: [] };
const list = Array.isArray(data.instances) ? data.instances.filter((x) => x.slug !== entry.slug) : [];
list.push(entry);
list.sort((a, b) => a.caddyPort - b.caddyPort);
fs.writeFileSync(file, JSON.stringify({ instances: list }, null, 2) + "\n");
' "$INSTANCES_JSON" "$SLUG" "$LABEL" "$WA_PORT" "$WEB_PORT" "$CADDY_PORT"

if [[ -d "$CURRENT_DIR/caddy" ]]; then
  WHATSUPAI_BASE_DIR="$BASE_DIR" node "$CURRENT_DIR/caddy/render-caddyfile.mjs" \
    --instances "$INSTANCES_JSON" \
    --portal-dir "$CURRENT_DIR/portal" \
    --caddyfile /etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile
  systemctl reload caddy || systemctl restart caddy
fi

systemctl enable --now "whatsupai@${SLUG}.target"
systemctl restart "whatsupai-daemon@${SLUG}.service" "whatsupai-web@${SLUG}.service"
echo "Instance '$SLUG' active (daemon 127.0.0.1:$WA_PORT, web 127.0.0.1:$WEB_PORT, caddy :$CADDY_PORT)."
