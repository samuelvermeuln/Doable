#!/usr/bin/env bash
# Installs the Doable Cloudflare Tunnel status agent on the HOST (idempotent).
# Run as root:  sudo ./install.sh [--listen 172.17.0.1:9477]
# Prints the token ONCE the first time; set the same value as
# CLOUDFLARE_TUNNEL_AGENT_TOKEN in the Doable environment.
#
# Fully automatic: the agent finds the cloudflared unit/process by itself (no
# unit name needed), this script (re)starts it so new code/config always apply,
# makes config.yml readable for the agent if it is not, and finishes with a
# self-check that prints exactly what the Doable panel will see.
#   --pair <code> --api <https-url>
#                      hand the agent token to Doable automatically (code comes
#                      from the setup wizard, single use, 10 min). Then nothing
#                      has to be copied into the Dokploy environment.
#   --hostname <domain>  public domain of Doable; used if the tunnel still has to be created
#   --skip-tunnel        only install the agent (cloudflared already set up your way)
#   --service <unit>   only if you want to pin the unit name (rarely needed)
#
# It ALSO sets up Cloudflare Tunnel when something is missing (setup-tunnel.sh):
# installs cloudflared, prints the login URL to open in any browser, waits for
# you to authorise, creates the tunnel + config + DNS route + service. Anything
# that already exists is reused and never overwritten.
#   DOABLE_AGENT_NO_CHMOD=1   never touch /etc/cloudflared permissions
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }

LISTEN="172.17.0.1:9477"
SERVICE=""
PAIR_CODE=""
API_URL=""
TUNNEL_ARGS=()
SKIP_TUNNEL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --listen) LISTEN="${2:?--listen needs host:port}"; shift 2 ;;
    --pair) PAIR_CODE="${2:?--pair needs the code shown in the Doable setup wizard}"; shift 2 ;;
    --api) API_URL="${2:?--api needs the public https URL of Doable}"; shift 2 ;;
    --hostname) TUNNEL_ARGS+=(--hostname "${2:?--hostname needs a domain}"); shift 2 ;;
    --origin) TUNNEL_ARGS+=(--origin "${2:?--origin needs a URL}"); shift 2 ;;
    --tunnel-name) TUNNEL_ARGS+=(--tunnel-name "${2:?--tunnel-name needs a name}"); shift 2 ;;
    --skip-tunnel) SKIP_TUNNEL=1; shift ;;
    --service) SERVICE="${2:?--service needs the systemd unit name of cloudflared}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Works two ways: from a checkout of the repo, or piped straight from GitHub
#   curl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh | sudo bash
# In the piped case the three agent files are downloaded (HTTPS) from the same
# repo; pin a tag/commit with DOABLE_AGENT_REF=<ref> or point at a fork/mirror
# with DOABLE_AGENT_BASE_URL=<url of the directory>.
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/doable-tunnel-agent.py" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
else
  command -v curl >/dev/null || { echo "curl is required to download the agent files" >&2; exit 1; }
  BASE="${DOABLE_AGENT_BASE_URL:-https://raw.githubusercontent.com/samuelvermeuln/Doable/${DOABLE_AGENT_REF:-main}/deployment/cloudflare-tunnel-agent}"
  SRC="$(mktemp -d)"
  trap 'rm -rf "$SRC"' EXIT
  for f in doable-tunnel-agent.py doable-tunnel-agent.service README.md setup-tunnel.sh; do
    curl -fsSL --proto '=https' --tlsv1.2 "$BASE/$f" -o "$SRC/$f" || { echo "failed to download $BASE/$f" >&2; exit 1; }
  done
fi
if [ -n "$PAIR_CODE" ]; then
  [ -n "$API_URL" ] || { echo "--pair needs --api <https://your-doable-domain>" >&2; exit 2; }
  case "$API_URL" in
    https://*|http://localhost*|http://127.0.0.1*) ;;
    *) echo "--api must be https:// (the agent token travels in that request)" >&2; exit 2 ;;
  esac
  case "$PAIR_CODE" in *[!0-9a-fA-F-]*) echo "invalid pairing code" >&2; exit 2 ;; esac
