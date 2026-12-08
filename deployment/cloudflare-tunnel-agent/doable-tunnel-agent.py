#!/usr/bin/env python3
"""
Doable Cloudflare Tunnel status agent — READ-ONLY, runs on the HOST.

Why it exists
-------------
When Doable runs in Docker/Dokploy but `cloudflared` is installed directly on
the VPS, the API container cannot see the host's binary, config.yml or systemd.
This agent answers one question for it — "what is the state of the tunnel on
this host?" — through a deliberately tiny interface:

  * ONE endpoint:  GET /v1/status   (everything else is 404/405)
  * bearer-token authenticated (constant-time compare, token >= 32 chars)
  * NO command execution surface: it runs only these fixed argv, never a shell
    and never anything derived from the request:
        systemctl is-active|is-enabled <unit>
        cloudflared --version
  * it NEVER reads or returns the tunnel credentials JSON or cert.pem — it only
    stat()s the path declared in `credentials-file:` to say "present: yes/no"
  * it listens on a single interface (default: the docker bridge gateway), not
    on 0.0.0.0, so it is not reachable from the internet

Standard library only (Python 3.8+). See docs/CLOUDFLARE_TUNNEL.md.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Dict, List, Optional, Tuple

CONTRACT_VERSION = 1
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
UNIT_RE = re.compile(r"^[A-Za-z0-9_.@-]{1,64}$")
FALLBACK_BIN_DIRS = ("/usr/local/bin", "/usr/bin", "/bin", "/opt/cloudflared")
MIN_TOKEN_LEN = 32


# ─── config.yml (subset parser — mirrors services/api/.../parse-config.ts) ───

def _strip_comment(line: str) -> str:
    m = re.search(r"(^|\s)#", line)
    return line[: m.start()] if m else line


def _unquote(v: str) -> str:
    s = v.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    return s


def parse_config(text: str) -> Dict[str, object]:
    out: Dict[str, object] = {
        "tunnel": None, "tunnel_id": None, "credentials_file": None,
        "metrics": None, "hostnames": [], "errors": [],
    }
    rules: List[Dict[str, str]] = []
    in_ingress = False
    cur: Optional[Dict[str, str]] = None

    for raw in text.replace("\r", "").split("\n"):
        line = _strip_comment(raw)
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        body = line.strip()
        if indent == 0 and not body.startswith("- "):
            in_ingress = False
            cur = None
            m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", body)
            if not m:
                continue
            key, val = m.group(1), _unquote(m.group(2))
            if key == "ingress":
                in_ingress = True
            elif key == "tunnel":
                out["tunnel"] = val or None
            elif key == "credentials-file":
                out["credentials_file"] = val or None
            elif key == "metrics":
                out["metrics"] = val or None
            continue
        if not in_ingress:
            continue
        kv = body
        if body.startswith("- "):
            cur = {}
            rules.append(cur)
            kv = body[2:].strip()
        if cur is None:
            continue
        m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", kv)
        if m and m.group(1) in ("hostname", "path", "service"):
            cur[m.group(1)] = _unquote(m.group(2))

    errors: List[str] = out["errors"]  # type: ignore[assignment]
    hostnames = []
    for r in rules:
        h = r.get("hostname")
        if h and h.lower() not in hostnames:
            hostnames.append(h.lower())
    out["hostnames"] = hostnames
    tunnel = out["tunnel"]
    if isinstance(tunnel, str) and UUID_RE.match(tunnel):
        out["tunnel_id"] = tunnel.lower()

    if not tunnel:
        errors.append("`tunnel:` is not set")
    if not out["credentials_file"]:
        errors.append("`credentials-file:` is not set")
    if not rules:
        errors.append("`ingress:` has no rules")
    else:
        last = rules[-1]
        if last.get("hostname") or last.get("path"):
            errors.append("the last ingress rule must be a catch-all (no hostname/path)")
        if any("service" not in r for r in rules):
            errors.append("every ingress rule needs a `service:`")
    return out


# ─── probes (injectable for tests) ──────────────────────────────────────────

Runner = Callable[[List[str]], Tuple[Optional[int], str]]


def default_runner(argv: List[str]) -> Tuple[Optional[int], str]:
    """Run a FIXED argv (no shell). Returns (returncode|None, stdout)."""
    try:
        p = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=3, check=False)
        return p.returncode, p.stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        return None, ""


def default_http_ready(origin: str) -> Optional[int]:
    """Return readyConnections from the daemon's own /ready, or None."""
    req = urllib.request.Request(origin + "/ready", headers={"accept": "application/json"})
    try:
        try:
            resp = urllib.request.urlopen(req, timeout=1.0)  # noqa: S310 (loopback only)
            body = resp.read(65536)
        except urllib.error.HTTPError as e:  # 503 = up, no ready connections
            if e.code != 503:
                return None
            body = e.read(65536)
        n = json.loads(body.decode("utf-8", "replace")).get("readyConnections")
        return n if isinstance(n, int) and n >= 0 else None
    except (OSError, ValueError):
        return None


