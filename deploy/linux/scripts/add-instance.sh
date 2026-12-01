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
CADDY_ENV="$BASE_DIR/caddy.env"

node -e '
  const fs = require("node:fs");
  const [instancesFile, caddyEnvFile, slug, waPort, webPort, caddyPort] = process.argv.slice(1);
  let portalPort = Number(process.env.CADDY_PORTAL_PORT || 0);
  if (!portalPort && fs.existsSync(caddyEnvFile)) {
    for (const raw of fs.readFileSync(caddyEnvFile, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      if (line.slice(0, eq).trim() !== "CADDY_PORTAL_PORT") continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith("\x27") && v.endsWith("\x27")) || (v.startsWith("\"") && v.endsWith("\""))) {
        v = v.slice(1, -1);
      } else {
        const c = v.indexOf(" #");
        if (c >= 0) v = v.slice(0, c).trim();
      }
      portalPort = Number(v);
    }
  }
  if (!Number.isFinite(portalPort) || portalPort <= 0) portalPort = 8000;

  const wanted = new Set([Number(waPort), Number(webPort), Number(caddyPort)]);
  if (wanted.has(portalPort)) {
    console.error(`ERROR: port ${portalPort} is reserved for the Caddy portal`);
    process.exit(1);
  }
  if (fs.existsSync(instancesFile)) {
    const data = JSON.parse(fs.readFileSync(instancesFile, "utf8"));
    for (const inst of data.instances || []) {
      if (inst.slug === slug) continue;
      for (const [k, v] of [["waPort", inst.waPort], ["webPort", inst.webPort], ["caddyPort", inst.caddyPort]]) {
        if (wanted.has(Number(v))) {
          console.error(`ERROR: port ${v} is already used by instance "${inst.slug}" (${k})`);
          process.exit(1);
        }
      }
    }
  }
' "$INSTANCES_JSON" "$CADDY_ENV" "$SLUG" "$WA_PORT" "$WEB_PORT" "$CADDY_PORT"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/whatsupai-add-instance.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
TMP_INSTANCES="$TMP_DIR/instances.json"

node -e '
const fs = require("node:fs");
const [srcFile, dstFile, slug, label, waPort, webPort, caddyPort] = process.argv.slice(1);
const entry = {
  slug,
  label,
  waPort: Number(waPort),
  webPort: Number(webPort),
  caddyPort: Number(caddyPort),
};
const data = fs.existsSync(srcFile) ? JSON.parse(fs.readFileSync(srcFile, "utf8")) : { instances: [] };
const list = Array.isArray(data.instances) ? data.instances.filter((x) => x.slug !== entry.slug) : [];
list.push(entry);
list.sort((a, b) => a.caddyPort - b.caddyPort);
fs.writeFileSync(dstFile, JSON.stringify({ instances: list }, null, 2) + "\n");
' "$INSTANCES_JSON" "$TMP_INSTANCES" "$SLUG" "$LABEL" "$WA_PORT" "$WEB_PORT" "$CADDY_PORT"

if [[ -d "$CURRENT_DIR/caddy" ]]; then
  TMP_PORTAL_DIR="$TMP_DIR/portal"
  TMP_CADDYFILE="$TMP_DIR/Caddyfile"
  WHATSUPAI_BASE_DIR="$BASE_DIR" node "$CURRENT_DIR/caddy/render-caddyfile.mjs" \
    --instances "$TMP_INSTANCES" \
    --portal-dir "$TMP_PORTAL_DIR" \
    --portal-root "$CURRENT_DIR/portal" \
    --caddyfile "$TMP_CADDYFILE"
  caddy validate --config "$TMP_CADDYFILE" --adapter caddyfile
  mkdir -p "$CURRENT_DIR/portal"
  install -m 0644 "$TMP_PORTAL_DIR/index.html" "$CURRENT_DIR/portal/index.html"
  install -m 0644 "$TMP_INSTANCES" "$INSTANCES_JSON"
  if id -u whatsupai >/dev/null 2>&1; then
    chown root:whatsupai "$INSTANCES_JSON"
  fi
  install -m 0644 "$TMP_CADDYFILE" /etc/caddy/Caddyfile
  systemctl reload caddy || systemctl restart caddy
else
  mkdir -p "$(dirname "$INSTANCES_JSON")"
  install -m 0644 "$TMP_INSTANCES" "$INSTANCES_JSON"
  if id -u whatsupai >/dev/null 2>&1; then
    chown root:whatsupai "$INSTANCES_JSON"
  fi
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

systemctl enable --now "whatsupai@${SLUG}.target"
systemctl restart "whatsupai-daemon@${SLUG}.service" "whatsupai-web@${SLUG}.service"
echo "Instance '$SLUG' active (daemon 127.0.0.1:$WA_PORT, web 127.0.0.1:$WEB_PORT, caddy :$CADDY_PORT)."
