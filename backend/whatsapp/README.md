# whatsupai — WhatsApp backend (Baileys linked device)

Connects to WhatsApp as a **linked device** (same as WhatsApp Web) using
[Baileys](https://github.com/WhiskeySockets/Baileys). All messages are persisted
to a local SQLite store, and a small web UI reflects chats and new messages live.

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

## How storage works

- On link (and periodically after), WhatsApp syncs recent history to the device —
  the `messaging-history.set` event — which is bulk-inserted into SQLite.
- Every incoming message (`messages.upsert`) and send-receipt status
  (`messages.update`, delivered/read) is upserted by message id (dedup built in).
- Outgoing messages sent via the UI are stored at send time.
- The web UI at `http://localhost:3001` loads chats/messages from the store and
  subscribes to Server-Sent Events (`/api/events`) so new messages appear live.
- Baileys's `getMessage` retry hook is backed by the store, so the phone can
  request resends of media/caption content reliably.

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/status` | Connection state + store counts |
| `GET /api/chats` | Chat list, most recent first |
| `GET /api/chats/:jid/messages?limit=50&after=<ts>` | Messages for a chat |
| `POST /api/chats/:jid/send` | Send `{ "text": "..." }` |
| `GET /api/events` | SSE stream: `connection`, `sync`, `chat.updated`, `message.new`, `message.status` |

## Notes

- `auth/` holds the linked-device session and `whatsapp.db` the message store —
  both are gitignored and must never be committed. Delete `auth/` to link a new
  device; delete `whatsapp.db` to reset history.
- Disconnects auto-reconnect unless the device was logged out remotely.
- Baileys is an unofficial, reverse-engineered WhatsApp Web protocol — automating
  a personal account is against WhatsApp's ToS and carries a ban risk.