def find_binary(name: str = "cloudflared") -> Optional[str]:
    found = shutil.which(name)
    if found:
        return found
    for d in FALLBACK_BIN_DIRS:
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def collect_status(
    config_path: str,
    service: str,
    run: Runner = default_runner,
    http_ready: Callable[[str], Optional[int]] = default_http_ready,
    which: Callable[[], Optional[str]] = find_binary,
    read_text: Callable[[str], Optional[str]] = None,  # type: ignore[assignment]
    isfile: Callable[[str], bool] = os.path.isfile,
) -> Dict[str, object]:
    if read_text is None:
        def read_text(path: str) -> Optional[str]:  # type: ignore[misc]
            try:
                with open(path, "r", encoding="utf-8") as f:
                    return f.read(256 * 1024)
            except FileNotFoundError:
                return None

    bin_path = which()
    version = None
    if bin_path:
        code, out = run([bin_path, "--version"])
        if code == 0:
            m = re.search(r"version\s+([0-9][^\s]*)", out)
            version = m.group(1) if m else None

    unreadable = False
    try:
        text = read_text(config_path)
    except OSError:
        text, unreadable = None, True
    cfg = {"exists": text is not None or unreadable, "valid": False, "errors": [], "tunnelId": None,
           "hostnames": [], "credentialsFilePresent": False}
    metrics = None
    if unreadable:
        cfg["errors"] = ["config.yml exists but is not readable by the agent user (check its permissions)"]
    if text is not None:
        parsed = parse_config(text)
        cfg["errors"] = parsed["errors"]
        cfg["valid"] = not parsed["errors"]
        cfg["tunnelId"] = parsed["tunnel_id"]
        cfg["hostnames"] = parsed["hostnames"]
        cred = parsed["credentials_file"]
        # stat only — the credentials file itself is never opened.
        cfg["credentialsFilePresent"] = bool(isinstance(cred, str) and isfile(cred))
        metrics = parsed["metrics"]

    active, enabled = False, None
    if UNIT_RE.match(service):
        code, out = run(["systemctl", "is-active", service])
        active = code == 0 and out.strip() == "active"
        code2, out2 = run(["systemctl", "is-enabled", service])
        if code2 is not None:
            enabled = out2.strip() == "enabled"

    ready = None
    checked = False
    if active:
        candidates = []
        if isinstance(metrics, str) and re.match(r"^[A-Za-z0-9_.\-]+:\d{1,5}$", metrics):
            candidates.append("http://" + metrics)
        candidates += ["http://127.0.0.1:%d" % p for p in range(20241, 20246)]
        for origin in candidates:
            n = http_ready(origin)
            if n is not None:
                ready, checked = n, True
                break

    return {
        "version": CONTRACT_VERSION,
        "binary": {"installed": bool(bin_path), "path": bin_path, "version": version},
        "config": cfg,
        "service": {"name": service, "active": active, "enabled": enabled},
        "connection": {"checked": checked, "readyConnections": ready},
    }


