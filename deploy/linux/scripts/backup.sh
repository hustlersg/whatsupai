#!/usr/bin/env bash
set -euo pipefail
umask 077

# Safe live backup of all WhatsUpAI instances (whatsapp.db + crm.db via SQLite
# online backup API + auth/ + shared.env + instances.json) without stopping
# running services.

BASE_DIR="${WHATSUPAI_BASE_DIR:-/opt/whatsupai}"
CURRENT_DIR="$BASE_DIR/current"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST_DIR="${1:-$BASE_DIR/backups/$STAMP}"

mkdir -m 0700 -p "$DEST_DIR"
if [[ -f "$BASE_DIR/shared.env" ]]; then
  cp "$BASE_DIR/shared.env" "$DEST_DIR/shared.env"
  chmod 0600 "$DEST_DIR/shared.env"
fi
if [[ -f "$BASE_DIR/instances.json" ]]; then
  cp "$BASE_DIR/instances.json" "$DEST_DIR/instances.json"
  chmod 0600 "$DEST_DIR/instances.json"
fi

NODE_MODULES_PATH="$CURRENT_DIR/web/node_modules"
if [[ ! -d "$NODE_MODULES_PATH/better-sqlite3" ]]; then
  NODE_MODULES_PATH="$CURRENT_DIR/backend/whatsapp/node_modules"
fi

for inst in "$BASE_DIR/instances"/*; do
  [[ -d "$inst" ]] || continue
  slug="$(basename "$inst")"
  out="$DEST_DIR/instances/$slug"
  mkdir -m 0700 -p "$out"
  if [[ -f "$inst/instance.env" ]]; then
    cp "$inst/instance.env" "$out/instance.env"
    chmod 0600 "$out/instance.env"
  fi
  if [[ -d "$inst/auth" ]]; then
    rsync -a "$inst/auth/" "$out/auth/"
    chmod -R go-rwx "$out/auth"
  fi

  for dbName in whatsapp.db crm.db; do
    srcDb="$inst/$dbName"
    if [[ -f "$srcDb" ]]; then
      NODE_PATH="$NODE_MODULES_PATH" node -e '
        const Database = require("better-sqlite3");
        const [src, dst] = process.argv.slice(1);
        const db = new Database(src, { readonly: true });
        db.backup(dst).then(() => { db.close(); }).catch((e) => { console.error(e); process.exit(1); });
      ' "$srcDb" "$out/$dbName"
      chmod 0600 "$out/$dbName"
    fi
  done
  echo "Backed up instance '$slug' -> $out"
done

echo "Backup complete: $DEST_DIR"
