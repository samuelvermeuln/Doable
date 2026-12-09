#!/usr/bin/env bash
# Tests for setup-tunnel.sh using stub binaries (no network, no root, no real
# cloudflared). Run:  bash deployment/cloudflare-tunnel-agent/test_setup_tunnel.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/setup-tunnel.sh"
PASS=0
FAIL=0
TID="11111111-2222-3333-4444-555555555555"

ok() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; }
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

new_env() {
  W="$(mktemp -d)"
  STATE="$W/state"; BIN="$W/bin"; mkdir -p "$STATE" "$BIN" "$W/etc" "$W/home"
  : > "$STATE/calls"

  cat > "$BIN/id" <<'EOF'
#!/usr/bin/env bash
echo 0
EOF
  cat > "$BIN/cloudflared" <<EOF
#!/usr/bin/env bash
echo "cloudflared \$*" >> "$STATE/calls"
args=" \$* "
case "\$args" in
  *" --version "*) echo "cloudflared version 2026.12.0 (stub)"; exit 0 ;;
  *" ingress validate "*)
     f=""; prev=""; for a in "\$@"; do [ "\$prev" = "--config" ] && f="\$a"; prev="\$a"; done
     [ -f "\$f" ] && grep -q "ingress:" "\$f" && ! grep -q BROKEN "\$f"; exit \$? ;;
  *" tunnel login "*|*" tunnel login") mkdir -p "$W/home/.cloudflared"; : > "$W/home/.cloudflared/cert.pem"
     echo "Please open: https://dash.cloudflare.com/argotunnel?stub"; exit 0 ;;
  *" tunnel list "*)
     if [ -f "$STATE/tunnel_id" ]; then
       echo '[{"id":"'"\$(cat "$STATE/tunnel_id")"'","name":"doable","deleted_at":"0001-01-01T00:00:00Z"}]'
     else echo '[]'; fi; exit 0 ;;
  *" tunnel create "*)
     echo "$TID" > "$STATE/tunnel_id"
     [ -n "\${STUB_NO_CREDS:-}" ] || { mkdir -p "$W/home/.cloudflared"; echo '{"secret":"x"}' > "$W/home/.cloudflared/$TID.json"; }
     exit 0 ;;
  *" route dns "*)
     if [ -n "\${STUB_DNS_EXISTS:-}" ]; then echo "Failed to add route: record already exists" >&2; exit 1; fi
     echo "Added CNAME doable.example.com which will route to this tunnel"; exit 0 ;;
  *" service install "*|*" service install") : > "$STATE/unit"; exit 0 ;;
esac
exit 0
EOF
  cat > "$BIN/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$STATE/calls"
case "\$1" in
  cat) [ -f "$STATE/unit" ] ;;
  list-units) exit 0 ;;
  is-active) [ -f "$STATE/active" ] ;;
  start|restart) : > "$STATE/active"; exit 0 ;;
  *) exit 0 ;;
esac
EOF
  cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
