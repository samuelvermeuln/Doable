"""Tests for doable-tunnel-agent.py.  Run: python -m unittest -v test_agent  (from this dir)"""
import importlib.util
import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

_spec = importlib.util.spec_from_file_location(
    "agent", os.path.join(os.path.dirname(__file__), "doable-tunnel-agent.py"))
agent = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agent)

TUNNEL = "00252c27-b983-474a-b990-52236964e478"
GOOD_CFG = f"""
tunnel: {TUNNEL}
credentials-file: /etc/cloudflared/{TUNNEL}.json

ingress:
  - hostname: doable.holdingtech.com.br
    service: https://127.0.0.1:443
    originRequest:
      originServerName: doable.holdingtech.com.br
  - service: http_status:404
"""


def fake_runner(active=True, enabled=True, version_out="cloudflared version 2026.12.0 (built x)"):
    def run(argv):
        if argv[-1] == "--version":
            return 0, version_out
        if argv[:2] == ["systemctl", "is-active"]:
            return (0, "active\n") if active else (3, "inactive\n")
        if argv[:2] == ["systemctl", "is-enabled"]:
            return (0, "enabled\n") if enabled else (1, "disabled\n")
        raise AssertionError("unexpected argv: %r" % (argv,))
    return run


def collect(cfg_text=GOOD_CFG, binary="/usr/local/bin/cloudflared", active=True, ready=4, cred=True):
    return agent.collect_status(
        "/etc/cloudflared/config.yml", "cloudflared",
        run=fake_runner(active=active),
        http_ready=lambda origin: ready,
        which=lambda: binary,
        read_text=lambda p: cfg_text,
        isfile=lambda p: cred,
    )


class ParseConfig(unittest.TestCase):
    def test_reference_config_is_valid(self):
        p = agent.parse_config(GOOD_CFG)
        self.assertEqual(p["errors"], [])
        self.assertEqual(p["tunnel_id"], TUNNEL)
        self.assertEqual(p["hostnames"], ["doable.holdingtech.com.br"])

    def test_missing_catch_all(self):
        p = agent.parse_config(f"tunnel: {TUNNEL}\ncredentials-file: /x.json\ningress:\n  - hostname: a.b.c\n    service: http://x\n")
        self.assertTrue(any("catch-all" in e for e in p["errors"]))

    def test_empty_config(self):
        self.assertTrue(agent.parse_config("")["errors"])


class Collect(unittest.TestCase):
    def test_healthy(self):
        s = collect()
        self.assertTrue(s["binary"]["installed"])
        self.assertEqual(s["binary"]["version"], "2026.12.0")
        self.assertTrue(s["config"]["valid"])
        self.assertTrue(s["config"]["credentialsFilePresent"])
        self.assertTrue(s["service"]["active"])
        self.assertEqual(s["connection"], {"checked": True, "readyConnections": 4})

    def test_no_binary(self):
        self.assertFalse(collect(binary=None)["binary"]["installed"])

    def test_missing_config(self):
        s = collect(cfg_text=None)
        self.assertFalse(s["config"]["exists"])

    def test_invalid_config(self):
        s = collect(cfg_text="tunnel: x\n")
        self.assertTrue(s["config"]["exists"])
        self.assertFalse(s["config"]["valid"])

    def test_unreadable_config_is_not_reported_missing(self):
        def deny(path):
            raise PermissionError(13, "denied")
        s = agent.collect_status("/etc/cloudflared/config.yml", "cloudflared", run=fake_runner(),
                                 http_ready=lambda o: 1, which=lambda: "/usr/bin/cloudflared",
                                 read_text=deny, isfile=lambda p: False)
        self.assertTrue(s["config"]["exists"])
        self.assertFalse(s["config"]["valid"])
        self.assertIn("not readable", s["config"]["errors"][0])

    def test_service_stopped_skips_connection_probe(self):
        s = collect(active=False)
        self.assertFalse(s["service"]["active"])
        self.assertEqual(s["connection"], {"checked": False, "readyConnections": None})

    def test_connection_lost(self):
        self.assertEqual(collect(ready=0)["connection"]["readyConnections"], 0)

    def test_never_exposes_credentials(self):
        blob = json.dumps(collect())
        self.assertNotIn("/etc/cloudflared/%s.json" % TUNNEL, blob)
        self.assertNotIn("credentials-file", blob)


class Server(unittest.TestCase):
    TOKEN = "t" * 40

    @classmethod
    def setUpClass(cls):
        handler = agent.make_handler(cls.TOKEN, "/etc/cloudflared/config.yml", "cloudflared",
                                     collect=lambda c, s: collect())
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def req(self, path="/v1/status", method="GET", token=None):
        r = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path), method=method,
                                   data=b"" if method != "GET" else None)
        if token:
            r.add_header("authorization", "Bearer " + token)
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_ok_with_token(self):
        code, body = self.req(token=self.TOKEN)
        self.assertEqual(code, 200)
        self.assertEqual(body["version"], 1)

    def test_rejects_missing_and_wrong_token(self):
        self.assertEqual(self.req()[0], 401)
        self.assertEqual(self.req(token="x" * 40)[0], 401)

    def test_only_one_endpoint(self):
        self.assertEqual(self.req("/", token=self.TOKEN)[0], 404)
        self.assertEqual(self.req("/v1/exec", token=self.TOKEN)[0], 404)
        self.assertEqual(self.req("/v1/status", "POST", token=self.TOKEN)[0], 405)


class Main(unittest.TestCase):
    def test_refuses_short_token(self):
        os.environ["DOABLE_TUNNEL_AGENT_TOKEN"] = "short"
        try:
            self.assertEqual(agent.main(["--listen", "127.0.0.1:9477"]), 2)
        finally:
            del os.environ["DOABLE_TUNNEL_AGENT_TOKEN"]

    def test_refuses_all_interfaces(self):
        os.environ["DOABLE_TUNNEL_AGENT_TOKEN"] = "t" * 40
        try:
            self.assertEqual(agent.main(["--listen", "0.0.0.0:9477"]), 2)
        finally:
            del os.environ["DOABLE_TUNNEL_AGENT_TOKEN"]


if __name__ == "__main__":
    unittest.main()
