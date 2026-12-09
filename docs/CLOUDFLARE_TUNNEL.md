# Cloudflare Tunnel with Doable

Doable can sit behind a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/):
the server keeps **no public web ports**, Cloudflare's edge is the only way in,
and you get DDoS protection and TLS for free.

The setup wizard (**/setup → Cloudflare Tunnel**) and the API verify the tunnel.
The one rule behind the design:

> **Where Doable runs is not where the tunnel runs.**
> The API never infers "no tunnel" from being inside a container. You tell it
> where the tunnel is administered, and it verifies it there.

## 1. Pick your layout

| | Doable | `cloudflared` | Mode | How the API verifies it |
|---|---|---|---|---|
| **A** | directly on the server | on the same server (systemd) | `bare-metal` | binary, `/etc/cloudflared/config.yml`, systemd and the daemon's `/ready`, all locally |
| **B** | Docker / Dokploy | **container** (sidecar or separate compose service) | `docker` | the daemon's own `/ready` over the docker network |
| **C** | Docker / Dokploy | **installed on the host** (systemd) | `external-host` | a read-only **host agent** (full detail) and/or the host's metrics endpoint (connection only) |

`CLOUDFLARE_TUNNEL_MODE` selects the mode (`auto` by default):

* `auto` + `CLOUDFLARE_TUNNEL_AGENT_URL` set → `external-host`
* `auto` + `CLOUDFLARE_TUNNEL_METRICS_URL` set → `docker`
* `auto`, nothing set, API **not** in a container → `bare-metal`
* `auto`, nothing set, API **in a container** → *undeclared*: reported as "not configured — tell Doable where your tunnel runs". Nothing is probed inside the container, so it never says "cloudflared not installed" about a host it cannot see.

A declared external tunnel is **never** reported as configured on the user's word alone. With no agent / metrics URL it shows `external_unverified`, and you can still finish the wizard by explicitly acknowledging that you manage it yourself (audited; it is not shown as configured).

## 2. Scenario A — bare metal

`deployment/server-setup.sh` already installs `cloudflared`, creates the tunnel and
binds Doable to `127.0.0.1` with UFW closed. By hand:

```bash
curl -L --output cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i cloudflared.deb
cloudflared tunnel list                    # reuse an existing tunnel if you have one
cloudflared tunnel login                   # only if ~/.cloudflared/cert.pem does not exist
cloudflared tunnel create doable           # only if no tunnel for Doable exists
cloudflared tunnel route dns doable doable.example.com
```

`/etc/cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /etc/cloudflared/<TUNNEL-UUID>.json
metrics: 127.0.0.1:20241          # lets Doable confirm live connections

ingress:
  - hostname: doable.example.com
    service: https://127.0.0.1:443
    originRequest:
      noTLSVerify: true           # Caddy serves an internal cert on the origin hop
  - service: http_status:404      # catch-all, required
```

```bash
cloudflared --config /etc/cloudflared/config.yml tunnel ingress validate
sudo cloudflared service install && sudo systemctl enable --now cloudflared
```

No env vars are needed (`CLOUDFLARE_TUNNEL_MODE=bare-metal` is optional). Without
`metrics:` the wizard still sees the binary, config and service, but reports
*"running — connection could not be verified"* (you can acknowledge it).

**Origin stays closed:** Doable's services bind `127.0.0.1` and UFW allows only SSH
(`server-setup.sh`). Check from another machine with `deployment/cloudflare/verify-origin.sh` (§7).

## 3. Scenario B — `cloudflared` as a container

### B1. Sidecar inside the Doable compose (simplest)

`docker-compose.dokploy.yml` ships a `cloudflared` service behind the `tunnel`
profile. In the Dokploy **Environment** tab:

```env
COMPOSE_PROFILES=tunnel
TUNNEL_TOKEN=<token of a remotely-managed tunnel>
DOABLE_TRAEFIK_ENABLE=false            # no public Traefik route for this stack at all
CLOUDFLARE_TUNNEL_MODE=docker
CLOUDFLARE_TUNNEL_METRICS_URL=http://cloudflared:20241
```

In Cloudflare → Zero Trust → Networks → Tunnels → *your tunnel* → **Public hostname**:
`doable.example.com` → **HTTP** → `caddy:80`. The metrics port stays on the stack's
internal network (not published).

### B2. A separate compose service

