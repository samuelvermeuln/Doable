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
        systemctl show *.service --property=Id,ActiveState,ExecStart
        systemctl list-unit-files --type=service
        cloudflared --version
    plus read-only looks at /proc/<pid>/{cmdline,cgroup} to find the daemon
    when it is not run by the unit we expected (auto-discovery)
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
OWN_UNIT = "doable-tunnel-agent"
DEFAULT_UNIT = "cloudflared"
METRICS_PORTS = range(20241, 20246)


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


def _parse_show(out: str) -> List[Dict[str, str]]:
    """`systemctl show` prints blank-line separated KEY=VALUE blocks."""
    blocks: List[Dict[str, str]] = []
    cur: Dict[str, str] = {}
    for line in out.splitlines():
        if not line.strip():
            if cur:
                blocks.append(cur)
                cur = {}
            continue
        k, _, v = line.partition("=")
        cur[k] = v
    if cur:
        blocks.append(cur)
    return blocks


def discover_units(run: Runner) -> List[Dict[str, object]]:
    """Find systemd units that run cloudflared, whatever they are called."""
    found: Dict[str, Dict[str, object]] = {}
    code, out = run(["systemctl", "show", "*.service", "--no-pager",
                     "--property=Id,ActiveState,ExecStart"])
    if code == 0:
        for b in _parse_show(out[:2_000_000]):
            uid = b.get("Id", "")
            name = uid[:-8] if uid.endswith(".service") else uid
            if not UNIT_RE.match(name) or name == OWN_UNIT:
                continue
            if "cloudflared" in b.get("ExecStart", "") or "cloudflared" in name.lower():
                found[name] = {"active": b.get("ActiveState") == "active",
                               "state": b.get("ActiveState", "unknown")}
    # Stopped units may not be loaded, so `show` can miss them: check unit files too.
    code, out = run(["systemctl", "list-unit-files", "--type=service", "--no-legend", "--no-pager"])
    if code == 0:
        for line in out[:2_000_000].splitlines():
            uid = line.split(None, 1)[0] if line.strip() else ""
            name = uid[:-8] if uid.endswith(".service") else uid
            if name and name != OWN_UNIT and UNIT_RE.match(name) and "cloudflare" in name.lower() \
                    and name not in found:
                c, o = run(["systemctl", "is-active", name])
                found[name] = {"active": c == 0 and o.strip() == "active",
                               "state": o.strip() or "unknown"}
    return [dict(v, name=n) for n, v in found.items()]


def find_processes(proc_dir: str = "/proc") -> List[Dict[str, object]]:
    """cloudflared tunnel processes visible on this host (read-only /proc)."""
    out: List[Dict[str, object]] = []
    try:
        entries = os.listdir(proc_dir)
    except OSError:
        return out
    for pid in entries[:30000]:
        if not pid.isdigit():
            continue
        try:
            with open("%s/%s/cmdline" % (proc_dir, pid), "rb") as f:
                argv = f.read(8192).decode("utf-8", "replace").split("\0")
        except OSError:
            continue
        if not argv or os.path.basename(argv[0]) != "cloudflared" or "tunnel" not in argv:
            continue
        unit = None
        try:
            with open("%s/%s/cgroup" % (proc_dir, pid), "r", encoding="utf-8") as f:
                m = re.search(r"/([A-Za-z0-9_.@-]+)\.service\b", f.read(4096))
            unit = m.group(1) if m else None
        except OSError:
            pass
        out.append({"pid": int(pid), "unit": unit})
        if len(out) >= 10:
            break
    return out


def resolve_service(preferred: str, run: Runner,
                    procs: Callable[[], List[Dict[str, object]]]) -> Dict[str, object]:
    """Work out how cloudflared is run on this host, without being told.

    Order: the configured/default unit -> any unit that executes cloudflared ->
    a bare cloudflared process. The answer says what was tried so the wizard
    can show it instead of the operator hunting through logs.
    """
    pref = preferred if preferred and preferred not in ("auto", OWN_UNIT) and UNIT_RE.match(preferred) \
        else DEFAULT_UNIT
    tried: List[str] = [pref]

    def unit_state(name: str) -> Tuple[bool, str, Optional[bool]]:
        code, out = run(["systemctl", "is-active", name])
        state = out.strip() or ("unknown" if code is None else "inactive")
        code2, out2 = run(["systemctl", "is-enabled", name])
        enabled = (out2.strip() == "enabled") if code2 is not None else None
        return code == 0 and state == "active", state, enabled

    active, state, enabled = unit_state(pref)
    if active:
        return {"name": pref, "active": True, "enabled": enabled, "state": state,
                "via": "systemd", "discovered": False, "tried": tried}

    cands = discover_units(run)
    cands.sort(key=lambda c: (not c["active"], c["name"] != pref))
    for c in cands:
        if c["name"] not in tried:
            tried.append(str(c["name"]))
    best = cands[0] if cands else None
    if best and best["active"]:
        _, _, en = unit_state(str(best["name"]))
        return {"name": best["name"], "active": True, "enabled": en, "state": "active",
                "via": "systemd", "discovered": True, "tried": tried}

    ps = procs()
    if ps:
        unit = ps[0].get("unit")
        return {"name": unit or "process %s" % ps[0]["pid"], "active": True, "enabled": None,
                "state": "running" if unit else "running outside systemd",
                "via": "process", "discovered": True, "tried": tried}

    if best:
        return {"name": best["name"], "active": False, "enabled": None, "state": str(best["state"]),
                "via": None, "discovered": True, "tried": tried}
    return {"name": pref, "active": False, "enabled": enabled, "state": state,
            "via": None, "discovered": False, "tried": tried}


def collect_status(
    config_path: str,
    service: str,
    run: Runner = default_runner,
    http_ready: Callable[[str], Optional[int]] = default_http_ready,
    which: Callable[[], Optional[str]] = find_binary,
    read_text: Callable[[str], Optional[str]] = None,  # type: ignore[assignment]
    isfile: Callable[[str], bool] = os.path.isfile,
    procs: Callable[[], List[Dict[str, object]]] = None,  # type: ignore[assignment]
) -> Dict[str, object]:
    if procs is None:
        procs = find_processes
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

    svc = resolve_service(service, run, procs)

    # The daemon's own /ready answers even when we could not identify the unit
    # (other unit name, started by hand, systemd not visible from the sandbox).
    ready = None
    checked = False
    candidates = []
    if isinstance(metrics, str) and re.match(r"^[A-Za-z0-9_.\-]+:\d{1,5}$", metrics):
        candidates.append("http://" + metrics)
    candidates += ["http://127.0.0.1:%d" % p for p in METRICS_PORTS]
    for origin in candidates:
        n = http_ready(origin)
        if n is not None:
            ready, checked = n, True
            break
    if checked and not svc["active"]:
        svc["active"], svc["via"] = True, "metrics"
        svc["state"] = "running (found through its metrics endpoint)"

    return {
        "version": CONTRACT_VERSION,
        "binary": {"installed": bool(bin_path), "path": bin_path, "version": version},
        "config": cfg,
        "service": svc,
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
    ap.add_argument("--service", default=os.environ.get("CLOUDFLARED_SERVICE", "auto"))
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
