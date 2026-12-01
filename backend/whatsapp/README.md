# whatsupai — WhatsApp backend (Baileys linked device)

Connects to WhatsApp as a **linked device** (same as WhatsApp Web) using
[Baileys](https://github.com/WhiskeySockets/Baileys). All messages are persisted
to a local SQLite store, and a small web UI reflects chats and new messages live.

Requires **Node >= 22** (see `package.json` `engines`).

## Setup

```bash
cd backend/whatsapp
npm install
```

## Link a device

**Option A — QR code (default):**

```bash
npm start
```

Scan the QR with your phone: WhatsApp → Settings → Linked devices → Link a device.

**Option B — Pairing code (no QR scanning):**

Set `WA_PHONE_NUMBER` in the repo-root `.env` (international format, digits only,
e.g. `6591234567`), then run `npm start`. Enter the printed 8-character code on your
phone via Linked devices → Link a device → **Link with phone number instead**.

## Configuration

All variables are read from the real environment first; `.env`-style files never
override an already-set value.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | UI + API port |
| `HOST` | `127.0.0.1` | Bind address. Loopback only by default — the daemon is never proxied through Caddy; link a device via pairing codes or an SSH tunnel. |
| `DATA_DIR` | `backend/whatsapp/` | Per-instance state root. `auth/` and `whatsapp.db` are created here. Set one absolute path per WhatsApp number (e.g. `/opt/whatsupai/instances/<slug>/`). |
| `INSTANCE_ENV` | — | Per-instance env file, loaded first (instance settings win). |
| `SHARED_ENV` | — | Shared env file (API keys, model defaults), loaded second. |
| `RAW_RETENTION_DAYS` | `7` | Days to keep Baileys protobuf JSON (see storage below). `0` / `off` / `manual` disables automatic pruning. |
| `WA_PHONE_NUMBER` | — | Optional pairing code instead of QR scan. |
| `LOG_LEVEL` | `silent` | Baileys/pino log level. |

Env-file precedence: real `process.env` (e.g. a `systemd` `EnvironmentFile`) >
`INSTANCE_ENV` > `SHARED_ENV` > repo-root `.env` (loaded only when neither
`INSTANCE_ENV` nor `SHARED_ENV` is set).

**Multi-instance:** run one daemon per WhatsApp number, each with its own
`DATA_DIR`, `PORT`, and (optionally) `INSTANCE_ENV`/`SHARED_ENV`. Instances share
the same read-only code copy and never share state files.

## How storage works

- On link (and periodically after), WhatsApp syncs recent history to the device —
  the `messaging-history.set` event — which is bulk-inserted into SQLite.
- Every incoming message (`messages.upsert`) and send-receipt status
  (`messages.update`, delivered/read) is upserted by message id (dedup built in).
- Outgoing messages sent via the UI are stored at send time.
- The web UI at `http://127.0.0.1:3001` loads chats/messages from the store and
  subscribes to Server-Sent Events (`/api/events`) so new messages appear live.
- Baileys's `getMessage` retry hook is backed by the store, so the phone can
  request resends of media/caption content reliably.

**Message text vs. raw protobuf:**

- `messages` keeps displayable text and metadata indefinitely.
- The Baileys protobuf JSON (including `jpegThumbnail` bytes) lives in a
  `message_raw` side table and is pruned automatically after
  `RAW_RETENTION_DAYS` (default **7 days**). Legacy DBs are migrated once on
  startup (`messages.raw` → `message_raw`).
- SQLite runs in WAL mode with `busy_timeout`, auto-checkpoint, and a WAL size
  cap; pruning ends with `wal_checkpoint(TRUNCATE)` + `optimize`.
- Pruning also runs every 6 hours (timer does not block process exit).

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/status` | Connection state, `dataDir`, `rawRetentionDays`, store counts |
| `GET /api/chats` | Chat list, most recent first |
| `GET /api/chats/:jid/messages?limit=50&after=<ts>` | Messages for a chat |
| `POST /api/chats/:jid/send` | Send `{ "text": "..." }` |
| `POST /api/maintenance/prune` | Prune protobuf raws: optional `{ "retentionDays": 7 }` (integer >= 0, or `"off"`); defaults to `RAW_RETENTION_DAYS`. Returns `{ ok, deleted, retentionDays }`. |
| `GET /api/events` | SSE stream: `connection`, `sync`, `chat.updated`, `message.new`, `message.status` |

## Notes

- `auth/` holds the linked-device session and `whatsapp.db` the message store —
  both live under `DATA_DIR`, are gitignored, and must never be committed.
  Delete `auth/` to link a new device; delete `whatsapp.db` to reset history.
- Disconnects auto-reconnect unless the device was logged out remotely.
- Baileys is an unofficial, reverse-engineered WhatsApp Web protocol — automating
  a personal account is against WhatsApp's ToS and carries a ban risk.
