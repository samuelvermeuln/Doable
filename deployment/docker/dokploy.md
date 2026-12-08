# Deploying Doable on Dokploy

Dokploy runs Docker Compose behind its own Traefik (TLS + Let's Encrypt). Files:

| File | Purpose |
|---|---|
| `docker-compose.dokploy.yml` | The stack: postgres, migrate, api, ws, web, caddy |
| `Caddyfile.dokploy` | Internal HTTP-only path router (same routes as `Caddyfile`) |
| `.env.dokploy.example` | **Essential** variables (domain, secrets, database) — paste in the Dokploy **Environment** tab |
| `.env.dokploy.optional.example` | Everything optional: AI keys, OAuth (login + 60 integrations), Stripe, overrides, tuning — copy only the lines you need |

Request path: `browser → Traefik (TLS) → caddy:80 → api | ws | web | /sites static`.

## Setup

1. Point a DNS **A record** for your domain at the Dokploy server.
2. Dokploy → **Create Service → Compose**.
   - Provider: **Git** (this repo + branch).
   - Compose Path: `./deployment/docker/docker-compose.dokploy.yml`
3. **Environment** tab → paste `.env.dokploy.example` (essentials only), set
   `DOABLE_DOMAIN` and generate the secrets (commands are in the file). Add
   lines from `.env.dokploy.optional.example` as you need them. Save.
4. **Domains** tab → leave empty. The Traefik labels on the `caddy` service
   already route `DOABLE_DOMAIN` (HTTPS + HTTP→HTTPS redirect).
5. **Deploy.** First build compiles api/ws/web from source (several minutes).
6. Open `https://<DOABLE_DOMAIN>/auth/register` — the first user becomes
   platform owner, then the `/setup` wizard runs.

## How env vars work here

Dokploy stores the Environment tab as a `.env` file next to the compose file.
Two things consume it:

1. **Compose interpolation** — every `${VAR}` in the YAML (`DOABLE_DOMAIN`,
   passwords, `DOABLE_IMAGE_TAG`, …).
2. **Container environment** — `api` has `env_file: .env`, so *any* variable
   you add to the tab reaches the app with no YAML change. This is what makes
   `OAUTH_<INTEGRATION>_CLIENT_ID/SECRET` (looked up dynamically by name in
   `services/api/src/integrations/oauth2.ts`), `STRIPE_*`, extra `*_API_KEY`,
   `RATE_LIMIT_*` etc. work. Names from `.env.integrations.example` can be
   pasted straight into the tab.

Explicit `environment:` entries beat `env_file`. Notes:

- `api` receives the Postgres owner/app passwords through `env_file`; the
  compose blanks them (`POSTGRES_*`, `DOABLE_APP_PASSWORD` = `""`) so the
  api/`doable_app` role split keeps its meaning.
- `ws` and `web` do **not** use `env_file` (least privilege). If you need a
  variable in `ws`/`web`, add it to their `environment:` block.
- `NEXT_PUBLIC_*` are applied at container start (placeholder rewrite in
  `web-runtime-entrypoint.sh`): changing the domain = **Redeploy/restart**, no
  image rebuild needed.
- Derived from `DOABLE_DOMAIN` unless set explicitly: `NEXT_PUBLIC_API_URL`
  (`https://d/api`), `NEXT_PUBLIC_WS_URL` (`wss://d/ws`),
  `NEXT_PUBLIC_APP_URL`, `CORS_ORIGINS`, `WS_ALLOWED_ORIGINS`,
  `PUBLISH_BASE_URL`, `GITHUB_*_REDIRECT_URI`, `GOOGLE_REDIRECT_URI`,
  `MCP_OAUTH_REDIRECT_URI`.

OAuth redirect URIs to register at providers:

| Provider | URI |
|---|---|
| GitHub (login/Copilot/repo) | `https://<domain>/api/oauth/github/` |
| Google login | `https://<domain>/api/auth/google/callback` |
| Integrations (all) | `https://<domain>/api/integrations/oauth/callback` |

## Gotchas

- `DOABLE_APP_PASSWORD` is read **once**, when the `postgres_data` volume is
  first created. Changing it later does not change the existing DB role. Same
  for `POSTGRES_PASSWORD`. To reset, delete the volume (data loss) or
  `ALTER ROLE` manually.
- Never rotate `DOABLE_KEK` after the first encrypted write.
- Keep the two DB passwords URL-safe (`openssl rand -hex 16`); they're embedded
  in `DATABASE_URL`.
- Two Doable stacks on one Dokploy server: set a different `DOABLE_ROUTER_NAME`
  in each.
- Resolver name other than `letsencrypt` → set `DOABLE_CERT_RESOLVER`.
- Do **not** also add a domain in the Domains tab for the same host — it would
  duplicate the Traefik routers.
- Prebuilt images: replace each `build:` block with
  `image: ghcr.io/doable-me/doable-<api|ws|web|migrate>:${DOABLE_IMAGE_TAG:-latest}`.
- The multi-tenant sandbox overlay (`docker-compose.sandbox.yml`) can't be
  layered (Dokploy takes one compose file). To use it, merge its `cap_add` /
  `security_opt` / env into the `api` service of the Dokploy file.

## Cloudflare Tunnel (optional)

Works with the tunnel as a **sidecar container** (`COMPOSE_PROFILES=tunnel`), as a
**separate compose service** (`docker-compose.cloudflared.yml`), or **installed on the
host** (verified through a read-only agent, `deployment/cloudflare-tunnel-agent`). The
`/setup` wizard shows which one it found and never asks you to reinstall a tunnel that
already runs on the host.

To stop people reaching the origin around Cloudflare **without closing 80/443 for the
other apps on this Dokploy**, either drop the Traefik route (`DOABLE_TRAEFIK_ENABLE=false`
with the sidecar) or set `DOABLE_ORIGIN_ALLOWED_SOURCES` (per-router allow-list; discover
the value with `deployment/cloudflare/discover-origin-source.sh`, verify with
`deployment/cloudflare/verify-origin.sh`). Full guide: [`docs/CLOUDFLARE_TUNNEL.md`](../../docs/CLOUDFLARE_TUNNEL.md).

## Smoke test

```bash
curl https://<domain>/api/health     # {"status":"healthy",...}
curl -I https://<domain>/            # 200 text/html
```
