#!/usr/bin/env bash
# Installs the Doable Cloudflare Tunnel status agent on the HOST (idempotent).
# Run as root:  sudo ./install.sh [--listen 172.17.0.1:9477]
# Prints the token ONCE the first time; set the same value as
# CLOUDFLARE_TUNNEL_AGENT_TOKEN in the Doable environment.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }

LISTEN="172.17.0.1:9477"
SERVICE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --listen) LISTEN="${2:?--listen needs host:port}"; shift 2 ;;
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
  for f in doable-tunnel-agent.py doable-tunnel-agent.service README.md; do
    curl -fsSL --proto '=https' --tlsv1.2 "$BASE/$f" -o "$SRC/$f" || { echo "failed to download $BASE/$f" >&2; exit 1; }
  done
fi
LIB=/usr/local/lib/doable-tunnel-agent
CONF=/etc/doable-tunnel-agent

install -d -m 0755 "$LIB"
install -m 0644 "$SRC/doable-tunnel-agent.py" "$LIB/doable-tunnel-agent.py"
install -m 0644 "$SRC/README.md" "$LIB/README.md"
install -m 0644 "$SRC/doable-tunnel-agent.service" /etc/systemd/system/doable-tunnel-agent.service

install -d -m 0750 "$CONF"
NEW_TOKEN=0
if [ ! -s "$CONF/token" ]; then
  umask 077
  python3 -c 'import secrets;print(secrets.token_hex(32))' > "$CONF/token"
  NEW_TOKEN=1
fi
chmod 0600 "$CONF/token"
# Keep a previously chosen unit name when re-running without --service.
if [ -z "$SERVICE" ] && [ -f "$CONF/agent.env" ]; then
  SERVICE="$(sed -n 's/^CLOUDFLARED_SERVICE=//p' "$CONF/agent.env" | head -n1)"
fi
SERVICE="${SERVICE:-cloudflared}"
printf 'DOABLE_TUNNEL_AGENT_LISTEN=%s\nCLOUDFLARED_SERVICE=%s\n' "$LISTEN" "$SERVICE" > "$CONF/agent.env"
chmod 0644 "$CONF/agent.env"

systemctl daemon-reload
systemctl enable --now doable-tunnel-agent.service
sleep 1
systemctl --no-pager --lines=5 status doable-tunnel-agent.service || true

echo
echo "Agent listening on $LISTEN (GET /v1/status)."
if [ "$NEW_TOKEN" -eq 1 ]; then
  echo "Token (set as CLOUDFLARE_TUNNEL_AGENT_TOKEN in Doable; shown once):"
  cat "$CONF/token"
else
  echo "Existing token kept in $CONF/token (not re-printed)."
fi
echo "Firewall: allow ONLY the docker subnets to reach it, e.g."
echo "  sudo ufw allow from 172.16.0.0/12 to any port ${LISTEN##*:} proto tcp"

# ── Diagnostics (read-only; nothing here changes your cloudflared setup) ──
CFG=/etc/cloudflared/config.yml
if [ -f "$CFG" ] && [ "$(stat -c %A "$CFG" | cut -c8)" != "r" ]; then
  echo
  echo "WARNING: $CFG is not world-readable, so the agent (unprivileged user) cannot"
  echo "validate it and Doable will report 'invalid config'. config.yml holds no secrets"
  echo "(the credentials JSON is a separate file and stays private). To fix:"
  echo "  sudo chmod 644 $CFG"
fi
if ! systemctl cat "$SERVICE.service" >/dev/null 2>&1; then
  echo
  echo "WARNING: no systemd unit named '$SERVICE' was found. If cloudflared runs under"
  echo "another unit name, re-run with:  --service <unit-name>"
  echo "(find it with: systemctl list-units | grep -i cloudflared)."
  echo "If cloudflared is not run by systemd, Doable cannot report it as a running service."
elif ! systemctl is-active --quiet "$SERVICE.service"; then
  echo
  echo "NOTE: unit '$SERVICE' exists but is not active (state: $(systemctl is-active "$SERVICE.service" || true))."
fi
