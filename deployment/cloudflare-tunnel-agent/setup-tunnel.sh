#!/usr/bin/env bash
# Sets up Cloudflare Tunnel on THIS host, only as far as is still missing.
# Called by install.sh (skip with --skip-tunnel); can also be run on its own:
#
#   sudo ./setup-tunnel.sh --hostname doable.example.com [--origin https://127.0.0.1:443]
#
# Idempotent and non-destructive. In order, each step runs only if needed:
#   1. install cloudflared            (official apt repo, or the release binary)
#   2. cloudflared tunnel login       (prints the URL to open in ANY browser; waits for you)
#   3. create the tunnel              (reuses an existing one with the same name; never deletes)
#   4. write /etc/cloudflared/config.yml   (ONLY if it does not exist; never edits an existing one)
#   5. route DNS for the hostname     (never overwrites an existing record: if it exists it is left alone)
#   6. install/enable the cloudflared systemd service and wait for a live connection
#
# Test hooks (not needed in production): CF_ETC, CF_HOME_DIR.
set -euo pipefail

HOSTNAME_ARG="${DOABLE_HOSTNAME:-}"
ORIGIN="https://127.0.0.1:443"
TUNNEL_NAME="doable"
CF_ETC="${CF_ETC:-/etc/cloudflared}"
CF_HOME_DIR="${CF_HOME_DIR:-${HOME:-/root}/.cloudflared}"
SKIP_INSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) HOSTNAME_ARG="${2:?--hostname needs a domain}"; shift 2 ;;
    --origin) ORIGIN="${2:?--origin needs a URL}"; shift 2 ;;
    --tunnel-name) TUNNEL_NAME="${2:?--tunnel-name needs a name}"; shift 2 ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
PY="$(command -v python3 || command -v python || true)"
[ -n "$PY" ] || { echo "python3 is required" >&2; exit 1; }

say() { printf '\n[%s] %s\n' "$1" "$2"; }
note() { printf '    %s\n' "$*"; }

valid_host() { printf '%s' "$1" | grep -Eq '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$'; }
valid_name() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$'; }
valid_origin() { printf '%s' "$1" | grep -Eq '^https?://[A-Za-z0-9._-]+(:[0-9]{1,5})?$'; }

valid_name "$TUNNEL_NAME" || { echo "invalid --tunnel-name" >&2; exit 2; }
valid_origin "$ORIGIN" || { echo "invalid --origin (expected http(s)://host[:port])" >&2; exit 2; }

CFG="$CF_ETC/config.yml"

# ── 1. cloudflared ────────────────────────────────────────────────────────
say "1/6" "cloudflared"
find_cf() { command -v cloudflared 2>/dev/null || { [ -x /usr/local/bin/cloudflared ] && echo /usr/local/bin/cloudflared; } || true; }
CF="$(find_cf)"
if [ -n "$CF" ]; then
  note "already installed: $CF ($("$CF" --version 2>/dev/null | head -n1))"
elif [ "$SKIP_INSTALL" -eq 1 ]; then
  echo "cloudflared is not installed and --skip-install was given" >&2; exit 1
else
  note "not installed; installing"
  command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
  if command -v apt-get >/dev/null 2>&1; then
    # Cloudflare's documented apt repository (signed).
    mkdir -p --mode=0755 /usr/share/keyrings
    curl -fsSL --proto '=https' --tlsv1.2 https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
      > /etc/apt/sources.list.d/cloudflared.list
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared
  else
    case "$(uname -m)" in
      x86_64|amd64) ARCH=amd64 ;;
      aarch64|arm64) ARCH=arm64 ;;
      *) echo "unsupported CPU $(uname -m); install cloudflared manually" >&2; exit 1 ;;
    esac
    curl -fsSL --proto '=https' --tlsv1.2 \
      "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$ARCH" \
      -o /usr/local/bin/cloudflared
    chmod 0755 /usr/local/bin/cloudflared
  fi
  CF="$(find_cf)"
  [ -n "$CF" ] || { echo "cloudflared install failed" >&2; exit 1; }
  note "installed: $CF ($("$CF" --version 2>/dev/null | head -n1))"
fi

# ── Is there already a usable tunnel for this host? Then do nothing but the service. ──
CONFIG_NEW=0
TID=""
if [ -f "$CFG" ]; then
  if "$CF" --config "$CFG" tunnel ingress validate >/dev/null 2>&1; then
    note "existing $CFG is valid; it is left untouched"
    if [ -n "$HOSTNAME_ARG" ] && ! grep -Eqi "hostname:[[:space:]]*['\"]?${HOSTNAME_ARG//./\\.}['\"]?[[:space:]]*$" "$CFG"; then
      note "NOTE: $HOSTNAME_ARG is not in its ingress rules. Add it yourself (this script never edits an existing config):"
      note "  - hostname: $HOSTNAME_ARG"
      note "    service: $ORIGIN"
    fi
    SKIP_CREATE=1
  else
    echo "existing $CFG is NOT valid. Fix it (cloudflared --config $CFG tunnel ingress validate) and re-run; nothing was changed." >&2
    exit 1
  fi
else
  SKIP_CREATE=0
fi