fi
LIB=/usr/local/lib/doable-tunnel-agent
CONF=/etc/doable-tunnel-agent

install -d -m 0755 "$LIB"
install -m 0644 "$SRC/doable-tunnel-agent.py" "$LIB/doable-tunnel-agent.py"
install -m 0644 "$SRC/README.md" "$LIB/README.md"
install -m 0755 "$SRC/setup-tunnel.sh" "$LIB/setup-tunnel.sh"
install -m 0644 "$SRC/doable-tunnel-agent.service" /etc/systemd/system/doable-tunnel-agent.service

install -d -m 0750 "$CONF"
NEW_TOKEN=0
if [ ! -s "$CONF/token" ]; then
  umask 077
  python3 -c 'import secrets;print(secrets.token_hex(32))' > "$CONF/token"
  NEW_TOKEN=1
fi
chmod 0600 "$CONF/token"
# "auto" = the agent discovers how cloudflared runs. The agent's own unit name
# is never a valid answer (an earlier mistake: passing it made the panel check itself).
case "$SERVICE" in doable-tunnel-agent|doable-tunnel-agent.service) SERVICE="" ;; esac
SERVICE="${SERVICE:-auto}"
printf 'DOABLE_TUNNEL_AGENT_LISTEN=%s\nCLOUDFLARED_SERVICE=%s\n' "$LISTEN" "$SERVICE" > "$CONF/agent.env"
chmod 0644 "$CONF/agent.env"

# The agent runs as an unprivileged dynamic user and must be able to read
# config.yml (no secrets in it; the credentials JSON stays private, never touched).
# Only ever ADDS read/search permission for "other"; never removes anything.
CFGDIR=/etc/cloudflared
CFG=$CFGDIR/config.yml
if [ -f "$CFG" ] && [ "${DOABLE_AGENT_NO_CHMOD:-0}" != "1" ]; then
  [ "$(stat -c %A "$CFG" | cut -c8)" = "r" ] || { chmod o+r "$CFG" && echo "made $CFG readable for the agent (chmod o+r)"; }
  [ "$(stat -c %A "$CFGDIR" | cut -c10)" = "x" ] || { chmod o+x "$CFGDIR" && echo "made $CFGDIR searchable for the agent (chmod o+x)"; }
fi

systemctl daemon-reload
systemctl enable doable-tunnel-agent.service >/dev/null 2>&1 || true
# restart (not just "enable --now"): a service that is already running would
# otherwise keep the OLD code, token and settings.
systemctl restart doable-tunnel-agent.service
sleep 1
systemctl --no-pager --lines=5 status doable-tunnel-agent.service || true

echo
echo "Agent listening on $LISTEN (GET /v1/status)."
PAIRED=0
if [ -n "$PAIR_CODE" ]; then
  echo "Pairing with Doable at $API_URL ..."
  if python3 - "$API_URL" "$PAIR_CODE" "$CONF/token" <<'PAIRPY'
import json, sys, urllib.request, urllib.error
api, code, token_file = sys.argv[1:4]
token = open(token_file).read().strip()
req = urllib.request.Request(api.rstrip("/") + "/api/setup/cloudflare/pair",
                             data=json.dumps({"code": code, "token": token}).encode(),
                             headers={"content-type": "application/json"}, method="POST")
try:
    urllib.request.urlopen(req, timeout=15)
    print("  paired: Doable stored the agent token (encrypted). No environment variables to set.")
except urllib.error.HTTPError as e:
    msg = ""
    try:
        msg = json.load(e).get("error", "")
    except Exception:
        pass
    print("  pairing refused (HTTP %d): %s" % (e.code, msg or "unknown error"))
    sys.exit(1)
except Exception as e:
    print("  could not reach %s: %s" % (api, e))
    sys.exit(1)
PAIRPY
  then PAIRED=1; else echo "  Pairing failed. Generate a new code in the wizard, or set the token manually (below)."; fi
