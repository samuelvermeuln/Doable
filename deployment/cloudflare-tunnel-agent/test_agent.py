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


def fake_runner(active=True, enabled=True, version_out="cloudflared version 2026.12.0 (built x)",
                units=None, unit_files=""):
    """`units` maps unit name -> ActiveState for the discovery calls; `active`
    answers is-active for the default `cloudflared` unit only."""
    units = units or {}

    def run(argv):
        if argv[-1] == "--version":
            return 0, version_out
        if argv[:2] == ["systemctl", "is-active"]:
            name = argv[2]
            if name == "cloudflared":
                return (0, "active\n") if active else (3, "inactive\n")
            st = units.get(name, "inactive")
            return (0, "active\n") if st == "active" else (3, st + "\n")
        if argv[:2] == ["systemctl", "is-enabled"]:
            return (0, "enabled\n") if enabled else (1, "disabled\n")
        if argv[:2] == ["systemctl", "show"]:
            blocks = []
            for n, st in units.items():
                blocks.append("Id=%s.service\nActiveState=%s\nExecStart={ path=/usr/local/bin/cloudflared ; "
                              "argv[]=/usr/local/bin/cloudflared tunnel run ; }\n" % (n, st))
            blocks.append("Id=ssh.service\nActiveState=active\nExecStart={ path=/usr/sbin/sshd ; }\n")
            return 0, "\n".join(blocks)
        if argv[:2] == ["systemctl", "list-unit-files"]:
            return 0, unit_files
        raise AssertionError("unexpected argv: %r" % (argv,))
    return run


def collect(cfg_text=GOOD_CFG, binary="/usr/local/bin/cloudflared", active=True, ready=4, cred=True,
            service="cloudflared", units=None, procs=None, unit_files=""):
    return agent.collect_status(
        "/etc/cloudflared/config.yml", service,
        run=fake_runner(active=active, units=units, unit_files=unit_files),
        procs=(lambda: procs or []),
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

    def test_service_stopped_and_nothing_answering(self):
        s = collect(active=False, ready=None)
        self.assertFalse(s["service"]["active"])
        self.assertEqual(s["service"]["state"], "inactive")
        self.assertEqual(s["connection"], {"checked": False, "readyConnections": None})

    # -- auto-discovery: the operator never has to know the unit name --
    def test_default_unit_is_reported_as_not_discovered(self):
        s = collect()
        self.assertEqual(s["service"]["via"], "systemd")
        self.assertFalse(s["service"]["discovered"])

    def test_discovers_unit_with_a_different_name(self):
        s = collect(active=False, units={"cloudflared-doable": "active"})
        self.assertTrue(s["service"]["active"])
        self.assertEqual(s["service"]["name"], "cloudflared-doable")
        self.assertTrue(s["service"]["discovered"])
        self.assertEqual(s["service"]["via"], "systemd")

    def test_wrong_configured_unit_name_does_not_break_discovery(self):
        s = collect(active=False, service="nonexistent", units={"my-tunnel": "active"})
        self.assertEqual(s["service"]["name"], "my-tunnel")

    def test_own_unit_name_is_never_used_as_the_tunnel(self):
        s = collect(active=False, service="doable-tunnel-agent",
                    units={"doable-tunnel-agent": "active"}, ready=None)
        self.assertFalse(s["service"]["active"])
        self.assertNotEqual(s["service"]["name"], "doable-tunnel-agent")

    def test_non_cloudflared_units_are_ignored(self):
        s = collect(active=False, ready=None)  # only ssh.service is active in the fake
        self.assertFalse(s["service"]["active"])

    def test_stopped_unit_found_in_unit_files(self):
        s = collect(active=False, ready=None, units={},
                    unit_files="cloudflared-old.service enabled enabled\nssh.service enabled enabled\n")
        self.assertFalse(s["service"]["active"])
        self.assertEqual(s["service"]["name"], "cloudflared-old")
        self.assertIn("cloudflared-old", s["service"]["tried"])

    def test_process_outside_systemd_is_detected(self):
        s = collect(active=False, ready=2, procs=[{"pid": 321, "unit": None}])
        self.assertTrue(s["service"]["active"])
        self.assertEqual(s["service"]["via"], "process")
        self.assertIn("outside systemd", s["service"]["state"])

    def test_running_daemon_found_through_metrics_when_nothing_else_is_visible(self):
        s = collect(active=False, ready=3)
        self.assertTrue(s["service"]["active"])
        self.assertEqual(s["service"]["via"], "metrics")
        self.assertEqual(s["connection"]["readyConnections"], 3)

    def test_find_processes_reads_proc_layout(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            for pid, argv, cg in (("10", "/usr/local/bin/cloudflared\0--no-autoupdate\0tunnel\0run\0",
                                   "0::/system.slice/tunnel-x.service\n"),
                                  ("11", "/usr/sbin/sshd\0-D\0", "0::/system.slice/ssh.service\n"),
                                  ("12", "/usr/local/bin/cloudflared\0--version\0", "0::/user.slice\n")):
                os.makedirs(os.path.join(d, pid))
                with open(os.path.join(d, pid, "cmdline"), "w") as f:
                    f.write(argv)
                with open(os.path.join(d, pid, "cgroup"), "w") as f:
                    f.write(cg)
            found = agent.find_processes(d)
        self.assertEqual(found, [{"pid": 10, "unit": "tunnel-x"}])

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