Use `deployment/docker/docker-compose.cloudflared.yml`. It joins the Doable stack's
network (`DOABLE_STACK_NETWORK`, e.g. `pessoal-doable-c1xlmw_default`) so it can reach
`caddy:80`, and so the API can reach `http://cloudflared:20241`. Same Doable env as B1.

## 4. Scenario C — tunnel installed on the host, Doable in Docker

This is the Dokploy-on-a-VPS layout: `cloudflared` runs under systemd on the host
(`/etc/cloudflared/config.yml`) and forwards to the shared Traefik:

```yaml
tunnel: 00252c27-b983-474a-b990-52236964e478
credentials-file: /etc/cloudflared/00252c27-b983-474a-b990-52236964e478.json
ingress:
  - hostname: doable.holdingtech.com.br
    service: https://127.0.0.1:443
    originRequest:
      originServerName: doable.holdingtech.com.br
  - service: http_status:404
```

The API container cannot see the host's binary, config or systemd — and must not be
given a way to. Two read-only ways to verify it:

### C0. One command does everything (recommended)

In the setup wizard (**/setup → Cloudflare Tunnel**), when the API runs in a container and the tunnel is
not verified, press **Generate command**. It shows a single-use (10 min) command like:

```bash
curl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh   | sudo bash -s -- --pair <code> --api https://doable.example.com --hostname doable.example.com
```

Run it on the **server itself** (SSH; not inside a container). It does only what is still missing, in this order:

| Step | Skipped when |
|---|---|
| install the read-only host agent, make `config.yml` readable for it, restart it | never (idempotent) |
| **pair**: hand the agent token to Doable (stored encrypted; no Dokploy env vars, no redeploy) | `--pair` not given |
| install **cloudflared** (Cloudflare's apt repo, or the release binary) | already installed |
| **`cloudflared tunnel login`** — prints a URL; open it in any browser, pick the zone, authorise; the script continues by itself | `cert.pem` already exists |
| create the tunnel `doable` (reuses one with that name) and copy its credentials to `/etc/cloudflared` (0600) | a valid `config.yml` already exists |
| write `/etc/cloudflared/config.yml` (hostname → `https://127.0.0.1:443`, catch-all 404) | `config.yml` exists — **never edited** |
| `cloudflared tunnel route dns` | `config.yml` already existed. An existing DNS record is **never overwritten**; the script prints the CNAME to set by hand |
| install/enable the `cloudflared` service and wait for a live connection | a unit already runs cloudflared (any name) |
| self-check: prints what the panel will see | never |

Safety properties (covered by `deployment/cloudflare-tunnel-agent/test_setup_tunnel.sh`): a tunnel is never
deleted or recreated (if one exists remotely without local credentials, it stops and says so); DNS is never
overwritten; an existing or invalid `config.yml` is never touched; hostnames/origins are validated before use;
the credentials JSON is copied, never read or printed. Options: `--skip-tunnel` (agent only),
`--origin <url>` (default `https://127.0.0.1:443`), `--tunnel-name`, `--hostname`.

How pairing stays safe: only a platform admin can create the code; only its SHA-256 is stored; it expires in
10 minutes and is burned on first use; failures are throttled (5 / 10 min); the endpoint
(`POST /api/setup/cloudflare/pair`) accepts nothing but `{code, token}` and never returns the token; the agent
address stays the fixed `http://host.docker.internal:9477` (no user-supplied URL, so the SSRF guard still
applies); explicit `CLOUDFLARE_TUNNEL_*` env vars always win over a pairing. `DELETE /api/setup/cloudflare/pair`
forgets it.

### C1. Host agent (manual variant — full verification)

Run on the **VPS itself** (SSH), not inside a container. No clone needed:

```bash
curl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh | sudo bash   # prints the token ONCE
# (from a checkout: sudo deployment/cloudflare-tunnel-agent/install.sh)
# token lost? sudo cat /etc/doable-tunnel-agent/token
sudo ufw allow from 172.16.0.0/12 to any port 9477 proto tcp   # docker subnets only
```

Then, in the Doable Environment:

```env
CLOUDFLARE_TUNNEL_MODE=external-host
CLOUDFLARE_TUNNEL_AGENT_URL=http://host.docker.internal:9477
CLOUDFLARE_TUNNEL_AGENT_TOKEN=<token printed by install.sh>
```

(`docker-compose.dokploy.yml` already adds `host.docker.internal:host-gateway` to the api.)

The agent reports: binary installed + version, config exists / valid / tunnel id /
hostnames, `systemctl is-active|is-enabled`, and the live connection count read from the
daemon's local `/ready`. It is deliberately tiny:

* one endpoint, `GET /v1/status`; bearer token (≥ 32 chars, constant-time compare); other paths 404, other verbs 405
* no command execution surface: only `systemctl is-active|is-enabled <unit>`, `systemctl show *.service`, `systemctl list-unit-files` and `cloudflared --version`, fixed argv, no shell; plus read-only looks at `/proc/<pid>/{cmdline,cgroup}`
* **never opens** the credentials JSON or `cert.pem` (it `stat()`s the declared path to say "present: yes/no")
* binds the docker bridge gateway (default `172.17.0.1:9477`), refuses `0.0.0.0` unless forced
* runs as a systemd `DynamicUser` with an empty capability set, `ProtectSystem=strict`, `/root` and `/home` inaccessible; the token is a systemd credential, not an env var

**You never have to know the unit name.** The agent finds how cloudflared runs by itself, in this order:
the default `cloudflared` unit → any systemd unit whose `ExecStart` runs cloudflared (any name) → a
`cloudflared tunnel …` process outside systemd → the daemon's own `/ready` on `127.0.0.1:20241-20245`
(or the `metrics:` address from `config.yml`). The panel shows what was found (*"unit found automatically"*,
*"running outside systemd"*) or, if nothing, exactly which units/processes/ports were checked. Pin a unit only
if you really want to: `install.sh --service <unit>` (the agent's own unit name is ignored).

`install.sh` is also fully automatic about the rest: it **restarts** the agent every run (so new code/settings always apply),
makes `config.yml` readable for the agent if it is not (only adds `o+r` on the file and `o+x` on `/etc/cloudflared`;
the credentials JSON is never touched; opt out with `DOABLE_AGENT_NO_CHMOD=1`), and ends with a self-check that prints what
the panel will see:

```
== What Doable will see ==
  OK      cloudflared binary : /usr/local/bin/cloudflared
  OK      config.yml         : valid
  OK      tunnel / hostnames : 00252c27-…  doable.holdingtech.com.br
  PROBLEM cloudflared running: NOT FOUND (looked at units: cloudflared; processes; metrics ports 20241-20245)
```

If the agent runs fine but Doable says *"cannot reach"*: check the firewall rule above and
that `docker network inspect <net>` is inside `172.16.0.0/12`; otherwise change `--listen`
in `/etc/doable-tunnel-agent/agent.env`.

### C2. Metrics endpoint only (connection check, no agent)

Add `metrics: 172.17.0.1:20241` to the host's `config.yml`, make sure it starts after
Docker (`systemctl edit cloudflared` → `[Unit] After=docker.service`), restart it, and set:

```env
CLOUDFLARE_TUNNEL_MODE=external-host
CLOUDFLARE_TUNNEL_METRICS_URL=http://host.docker.internal:20241
```

Only the live connection can be verified this way; binary / config stay *"not verifiable
from here"*. Prefer C1 — a failing metrics bind can stop `cloudflared` from starting.

## 5. Environment reference

All server-side only. None is exposed to the browser; the agent token is never returned
by any API response or logged.

| Variable | Default | Meaning |
|---|---|---|
| `CLOUDFLARE_TUNNEL_MODE` | `auto` | `auto` \| `bare-metal` \| `docker` \| `external-host` |
| `CLOUDFLARE_TUNNEL_CONFIG_PATH` | `/etc/cloudflared/config.yml` | bare-metal config path (absolute) |
| `CLOUDFLARE_TUNNEL_SERVICE_NAME` | `cloudflared` | bare-metal systemd unit |
| `CLOUDFLARE_TUNNEL_METRICS_URL` | – | `scheme://host:port` of the daemon's `--metrics` (probes `/ready`) |
| `CLOUDFLARE_TUNNEL_AGENT_URL` | – | `scheme://host:port` of the host agent |
| `CLOUDFLARE_TUNNEL_AGENT_TOKEN` | – | **secret**, shared with the agent |
| `CLOUDFLARE_TUNNEL_HOSTNAME` | host of `NEXT_PUBLIC_APP_URL` | hostname that must be routed by the tunnel |
| `CLOUDFLARE_TUNNEL_TIMEOUT_MS` | `2500` | per-request timeout (200–15000) |
| `CLOUDFLARE_TUNNEL_RETRIES` | `1` | extra attempts on transport errors / 5xx (0–3); a `/ready` 503 is an answer, never retried |
| `CLOUDFLARE_TUNNEL_ALLOWED_HOSTS` | – | extra FQDNs the probes may call (see SSRF note) |
| `DOABLE_TRAEFIK_ENABLE` | `true` | `false` = no Traefik route for this stack |
| `DOABLE_ORIGIN_ALLOWED_SOURCES` | `0.0.0.0/0,::/0` | origin allow-list for this domain's Traefik routers (§6) |
| `DOABLE_ORIGIN_MIDDLEWARE` | `ipallowlist` | `ipwhitelist` on Traefik < 2.10 |
| `DOABLE_CADDY_ALIAS` | `doable-caddy` | stable name of Caddy on `dokploy-network` |

**SSRF guard.** The probe URLs come only from the environment (never from a request or
the database) and are additionally restricted: `http(s)` only, no credentials/path/query,
no redirects followed, fixed probe paths, 64 KB response cap. Literal IPs must be
loopback or RFC1918 (so `169.254.169.254` is refused); names must be a single-label
docker service name, `host.docker.internal`/`localhost`, or listed in
`CLOUDFLARE_TUNNEL_ALLOWED_HOSTS`. A rejected value is shown as a problem in the wizard.

## 6. What the wizard reports

| State | Meaning | Wizard |
|---|---|---|
| `connected` | running with live connections (verified) | **Continue** |
| `disconnected` | daemon up, 0 live connections | blocked; logs + port 7844 hint |
| `running_unverified` | service up, connection unreadable | acknowledge to continue |
| `stopped` | config present, service not running | `systemctl enable --now cloudflared` |
| `invalid_config` | `config.yml` failed validation (reasons listed) | fix, then re-check |
| `not_installed` | binary missing (bare-metal / on the host via agent) | install step |
| `not_configured` | no config — or API in a container with no declaration | idempotent next steps / declare where it runs |
| `external_unreachable` | declared tunnel, status source not answering | acknowledge allowed |
| `external_unverified` | declared tunnel, nothing to verify it with | acknowledge allowed |

The checklist is **idempotent**: login/create steps appear only when no config exists
("list existing tunnels first"); `route dns` appears only while the hostname is not in the
tunnel's ingress, and an existing DNS record is never overwritten or deleted. The wizard
itself never creates tunnels, logs in, edits DNS or touches shared Dokploy infrastructure.

## 7. Origin protection (no direct access around Cloudflare)

A working tunnel does not stop people hitting `https://<server-ip>` with
`Host: doable.example.com`. **Do not close ports 80/443 on a Dokploy server** — the shared
Traefik serves every app. Protect only Doable's route:

### Option 1 — cloudflared → Caddy directly, no Traefik route (strongest)

Scenario B1/B2 with `DOABLE_TRAEFIK_ENABLE=false`. There is no public route for the
domain at all; unknown hosts get Traefik's 404.

### Option 2 — Traefik per-router allow-list (tunnel on the host)

The compose gives both Doable routers an `ipallowlist` middleware named after the router
(`doable-origin`). It is a no-op until you set the allowed source(s); other apps' routers
are never touched.

1. **Discover what Traefik really sees** (don't assume `127.0.0.1`):
   `deployment/cloudflare/discover-origin-source.sh` opens a connection from the host to
   `127.0.0.1:443`, exactly like `cloudflared`, and reads Traefik's own connection table.
   It is read-only and prints e.g. `172.18.0.1`.
2. Set `DOABLE_ORIGIN_ALLOWED_SOURCES=172.18.0.1/32` and redeploy.
3. **Verify from a machine outside the server:**
   ```bash
   deployment/cloudflare/verify-origin.sh --domain doable.example.com \
       --public-ip <server-ip> --other-domain some-other-dokploy-app.example.com
   ```
   Expect: site OK via Cloudflare, direct `:443` and `:80` blocked, other app unaffected.

Roll back by removing the variable (default = allow all) and redeploying.

Caveats:
* If the observed source is the bridge gateway, the allow-list is only meaningful when
  internet clients keep their real address. `verify-origin.sh` run from outside tells you.
  If Docker masks external sources (userland proxy / Swarm routing mesh) the direct
  request is *not* blocked → use Option 1.
* The labels protect the routers created by this compose. A domain added in Dokploy's
  **Domains** tab creates a separate router that this does not cover — remove that entry
  (the compose labels already route the domain) or attach the middleware there.
* Traefik < 2.10 only has `ipwhitelist` → `DOABLE_ORIGIN_MIDDLEWARE=ipwhitelist`.

CI exercises Option 2 against a real Traefik: set `TRAEFIK_BIN` and run
`traefik-origin.integration.test.ts` (default / allowed caller / blocked caller / other app).

## 8. DNS

One CNAME `doable.example.com → <tunnel-id>.cfargotunnel.com` (proxied). Create it with
`cloudflared tunnel route dns <tunnel> <hostname>` or in the dashboard (remotely-managed
tunnels: *Public hostname*). The command refuses to replace an existing record; Doable
never passes `--overwrite-dns` and never deletes records.

## 9. Troubleshooting

| Symptom | Check |
|---|---|
| Wizard: "Tell Doable where your tunnel runs" | API is in a container with no declaration → §3 / §4 |
| "Cannot reach the tunnel's status source" | agent/daemon running? URL host passes the SSRF rules? firewall allows the docker subnet → port? token equal on both sides ("agent rejected the token")? |
| `connected` but the site is 502/404 | `ingress` service/port wrong, or hostname not routed (wizard shows *"not found in this tunnel's ingress rules"*) |
| `running_unverified` | add `metrics:` to `config.yml` (A) or use the agent (C1) |
| `invalid_config` | `cloudflared --config <path> tunnel ingress validate`; last rule must be a catch-all `http_status:404`. With the host agent: *"config.yml … not readable by the agent user"* → re-run `install.sh` (it fixes the permission), or `sudo chmod o+r /etc/cloudflared/config.yml && sudo chmod o+x /etc/cloudflared` |
| Host agent: service "stopped" but the tunnel works | the panel text lists what was checked. Re-run `install.sh` (restarts the agent so the latest discovery logic runs; an agent started before an update keeps the old code!) and read its **What Doable will see** block. If cloudflared really is not running: `sudo cloudflared service install && sudo systemctl enable --now cloudflared` |
| Panel still shows the old error after changing anything on the host | the panel only re-reads on **re-check**; the agent only reloads on restart: `sudo systemctl restart doable-tunnel-agent` |
| `disconnected` | `journalctl -u cloudflared -n 50` / `docker logs`; outbound 7844 (TCP+UDP) open? |
| Site fails after setting `DOABLE_ORIGIN_ALLOWED_SOURCES` | wrong source → unset it, redeploy, re-run `discover-origin-source.sh` |

## 10. Maintenance

* **Update cloudflared** — host: `sudo apt-get install --only-upgrade cloudflared && sudo systemctl restart cloudflared`; container: bump `CLOUDFLARED_VERSION` and redeploy. Afterwards confirm with `cloudflared tunnel info <name>` (host) or `docker logs <cloudflared>` (container).
* **Update the agent** — re-run the one-liner from §C1 (or `sudo deployment/cloudflare-tunnel-agent/install.sh` from a checkout). Idempotent: keeps the token, restarts the agent, prints the self-check.
* **Rotate the agent token** — `sudo rm /etc/doable-tunnel-agent/token && sudo deployment/cloudflare-tunnel-agent/install.sh`, then update `CLOUDFLARE_TUNNEL_AGENT_TOKEN` and redeploy.
* **Remove the tunnel integration** — unset the `CLOUDFLARE_TUNNEL_*` variables; Doable works without a tunnel (`NO_TUNNEL=1` on bare metal, direct ports in Docker).

## 11. Tests

```bash
# API: status logic, SSRF guard, agent contract, security guards
pnpm exec tsx --test services/api/src/lib/cloudflare-tunnel/__tests__/*.test.ts
# Origin protection against a real Traefik (skipped unless TRAEFIK_BIN is set)
TRAEFIK_BIN=/usr/local/bin/traefik pnpm exec tsx --test services/api/src/lib/cloudflare-tunnel/__tests__/traefik-origin.integration.test.ts
# Wizard states
pnpm exec tsx --test apps/web/src/app/setup/steps/__tests__/cloudflare-view.test.ts
# Host agent
python3 deployment/cloudflare-tunnel-agent/test_agent.py
bash deployment/cloudflare-tunnel-agent/test_setup_tunnel.sh   # one-command setup (stubbed cloudflared, no root/network)
```
