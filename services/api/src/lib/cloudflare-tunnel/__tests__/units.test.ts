/**
 * Unit tests: SSRF guard, config.yml parser, agent contract validator.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateProbeUrl } from "../url-guard.js";
import { parseCloudflaredConfig } from "../parse-config.js";
import { parseAgentStatus } from "../agent.js";
import { readTunnelEnv } from "../env.js";

const TUNNEL = "00252c27-b983-474a-b990-52236964e478";

// ─── url-guard ──────────────────────────────────────────────────────────────

test("url-guard accepts docker service names, host aliases, loopback and RFC1918", () => {
  for (const u of [
    "http://cloudflared:20241",
    "http://host.docker.internal:9477",
    "http://127.0.0.1:20241",
    "http://172.17.0.1:9477",
    "http://10.0.0.5:9477",
    "http://192.168.1.10:9477",
    "http://[::1]:9477",
    "http://localhost:20241/",
  ]) {
    assert.equal(validateProbeUrl(u).ok, true, u);
  }
});

test("url-guard rejects metadata, public IPs, FQDNs, creds, paths and odd schemes", () => {
  for (const u of [
    "http://169.254.169.254",
    "http://169.254.169.254:80",
    "http://metadata.google.internal",
    "http://metadata",
    "http://8.8.8.8:9477",
    "http://example.com:9477",
    "http://user:pw@cloudflared:20241",
    "http://cloudflared:20241/ready",
    "http://cloudflared:20241/?x=1",
    "file:///etc/passwd",
    "gopher://cloudflared",
    "http://[fd00:ec2::254]",
    "http://0.0.0.0:80",
    "http://100.64.0.1",
    "not a url",
  ]) {
    assert.equal(validateProbeUrl(u).ok, false, u);
  }
});

test("url-guard: FQDN allowed only when explicitly allow-listed", () => {
  assert.equal(validateProbeUrl("http://tunnel.corp.example:9477").ok, false);
  assert.equal(validateProbeUrl("http://tunnel.corp.example:9477", ["tunnel.corp.example"]).ok, true);
});

// ─── config.yml parser ──────────────────────────────────────────────────────

test("parser: reference config from the deployment is valid", () => {
  const p = parseCloudflaredConfig(`tunnel: ${TUNNEL}

credentials-file: /etc/cloudflared/${TUNNEL}.json

ingress:
  - hostname: doable.holdingtech.com.br
    service: https://127.0.0.1:443
    originRequest:
      originServerName: doable.holdingtech.com.br

  - service: http_status:404
`);
  assert.deepEqual(p.errors, []);
  assert.equal(p.tunnelId, TUNNEL);
  assert.deepEqual(p.hostnames, ["doable.holdingtech.com.br"]);
  assert.equal(p.ingressCount, 2);
  assert.equal(p.credentialsFile, `/etc/cloudflared/${TUNNEL}.json`);
});

test("parser: handles comments, CRLF, quotes and multiple hostnames", () => {
  const p = parseCloudflaredConfig(
    [
      "# managed by hand",
      `tunnel: "${TUNNEL}"  # prod`,
      "credentials-file: '/etc/cloudflared/x.json'",
      "metrics: 127.0.0.1:20241",
      "ingress:",
      '  - hostname: "A.example.com"',
      "    service: http://localhost:80",
      "  - hostname: b.example.com",
      "    service: http://localhost:81",
      "  - service: http_status:404",
      "",
    ].join("\r\n"),
  );
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.hostnames, ["a.example.com", "b.example.com"]);
  assert.equal(p.metrics, "127.0.0.1:20241");
});

test("parser: flags missing pieces", () => {
  assert.ok(parseCloudflaredConfig("").errors.length >= 3);
  const noCatchAll = parseCloudflaredConfig(
    `tunnel: ${TUNNEL}\ncredentials-file: /x.json\ningress:\n  - hostname: a.example.com\n    service: http://x\n`,
  );
  assert.ok(noCatchAll.errors.some((e) => /catch-all/.test(e)));
  const noService = parseCloudflaredConfig(
    `tunnel: ${TUNNEL}\ncredentials-file: /x.json\ningress:\n  - hostname: a.example.com\n  - service: http_status:404\n`,
  );
  assert.ok(noService.errors.some((e) => /service/.test(e)));
});

// ─── agent contract ─────────────────────────────────────────────────────────

const good = {
  version: 1,
  binary: { installed: true, path: "/usr/local/bin/cloudflared", version: "2026.12.0" },
  config: { exists: true, valid: true, errors: [], tunnelId: TUNNEL, hostnames: ["doable.holdingtech.com.br"], credentialsFilePresent: true },
  service: { name: "cloudflared", active: true, enabled: true },
  connection: { checked: true, readyConnections: 4 },
};

test("agent contract: accepts the v1 shape", () => {
  const s = parseAgentStatus(good);
  assert.ok(s);
  assert.equal(s.connection.readyConnections, 4);
});

test("agent contract: rejects wrong version / missing sections / wrong types", () => {
  assert.equal(parseAgentStatus({ ...good, version: 2 }), null);
  assert.equal(parseAgentStatus({ ...good, binary: undefined }), null);
  assert.equal(parseAgentStatus({ ...good, service: { name: "x", active: "yes" } }), null);
  assert.equal(parseAgentStatus(null), null);
  assert.equal(parseAgentStatus([]), null);
  assert.equal(parseAgentStatus("ok"), null);
});

test("agent contract: sanitises (drops non-numeric connection counts, caps lists)", () => {
  const s = parseAgentStatus({
    ...good,
    connection: { checked: true, readyConnections: "4" },
    config: { ...good.config, hostnames: Array.from({ length: 200 }, (_, i) => `h${i}.example.com`) },
  });
  assert.ok(s);
  assert.equal(s.connection.readyConnections, null);
  assert.equal(s.config.hostnames.length, 50);
});

// ─── env ────────────────────────────────────────────────────────────────────

test("env: defaults, clamping and expected hostname precedence", () => {
  const e = readTunnelEnv({ CLOUDFLARE_TUNNEL_TIMEOUT_MS: "999999", CLOUDFLARE_TUNNEL_RETRIES: "-4", DOABLE_DOMAIN: "d.example.com" });
  assert.equal(e.mode, "auto");
  assert.equal(e.timeoutMs, 15000);
  assert.equal(e.retries, 0);
  assert.equal(e.configPath, "/etc/cloudflared/config.yml");
  assert.equal(e.expectedHostname, "d.example.com");
  assert.equal(
    readTunnelEnv({ CLOUDFLARE_TUNNEL_HOSTNAME: "x.example.com", NEXT_PUBLIC_APP_URL: "https://y.example.com" }).expectedHostname,
    "x.example.com",
  );
  assert.equal(readTunnelEnv({ NEXT_PUBLIC_APP_URL: "https://y.example.com/app" }).expectedHostname, "y.example.com");
});

test("env: rejects relative / traversing config path and bad unit names", () => {
  const e = readTunnelEnv({ CLOUDFLARE_TUNNEL_CONFIG_PATH: "../../etc/shadow", CLOUDFLARE_TUNNEL_SERVICE_NAME: "x; rm -rf /" });
  assert.equal(e.configPath, "/etc/cloudflared/config.yml");
  assert.equal(e.serviceName, "cloudflared");
  assert.equal(e.problems.length, 2);
});