fi
if [ "$PAIRED" -eq 1 ]; then
  : # token already delivered; never print it
elif [ "$NEW_TOKEN" -eq 1 ]; then
  echo "Token (set as CLOUDFLARE_TUNNEL_AGENT_TOKEN in Doable; shown once):"
  cat "$CONF/token"
else
  echo "Existing token kept in $CONF/token (not re-printed)."
fi
echo "Firewall: allow ONLY the docker subnets to reach it, e.g."
echo "  sudo ufw allow from 172.16.0.0/12 to any port ${LISTEN##*:} proto tcp"

# ── Cloudflare Tunnel: install / login / create / route / service — only what is missing ──
if [ "$SKIP_TUNNEL" -eq 0 ]; then
  echo
  echo "== Cloudflare Tunnel =="
  # stdin is the script itself when piped from curl: keep every child away from it.
  if ! "$LIB/setup-tunnel.sh" ${TUNNEL_ARGS[@]+"${TUNNEL_ARGS[@]}"} < /dev/null; then
    echo "Tunnel setup did not finish (see above). Nothing was deleted or overwritten."
    echo "Re-run this command after fixing it, or use --skip-tunnel to manage cloudflared yourself."
  fi
fi

# ── Self-check: ask the agent what the Doable panel will see ──
echo
echo "== What Doable will see =="
HOSTPORT="$LISTEN"
python3 - "$HOSTPORT" "$CONF/token" "$CFG" <<'PY' || true
import json, sys, time, urllib.request, urllib.error
hostport, token_file, cfg = sys.argv[1:4]
token = open(token_file).read().strip()
last = None
for _ in range(6):
    try:
        req = urllib.request.Request("http://%s/v1/status" % hostport, headers={"authorization": "Bearer " + token})
        d = json.load(urllib.request.urlopen(req, timeout=4))
        break
    except Exception as e:  # agent may still be starting
        last, d = e, None
        time.sleep(1)
if d is None:
    print("  agent did not answer on %s (%s). Check: journalctl -u doable-tunnel-agent -n 30" % (hostport, last))
    sys.exit(0)
b, c, sv, cn = d["binary"], d["config"], d["service"], d["connection"]
ok = lambda v: "OK     " if v else "PROBLEM"
print("  %s cloudflared binary : %s" % (ok(b["installed"]), b.get("path") or "not found"))
cfg_msg = "valid" if c["valid"] else ("; ".join(c.get("errors") or []) or "invalid")
print("  %s config.yml         : %s" % (ok(c["exists"] and c["valid"]), cfg_msg))
print("  %s tunnel / hostnames : %s  %s" % (ok(bool(c.get("tunnelId"))), c.get("tunnelId") or "-", ", ".join(c.get("hostnames") or [])))
how = {"systemd": "systemd unit '%s'" % sv.get("name"), "process": "process outside systemd", "metrics": "metrics endpoint"}.get(sv.get("via"))
print("  %s cloudflared running: %s" % (ok(sv["active"]), how if sv["active"] else "NOT FOUND (looked at units: %s; processes; metrics ports 20241-20245)" % ", ".join(sv.get("tried") or ["cloudflared"])))
print("  %s connections        : %s" % (ok((cn.get("readyConnections") or 0) > 0), cn.get("readyConnections") if cn.get("checked") else "unknown"))
if not sv["active"]:
    print("\n  cloudflared is not running on this host. Start/enable it with:")
    print("    sudo cloudflared service install      # only if no unit exists yet")
    print("    sudo systemctl enable --now cloudflared")
elif sv.get("via") == "process":
    print("\n  cloudflared runs outside systemd, so it will NOT survive a reboot. To manage it with systemd:")
    print("    sudo cloudflared service install")
PY
echo
if [ "$PAIRED" -eq 1 ]; then
  echo "Next: press re-check on the Doable /setup page. Nothing else to configure."
else
  echo "Next: put the token above in the Doable environment, redeploy, and press re-check on /setup."
fi
