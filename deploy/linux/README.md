# WhatsUpAI Linux Multi-Instance Deployment

Shared read-only code under `/opt/whatsupai/current/` serving 2–5 isolated WhatsApp numbers under `/opt/whatsupai/instances/<slug>/`, fronted by Caddy (`:8000` portal + `:8001+` per-line dashboards with shared team login).

## 1. Build & Deploy over SSH

```bash
# Generate a bcrypt password hash for Caddy basic_auth (run on Linux host or local caddy):
caddy hash-password --plaintext 'your-team-password'

# Deploy bundle to Ubuntu/Debian x64 host:
SSH_TARGET=ubuntu@your-host \
CADDY_TLS=internal \
CADDY_AUTH_USER=team \
CADDY_AUTH_HASH='$2a$14$...' \
  ./deploy/linux/scripts/deploy.sh
```

## 2. Configure Shared Secrets & Add WhatsApp Lines

On the Linux host:

```bash
sudo nano /opt/whatsupai/shared.env   # add ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / etc.

sudo /opt/whatsupai/current/scripts/add-instance.sh line1 "Sales Line 1" 3101 3001 8001 6591234567
sudo /opt/whatsupai/current/scripts/add-instance.sh line2 "Sales Line 2" 3102 3002 8002 6598765432
```

- Daemon ports (`127.0.0.1:3101`, `3102`) bind loopback only and are **never** exposed through Caddy.
- Initial QR linking (if not using `WA_PHONE_NUMBER` pairing code): `ssh -L 3101:127.0.0.1:3101 ubuntu@your-host` and open `http://127.0.0.1:3101/`.
- Live backups without stopping services: `sudo /opt/whatsupai/current/scripts/backup.sh`.