echo '{"status":200,"readyConnections":4}'
EOF
  chmod +x "$BIN"/*
}

run() { # args...; env: STUB_* passthrough
  ( export PATH="$BIN:$PATH" HOME="$W/home" CF_ETC="$W/etc" CF_HOME_DIR="$W/home/.cloudflared"
    bash "$SCRIPT" "$@" ) > "$W/out" 2>&1
  RC=$?
}
calls() { cat "$STATE/calls"; }
cnt() { grep -c -- "$1" "$STATE/calls" || true; }

echo "fresh host: logs in, creates tunnel, config, DNS, service"
new_env
run --hostname doable.example.com
expect "exit 0" '[ $RC -eq 0 ]'
expect "login ran once" '[ "$(cnt "tunnel login")" -eq 1 ]'
expect "login URL is shown to the operator" 'grep -q "argotunnel" "$W/out"'
expect "tunnel created once" '[ "$(cnt "tunnel create")" -eq 1 ]'
expect "config written with hostname + catch-all" 'grep -q "hostname: doable.example.com" "$W/etc/config.yml" && grep -q "http_status:404" "$W/etc/config.yml"'
expect "origin server name is set" 'grep -q "originServerName: doable.example.com" "$W/etc/config.yml"'
# NTFS (Git Bash) cannot represent 0600; check the mode only on a real POSIX filesystem.
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) POSIX=0 ;; *) POSIX=1 ;; esac
expect "credentials copied to /etc" '[ -f "$W/etc/$TID.json" ]'
[ "$POSIX" -eq 0 ] || expect "credentials are 0600" '[ "$(stat -c %a "$W/etc/$TID.json")" = "600" ]'
[ "$POSIX" -eq 0 ] || expect "config is world-readable (agent can read it)" '[ "$(stat -c %a "$W/etc/config.yml")" = "644" ]'
expect "DNS routed once" '[ "$(cnt "route dns")" -eq 1 ]'
expect "service installed" '[ "$(cnt "service install")" -eq 1 ]'
expect "reports connected" 'grep -q "connected to Cloudflare" "$W/out"'
expect "DNS overwrite is never requested" '! calls | grep -qi "overwrite"'
expect "credentials JSON content never printed" '! grep -q secret "$W/out"'

echo "second run: idempotent, nothing is redone"
: > "$STATE/calls"
run --hostname doable.example.com
expect "exit 0" '[ $RC -eq 0 ]'
expect "no login" '[ "$(cnt "tunnel login")" -eq 0 ]'
expect "no create" '[ "$(cnt "tunnel create")" -eq 0 ]'
expect "no DNS call" '[ "$(cnt "route dns")" -eq 0 ]'
expect "no second service install" '[ "$(cnt "service install")" -eq 0 ]'

echo "host that already works (reference environment): config untouched"
new_env
cat > "$W/etc/config.yml" <<'EOF'
tunnel: 00252c27-b983-474a-b990-52236964e478
credentials-file: /etc/cloudflared/00252c27-b983-474a-b990-52236964e478.json
ingress:
  - hostname: doable.example.com
    service: https://127.0.0.1:443
  - service: http_status:404
EOF
cp "$W/etc/config.yml" "$W/config.before"
: > "$STATE/unit"; : > "$STATE/active"
run --hostname doable.example.com
expect "exit 0" '[ $RC -eq 0 ]'
expect "config byte-for-byte unchanged" 'cmp -s "$W/etc/config.yml" "$W/config.before"'
expect "no login / create / DNS" '[ "$(cnt "tunnel login")$(cnt "tunnel create")$(cnt "route dns")" = "000" ]'
expect "service not restarted when nothing changed" '[ "$(cnt "systemctl restart")" -eq 0 ]'

echo "existing config without the hostname: never edited, operator told what to add"
new_env
cat > "$W/etc/config.yml" <<'EOF'
tunnel: aaaa
ingress:
  - hostname: other.example.com
    service: http://x
  - service: http_status:404
EOF
cp "$W/etc/config.yml" "$W/config.before"
: > "$STATE/unit"; : > "$STATE/active"
run --hostname doable.example.com
expect "config unchanged" 'cmp -s "$W/etc/config.yml" "$W/config.before"'
expect "tells the operator the rule to add" 'grep -q "hostname: doable.example.com" "$W/out"'

echo "invalid existing config: stops, changes nothing"
new_env
printf 'BROKEN\ningress:\n' > "$W/etc/config.yml"
cp "$W/etc/config.yml" "$W/config.before"
run --hostname doable.example.com
expect "non-zero exit" '[ $RC -ne 0 ]'
expect "config unchanged" 'cmp -s "$W/etc/config.yml" "$W/config.before"'
expect "nothing created" '[ "$(cnt "tunnel create")$(cnt "route dns")" = "00" ]'

echo "tunnel exists remotely but credentials are not on this host: never recreates it"
new_env
echo "$TID" > "$STATE/tunnel_id"
mkdir -p "$W/home/.cloudflared"; : > "$W/home/.cloudflared/cert.pem"
run --hostname doable.example.com
expect "non-zero exit" '[ $RC -ne 0 ]'
expect "no create" '[ "$(cnt "tunnel create")" -eq 0 ]'
expect "no config written" '[ ! -f "$W/etc/config.yml" ]'
expect "explains the options" 'grep -q "will not delete or recreate" "$W/out"'

echo "DNS record already exists: not overwritten, not fatal"
new_env
STUB_DNS_EXISTS=1 run --hostname doable.example.com
expect "exit 0" '[ $RC -eq 0 ]'
expect "says it was left alone" 'grep -q "never overwrites DNS" "$W/out"'
expect "gives the CNAME target" 'grep -q "$TID.cfargotunnel.com" "$W/out"'
expect "no overwrite flag used" '! calls | grep -qi "overwrite"'

echo "input validation"
new_env
run --hostname 'bad host;rm -rf /'
expect "rejects a malicious hostname" '[ $RC -ne 0 ] && [ "$(cnt "tunnel")" = "0" ] || [ $RC -ne 0 ]'
run --hostname doable.example.com --origin 'https://x; reboot'
expect "rejects a malicious origin" '[ $RC -ne 0 ]'

echo "static guards"
expect "script never mentions overwriting DNS" '! grep -qi "overwrite-dns" "$SCRIPT"'
expect "script never deletes tunnels or DNS" '! grep -Eq "tunnel (delete|cleanup)|rm -rf" "$SCRIPT"'
expect "script does not read the credentials JSON" '! grep -Eq "cat .*\\.json|<.*\\.json" "$SCRIPT"'

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]
