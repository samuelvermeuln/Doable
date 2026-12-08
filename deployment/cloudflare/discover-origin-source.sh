#!/usr/bin/env bash
# Doable — find the source address Traefik sees for a Cloudflare Tunnel hop.
#
# READ-ONLY: nothing is installed, started in the background, or modified.
#
# cloudflared (on the HOST) connects to Traefik as  127.0.0.1:443.  Depending
# on Docker's setup (userland proxy / iptables DNAT / swarm routing mesh) the
# peer address Traefik records for that connection is 127.0.0.1, the bridge
# gateway (172.x.0.1), or something else — it is NOT safe to guess. This script
# opens one plain TCP connection to 127.0.0.1:<port> exactly like cloudflared
# does, then reads the connection table INSIDE the Traefik container
# (/proc/net/tcp) to see which peer address Traefik got for it.
#
# Usage:  ./discover-origin-source.sh [port]            (default 443)
#         TRAEFIK_CONTAINER=my-traefik ./discover-origin-source.sh
#
# Needs: bash, docker CLI access, a Traefik container publishing <port>.
set -euo pipefail

PORT="${1:-443}"
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "port must be numeric" >&2; exit 2; }
command -v docker >/dev/null || { echo "docker CLI not found" >&2; exit 1; }

TRAEFIK="${TRAEFIK_CONTAINER:-}"
if [ -z "$TRAEFIK" ]; then
  TRAEFIK="$(docker ps --format '{{.Names}}|{{.Ports}}' | awk -F'|' -v p=":${PORT}->" 'tolower($1) ~ /traefik/ && index($2, p) {print $1; exit}')"
fi
[ -n "$TRAEFIK" ] || { echo "No running Traefik container publishing :${PORT} found. Set TRAEFIK_CONTAINER=<name>." >&2; exit 1; }
echo "Traefik container : $TRAEFIK"

hex_ip() { # little-endian hex (0100007F) -> dotted quad
  local h="$1"
  printf '%d.%d.%d.%d' "$((16#${h:6:2}))" "$((16#${h:4:2}))" "$((16#${h:2:2}))" "$((16#${h:0:2}))"
}

# Established IPv4 peers of local port <port>, one "ip:port" per line.
peers() {
  local hexport; hexport="$(printf '%04X' "$PORT")"
  docker exec "$TRAEFIK" cat /proc/net/tcp 2>/dev/null | tail -n +2 | while read -r _ laddr rem st _; do
    [ "$st" = "01" ] || continue
    [ "${laddr##*:}" = "$hexport" ] || continue
    printf '%s:%d\n' "$(hex_ip "${rem%%:*}")" "$((16#${rem##*:}))"
  done | sort
}

BEFORE="$(peers || true)"

# Same path cloudflared uses: host process -> 127.0.0.1:<port>. Plain TCP is
# enough — the peer address is fixed at connect time.
exec 3<>"/dev/tcp/127.0.0.1/${PORT}" || { echo "cannot connect to 127.0.0.1:${PORT}" >&2; exit 1; }
sleep 1
AFTER="$(peers || true)"
exec 3>&- 3<&-

NEW="$(comm -13 <(printf '%s\n' "$BEFORE") <(printf '%s\n' "$AFTER") | grep -v '^$' || true)"
if [ -z "$NEW" ]; then
  echo "Could not observe the test connection (busy host or IPv6-only path)." >&2
  echo "Fallback: enable Traefik's access log and read ClientAddr for a request made through the tunnel." >&2
  exit 1
fi

SRC_IP="$(printf '%s\n' "$NEW" | head -n1 | cut -d: -f1)"
echo "Source seen by Traefik for a host -> 127.0.0.1:${PORT} connection: ${SRC_IP}"
echo
echo "Docker networks Traefik is attached to (gateway = host side of each bridge):"
docker inspect "$TRAEFIK" --format '{{range $n,$c := .NetworkSettings.Networks}}  {{$n}}  ip={{$c.IPAddress}}  gateway={{$c.Gateway}}{{"\n"}}{{end}}'

cat <<MSG

Suggested value (set in the Doable Environment, then redeploy):

    DOABLE_ORIGIN_ALLOWED_SOURCES=${SRC_IP}/32

IMPORTANT before relying on it:
  1. If ${SRC_IP} is a bridge gateway (172.x.0.1) every connection that Docker
     proxies from the host's loopback looks the same. That is fine ONLY if
     connections from the internet arrive with their real address. Verify from
     OUTSIDE the server:
       deployment/cloudflare/verify-origin.sh --domain <host> --public-ip <server-ip>
     It must report the direct request as BLOCKED. If it is reachable, the source
     is being masked (userland proxy / swarm mesh): do not use the allow-list —
     use the cloudflared sidecar + DOABLE_TRAEFIK_ENABLE=false instead.
  2. Roll back at any time by removing DOABLE_ORIGIN_ALLOWED_SOURCES (default
     allows all) and redeploying.
MSG
