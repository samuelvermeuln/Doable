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

## One command: agent + cloudflared + login + tunnel + pairing

From the Doable setup wizard (**Generate command**) you get:

```bash
curl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh   | sudo bash -s -- --pair <code> --api https://doable.example.com --hostname doable.example.com
```

* Installs cloudflared if missing, prints the **`cloudflared tunnel login` URL** (open it in any browser and authorise; the
  script continues by itself), creates the tunnel, writes `config.yml`, routes DNS and enables the service.
* Does only what is missing. **Never** deletes or recreates a tunnel, **never** overwrites DNS, **never** edits an existing
  `config.yml`. `--skip-tunnel` keeps your own cloudflared setup untouched.
* `--pair` hands the agent token to Doable (encrypted in its database): no environment variables, no redeploy.
* Tests: `bash test_setup_tunnel.sh` (stubbed cloudflared/systemctl; no network or root needed).

## Zero configuration, automatic diagnosis

* **No unit name needed.** The agent discovers cloudflared on its own: default `cloudflared` unit → any unit whose
  `ExecStart` runs cloudflared → a `cloudflared tunnel` process outside systemd → the daemon's `/ready` metrics port.
* **`install.sh` finishes with a self-check** ("What Doable will see") listing binary / config / tunnel / running / connections,
  so you do not need to copy logs anywhere. Re-running it is always safe: it keeps the token, **restarts** the agent
  (a running agent keeps its old code until restarted) and makes `config.yml` readable for the agent (adds `o+r`/`o+x`
  only; never touches the credentials JSON; `DOABLE_AGENT_NO_CHMOD=1` disables).
* `--service <unit>` exists only to pin a unit manually. **Never pass `doable-tunnel-agent`** (that is this agent's own unit;
  it is ignored).

| Panel says | Meaning / fix |
|---|---|
| config "not readable by the agent user" | re-run `install.sh` (fixes it) |
| service "stopped … Looked at systemd units: …" | cloudflared is not running on the host: `sudo cloudflared service install && sudo systemctl enable --now cloudflared` |
| "running outside systemd" | works, but dies on reboot: `sudo cloudflared service install` |
| "agent could not query systemd" | `journalctl -u doable-tunnel-agent -n 30` |
| "cannot reach / rejected the token" | firewall rule above; token equal on both sides |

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