if [ "$SKIP_CREATE" -eq 0 ]; then
  # Hostname is needed to create a config.
  if [ -z "$HOSTNAME_ARG" ] && [ -r /dev/tty ]; then
    printf 'Public domain for Doable (e.g. doable.example.com): ' > /dev/tty
    read -r HOSTNAME_ARG < /dev/tty || true
  fi
  HOSTNAME_ARG="$(printf '%s' "$HOSTNAME_ARG" | tr 'A-Z' 'a-z')"
  valid_host "$HOSTNAME_ARG" || { echo "a valid --hostname is required to create the tunnel config" >&2; exit 2; }

  # ── 2. login ──
  say "2/6" "Cloudflare login"
  if [ -f "$CF_HOME_DIR/cert.pem" ] || [ -f "$CF_ETC/cert.pem" ]; then
    note "already authorised (cert.pem present)"
  else
    note "Open the URL printed below in ANY browser, pick the zone for $HOSTNAME_ARG and authorise."
    note "This script continues by itself as soon as you do (waiting up to 15 min)."
    echo
    mkdir -p "$CF_HOME_DIR"
    timeout 900 "$CF" tunnel login || true
    [ -f "$CF_HOME_DIR/cert.pem" ] || { echo "login did not complete; re-run to try again (nothing else was changed)." >&2; exit 1; }
    note "authorised"
  fi
  CERT="$CF_HOME_DIR/cert.pem"; [ -f "$CERT" ] || CERT="$CF_ETC/cert.pem"

  # ── 3. tunnel ──
  say "3/6" "Tunnel '$TUNNEL_NAME'"
  list_id() {
    "$CF" --origincert "$CERT" tunnel list --output json 2>/dev/null | "$PY" -c '
import json, sys
name = sys.argv[1]
try:
    data = json.load(sys.stdin) or []
except Exception:
    data = []
for t in data:
    # cloudflared reports a live tunnel with deleted_at "0001-01-01T00:00:00Z" (or absent/null).
    deleted = str(t.get("deleted_at") or "")
    if t.get("name") == name and (deleted == "" or deleted.startswith("0001")):
        print(t["id"]); break
' "$TUNNEL_NAME"
  }
  TID="$(list_id || true)"
  if [ -n "$TID" ]; then
    note "tunnel already exists ($TID); reusing it"
  else
    "$CF" --origincert "$CERT" tunnel create "$TUNNEL_NAME"
    TID="$(list_id || true)"
    [ -n "$TID" ] || { echo "could not read the new tunnel id" >&2; exit 1; }
    note "created $TID"
  fi
  install -d -m 0755 "$CF_ETC"
  if [ ! -f "$CF_ETC/$TID.json" ]; then
    if [ -f "$CF_HOME_DIR/$TID.json" ]; then
      install -m 0600 "$CF_HOME_DIR/$TID.json" "$CF_ETC/$TID.json"
    else
      echo "tunnel $TID exists but its credentials file is not on this host." >&2
      echo "This script will not delete or recreate a tunnel. Either copy $TID.json to $CF_ETC/," >&2
      echo "or use a different name:  --tunnel-name <new-name>" >&2
      exit 1
    fi
  fi

  # ── 4. config.yml (never overwrite) ──
  say "4/6" "config.yml"
  if ( set -o noclobber; cat > "$CFG" <<YML
tunnel: $TID
credentials-file: $CF_ETC/$TID.json

ingress:
  - hostname: $HOSTNAME_ARG
    service: $ORIGIN
    originRequest:
      originServerName: $HOSTNAME_ARG
  - service: http_status:404
YML
  ) 2>/dev/null; then
    chmod 0644 "$CFG"
    CONFIG_NEW=1
    note "wrote $CFG"
  else
    note "$CFG already exists; left untouched"
  fi
  "$CF" --config "$CFG" tunnel ingress validate >/dev/null 2>&1 && note "config validated" || {
    echo "the generated config did not validate: $CFG" >&2; exit 1; }

  # ── 5. DNS (never overwrite) ──
  say "5/6" "DNS $HOSTNAME_ARG"
  if OUT="$("$CF" --origincert "$CERT" tunnel route dns "$TID" "$HOSTNAME_ARG" 2>&1)"; then
    note "${OUT##*$'\n'}"
  else
    note "DNS record was NOT changed. Cloudflare said: ${OUT##*$'\n'}"
    note "If a record for $HOSTNAME_ARG already exists, it was left alone (this script never overwrites DNS)."
    note "Point it at this tunnel yourself in the Cloudflare dashboard: CNAME $HOSTNAME_ARG -> $TID.cfargotunnel.com"
  fi
else
  say "2/6" "login / tunnel / config / DNS"
  note "skipped: a valid config already exists"
fi

# ── 6. service ──
say "6/6" "cloudflared service"
if systemctl cat cloudflared.service >/dev/null 2>&1; then
  note "unit cloudflared.service exists"
else
  # Another unit may already run cloudflared under a different name: do not create a second one.
  OTHER="$(systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null | awk '{print $1}' | grep -i cloudflared | head -n1 || true)"
  if [ -n "$OTHER" ]; then
    note "found unit $OTHER running cloudflared; not creating another"
  else
    "$CF" service install
    note "service installed"
  fi
fi
UNIT="${OTHER:-cloudflared.service}"
systemctl enable "$UNIT" >/dev/null 2>&1 || true
if systemctl is-active --quiet "$UNIT"; then
  [ "$CONFIG_NEW" -eq 1 ] && systemctl restart "$UNIT"
else
  systemctl start "$UNIT" || true
fi

printf '    waiting for a live connection'
CONNECTED=0
for _ in $(seq 1 30); do
  for p in 20241 20242 20243 20244 20245; do
    R="$(curl -fsS --max-time 2 "http://127.0.0.1:$p/ready" 2>/dev/null || true)"
    if printf '%s' "$R" | grep -Eq '"readyConnections"[[:space:]]*:[[:space:]]*[1-9]'; then CONNECTED=1; break 2; fi
  done
  printf '.'
  sleep 1
done
echo
if [ "$CONNECTED" -eq 1 ]; then
  note "connected to Cloudflare"
else
  note "not connected yet. Check:  journalctl -u ${UNIT%.service} -n 50 --no-pager"
fi
exit 0
