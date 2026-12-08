#!/usr/bin/env bash
# Doable — verify that the origin is NOT reachable directly (only via Cloudflare).
#
# READ-ONLY: sends a few HTTP(S) requests, changes nothing.
#
# Run it from a machine OUTSIDE the server (your laptop). Running it on the
# server itself proves little: local traffic takes a different network path.
#
#   ./verify-origin.sh --domain doable.example.com --public-ip 203.0.113.10 \
#                      [--other-domain other-app.example.com] [--no-tunnel-check]
#
# Checks
#   1. Through Cloudflare (normal DNS)             -> must answer (2xx/3xx)
#   2. Straight to the server IP :443 with Host    -> must be BLOCKED
#   3. Straight to the server IP :80  with Host    -> must be BLOCKED
#   4. --other-domain, straight to the IP          -> must NOT be blocked by us
#      (proves the protection is per-router and other Dokploy apps still work)
#
# "Blocked" = HTTP 403/404/421, or the connection is refused / times out.
set -uo pipefail

DOMAIN="" IP="" OTHER="" TUNNEL_CHECK=1
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --public-ip) IP="${2:-}"; shift 2 ;;
    --other-domain) OTHER="${2:-}"; shift 2 ;;
    --no-tunnel-check) TUNNEL_CHECK=0; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "--domain is required (hostname only)" >&2; exit 2; }
[[ "$IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "--public-ip is required (the server's public IPv4)" >&2; exit 2; }
[ -z "$OTHER" ] || [[ "$OTHER" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "bad --other-domain" >&2; exit 2; }
command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }

FAIL=0
code() { curl -sk -o /dev/null -m 8 -w '%{http_code}' "$@" 2>/dev/null || true; }
pass() { printf '  PASS  %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; FAIL=1; }
blocked() { case "$1" in 000|403|404|421) return 0 ;; *) return 1 ;; esac; }

if [ "$TUNNEL_CHECK" = 1 ]; then
  echo "[1] via Cloudflare: https://$DOMAIN/"
  c="$(code "https://$DOMAIN/")"
  case "$c" in
    2??|3??) pass "answered HTTP $c" ;;
    *) fail "expected the site to answer, got HTTP ${c:-000} (is the tunnel up and the allow-list correct?)" ;;
  esac
fi

echo "[2] direct to $IP:443 with Host: $DOMAIN"
c="$(code --resolve "$DOMAIN:443:$IP" "https://$DOMAIN/")"
if blocked "$c"; then pass "blocked (HTTP $c)"; else fail "ORIGIN EXPOSED — answered HTTP $c bypassing Cloudflare"; fi

echo "[3] direct to $IP:80 with Host: $DOMAIN"
c="$(code -H "Host: $DOMAIN" "http://$IP/")"
if blocked "$c"; then pass "blocked (HTTP $c)"; else fail "ORIGIN EXPOSED on :80 — answered HTTP $c"; fi

if [ -n "$OTHER" ]; then
  echo "[4] other app on the same server: $OTHER (must still work)"
  c="$(code --resolve "$OTHER:443:$IP" "https://$OTHER/")"
  case "$c" in
    000|403) fail "other domain looks blocked (HTTP $c) — protection must be per-router only" ;;
    *) pass "other domain unaffected (HTTP $c)" ;;
  esac
fi

echo
if [ "$FAIL" = 0 ]; then echo "RESULT: origin protected."; else echo "RESULT: problems found (see FAIL above)."; fi
exit "$FAIL"