# ─── HTTP server ────────────────────────────────────────────────────────────

def make_handler(token: str, config_path: str, service: str,
                 collect: Callable[[str, str], Dict[str, object]] = collect_status):
    token_b = token.encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        server_version = "doable-tunnel-agent"
        sys_version = ""

        def _send(self, code: int, payload: Dict[str, object]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            if self.path.split("?", 1)[0] != "/v1/status":
                return self._send(404, {"error": "not found"})
            auth = self.headers.get("authorization", "")
            supplied = auth[7:].encode("utf-8") if auth.lower().startswith("bearer ") else b""
            if not hmac.compare_digest(supplied, token_b):
                time.sleep(0.2)  # blunt brute-force
                return self._send(401, {"error": "unauthorized"})
            try:
                self._send(200, collect(config_path, service))
            except Exception:  # never leak internals
                self._send(500, {"error": "internal error"})

        def _method_not_allowed(self) -> None:
            self._send(405, {"error": "method not allowed"})

        do_POST = do_PUT = do_DELETE = do_PATCH = _method_not_allowed  # noqa: N815

        def log_message(self, fmt: str, *args) -> None:  # no token / path logging
            sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args if args else fmt))

    return Handler


def load_token(args: argparse.Namespace) -> str:
    token_file = args.token_file
    if not token_file and os.environ.get("CREDENTIALS_DIRECTORY"):
        # systemd LoadCredential= (the shipped unit): token never sits in the env.
        cand = os.path.join(os.environ["CREDENTIALS_DIRECTORY"], "token")
        if os.path.isfile(cand):
            token_file = cand
    if token_file:
        with open(token_file, "r", encoding="utf-8") as f:
            return f.read().strip()
    return os.environ.get("DOABLE_TUNNEL_AGENT_TOKEN", "").strip()


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Doable Cloudflare Tunnel status agent (read-only)")
    ap.add_argument("--listen", default=os.environ.get("DOABLE_TUNNEL_AGENT_LISTEN", "172.17.0.1:9477"),
                    help="host:port to bind (default: docker bridge gateway)")
    ap.add_argument("--token-file", default=os.environ.get("DOABLE_TUNNEL_AGENT_TOKEN_FILE"),
                    help="file containing the bearer token (preferred over the env var)")
    ap.add_argument("--config", default=os.environ.get("CLOUDFLARED_CONFIG", "/etc/cloudflared/config.yml"))
    ap.add_argument("--service", default=os.environ.get("CLOUDFLARED_SERVICE", "cloudflared"))
    ap.add_argument("--allow-any-interface", action="store_true",
                    help="permit binding 0.0.0.0 / :: (not recommended)")
    args = ap.parse_args(argv)

    host, _, port_s = args.listen.rpartition(":")
    if not host or not port_s.isdigit() or not (1 <= int(port_s) <= 65535):
        print("error: --listen must be host:port", file=sys.stderr)
        return 2
    if host in ("0.0.0.0", "::", "[::]", "*") and not args.allow_any_interface:
        print("error: refusing to bind all interfaces; bind the docker bridge gateway "
              "(e.g. 172.17.0.1) or pass --allow-any-interface", file=sys.stderr)
        return 2
    if not UNIT_RE.match(args.service):
        print("error: invalid --service", file=sys.stderr)
        return 2
    try:
        token = load_token(args)
    except OSError as e:
        print("error: cannot read token file: %s" % e.strerror, file=sys.stderr)
        return 2
    if len(token) < MIN_TOKEN_LEN:
        print("error: token must be at least %d characters (openssl rand -hex 32)" % MIN_TOKEN_LEN,
              file=sys.stderr)
        return 2

    server = ThreadingHTTPServer((host.strip("[]"), int(port_s)),
                                 make_handler(token, args.config, args.service))
    print("doable-tunnel-agent listening on %s (GET /v1/status)" % args.listen, file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
