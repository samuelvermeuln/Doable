# Doable Cloudflare Tunnel status agent

Read-only helper for the layout **Doable in Docker/Dokploy + `cloudflared` installed on the host**.
The API container cannot see the host's binary, `config.yml` or systemd; this agent
answers `GET /v1/status` so the setup wizard can show the real state.

Full guide: [`docs/CLOUDFLARE_TUNNEL.md`](../../docs/CLOUDFLARE_TUNNEL.md) (§4).

**Run it on the VPS itself (SSH into the server) — not inside a container, and no clone is needed:**

```bash
curl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh | sudo bash
# pin a version:  ... | sudo DOABLE_AGENT_REF=<tag-or-commit> bash
# lost the token:  sudo cat /etc/doable-tunnel-agent/token
```

From a checkout instead:

```bash
sudo ./install.sh                       # idempotent; prints the token ONCE
sudo ./install.sh --listen 172.17.0.1:9477
sudo ufw allow from 172.16.0.0/12 to any port 9477 proto tcp
systemctl status doable-tunnel-agent
```

Set in Doable's environment:

```env
CLOUDFLARE_TUNNEL_MODE=external-host
CLOUDFLARE_TUNNEL_AGENT_URL=http://host.docker.internal:9477
CLOUDFLARE_TUNNEL_AGENT_TOKEN=<token>
```

Manual check from the host:

```bash
curl -s -H "Authorization: Bearer $(sudo cat /etc/doable-tunnel-agent/token)" http://172.17.0.1:9477/v1/status
```

## What it does — and does not

* One endpoint (`GET /v1/status`), bearer token, constant-time compare; everything else 404/405.
* Runs only `systemctl is-active|is-enabled <unit>` and `cloudflared --version` (fixed argv, no shell).
* Reads `config.yml` (default `/etc/cloudflared/config.yml`); only `stat()`s the credentials file —
  it never opens it, and never touches `cert.pem`.
* Binds one interface (default: docker bridge gateway). Refuses `0.0.0.0` without `--allow-any-interface`.
* Systemd sandbox: `DynamicUser`, no capabilities, read-only filesystem, `/root` and `/home` hidden.

If `config.yml` is not world-readable the agent reports *"config.yml exists but is not readable by the
agent user"* rather than guessing — `chmod 644 /etc/cloudflared/config.yml` (it holds no secrets; the
credentials JSON stays `0600`).

## Response (v1)

```json
{
  "version": 1,
  "binary":     { "installed": true, "path": "/usr/local/bin/cloudflared", "version": "2026.12.0" },
  "config":     { "exists": true, "valid": true, "errors": [], "tunnelId": "…", "hostnames": ["doable.example.com"], "credentialsFilePresent": true },
  "service":    { "name": "cloudflared", "active": true, "enabled": true },
  "connection": { "checked": true, "readyConnections": 4 }
}
```

Tests: `python3 test_agent.py`.
