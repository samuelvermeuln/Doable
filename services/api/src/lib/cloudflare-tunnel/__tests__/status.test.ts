/**
 * Cloudflare Tunnel status — scenario tests (no network, no systemd, no docker).
 *
 * Run: pnpm exec tsx --test services/api/src/lib/cloudflare-tunnel/__tests__/*.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { collectTunnelStatus, decideTunnelChoice } from "../status.js";
import type { HostProbes, SystemdState } from "../host-probes.js";
import type { FetchLike } from "../http.js";

const TUNNEL = "00252c27-b983-474a-b990-52236964e478";
const HOST = "doable.holdingtech.com.br";
const GOOD_CFG = `tunnel: ${TUNNEL}

credentials-file: /etc/cloudflared/${TUNNEL}.json

ingress:
  - hostname: ${HOST}
    service: https://127.0.0.1:443
    originRequest:
      originServerName: ${HOST}

  - service: http_status:404
`;
const TOKEN = "s3cr3t-agent-token-s3cr3t-agent-token-0123";

// ─── fakes ──────────────────────────────────────────────────────────────────

interface FakeHost {
  container?: boolean;
  bin?: string | null;
  config?: string | null | Error;
  systemd?: SystemdState;
  fetchImpl?: FetchLike;
}

function probes(h: FakeHost = {}): HostProbes & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async inContainer() {
      return h.container ?? false;
    },
    async which(cmd) {
      calls.push(`which:${cmd}`);
      return h.bin ?? null;
    },
    async readFile(path) {
      calls.push(`read:${path}`);
      if (h.config instanceof Error) throw h.config;
      return h.config ?? null;
    },
    async systemd(unit) {
      calls.push(`systemd:${unit}`);
      return h.systemd ?? { available: true, active: false, enabled: false };
    },
    fetchImpl: h.fetchImpl,
  };
}

type Route = { status: number; body?: unknown } | Error;

/** Fetch that answers by "origin+path"; anything unlisted is ECONNREFUSED. */
function fakeFetch(routes: Record<string, Route>): FetchLike & { requests: Array<{ url: string; headers: Record<string, string> }> } {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    const r = routes[url];
    if (!r) throw new Error("connect ECONNREFUSED");
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
  }) as FetchLike & { requests: typeof requests };
  fn.requests = requests;
  return fn;
}

const ready = (n: number): Route => ({ status: n > 0 ? 200 : 503, body: { status: n > 0 ? 200 : 503, readyConnections: n, connectorId: "x" } });

function agentBody(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    binary: { installed: true, path: "/usr/local/bin/cloudflared", version: "2026.12.0" },
    config: { exists: true, valid: true, errors: [], tunnelId: TUNNEL, hostnames: [HOST], credentialsFilePresent: true },
    service: { name: "cloudflared", active: true, enabled: true },
    connection: { checked: true, readyConnections: 4 },
    ...over,
  };
}

const ACTIVE: SystemdState = { available: true, active: true, enabled: true };
const APP_ENV = { NEXT_PUBLIC_APP_URL: `https://${HOST}` };

// ─── A: bare-metal ──────────────────────────────────────────────────────────

test("bare-metal without cloudflared → not installed / not configured", async () => {
  const s = await collectTunnelStatus({ env: {}, probes: probes({ bin: null, config: null }) });
  assert.equal(s.mode, "bare-metal");
  assert.equal(s.state, "not_installed");
  assert.equal(s.configured, false);
  assert.equal(s.connected, false);
  assert.equal(s.checks.binary.state, "missing");
  assert.equal(s.canContinue, false);
  assert.ok(s.nextSteps.some((x) => x.id === "install"));
});

test("bare-metal with active tunnel → configured and connected", async () => {
  const f = fakeFetch({ "http://127.0.0.1:20241/ready": ready(4) });
  const s = await collectTunnelStatus({
    env: APP_ENV,
    probes: probes({ bin: "/usr/local/bin/cloudflared", config: GOOD_CFG, systemd: ACTIVE, fetchImpl: f }),
  });
  assert.equal(s.mode, "bare-metal");
  assert.equal(s.managedBy, "host-systemd");
  assert.equal(s.state, "connected");
  assert.equal(s.configured, true);
  assert.equal(s.connected, true);
  assert.equal(s.canContinue, true);
  assert.equal(s.tunnel.id, TUNNEL);
  assert.deepEqual(s.tunnel.hostnames, [HOST]);
  assert.equal(s.tunnel.domainAssociated, true);
  assert.equal(s.tunnel.connections, 4);
  assert.deepEqual(s.nextSteps, []);
});

test("bare-metal: configured service that is stopped → stopped", async () => {
  const s = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: { available: true, active: false, enabled: true } }),
  });
  assert.equal(s.state, "stopped");
  assert.equal(s.configured, false);
  assert.equal(s.checks.service.state, "stopped");
  assert.ok(s.nextSteps.some((x) => x.id === "start-service"));
});

test("bare-metal: invalid config.yml → invalid_config with errors", async () => {
  const s = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: "tunnel: abc\n", systemd: ACTIVE }),
  });
  assert.equal(s.state, "invalid_config");
  assert.equal(s.checks.config.state, "invalid");
  assert.ok(s.nextSteps.some((x) => x.id === "fix-config"));
});

test("bare-metal: lost connection to Cloudflare → disconnected", async () => {
  const f = fakeFetch({ "http://127.0.0.1:20241/ready": ready(0) });
  const s = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: ACTIVE, fetchImpl: f }),
  });
  assert.equal(s.state, "disconnected");
  assert.equal(s.connected, false);
  assert.equal(s.configured, true);
  assert.equal(s.checks.connection.state, "down");
});

test("bare-metal: running but metrics unreachable → running_unverified (not 'connected')", async () => {
  const s = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: ACTIVE, fetchImpl: fakeFetch({}) }),
  });
  assert.equal(s.state, "running_unverified");
  assert.equal(s.connected, false);
  assert.equal(s.canContinue, false);
  assert.equal(s.canAcknowledge, true);
});

test("bare-metal: uses `metrics:` from config.yml first", async () => {
  const f = fakeFetch({ "http://127.0.0.1:34567/ready": ready(2) });
  const s = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG + "\nmetrics: 127.0.0.1:34567\n", systemd: ACTIVE, fetchImpl: f }),
  });
  // `metrics:` after ingress is a new top-level key in this fixture.
  assert.equal(s.state, "connected");
  assert.equal(f.requests[0]?.url, "http://127.0.0.1:34567/ready");
});

// ─── Docker without any tunnel declared ─────────────────────────────────────

test("docker without a declared tunnel → not configured, never probes the container's own host", async () => {
  const p = probes({ container: true });
  const s = await collectTunnelStatus({ env: {}, probes: p });
  assert.equal(s.mode, null);
  assert.equal(s.inContainer, true);
  assert.equal(s.state, "not_configured");
  assert.equal(s.configured, false);
  // Must NOT report "binary missing"/"service stopped" — it simply cannot see the host.
  assert.equal(s.checks.binary.state, "unverified");
  assert.equal(s.checks.service.state, "unverified");
  assert.deepEqual(p.calls, [], "no which/systemctl/readFile when running in a container");
  assert.equal(s.canAcknowledge, true);
  assert.ok(s.nextSteps.some((x) => x.id === "declare-docker"));
  assert.ok(s.nextSteps.some((x) => x.id === "declare-host-agent"));
});

// ─── B: cloudflared as a container ──────────────────────────────────────────

test("docker sidecar → configured and connected via /ready", async () => {
  const f = fakeFetch({ "http://cloudflared:20241/ready": ready(4) });
  const p = probes({ container: true, fetchImpl: f });
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241" },
    probes: p,
  });
  assert.equal(s.mode, "docker");
  assert.equal(s.managedBy, "container");
  assert.equal(s.state, "connected");
  assert.equal(s.checks.config.state, "not_applicable");
  assert.deepEqual(p.calls, [], "must not look for the binary in the API container");
});

test("mode auto + METRICS_URL → docker", async () => {
  const f = fakeFetch({ "http://cloudflared:20241/ready": ready(1) });
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241" },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(s.mode, "docker");
  assert.equal(s.modeSource, "auto");
  assert.equal(s.state, "connected");
});

test("docker sidecar down (503, 0 connections) → disconnected", async () => {
  const f = fakeFetch({ "http://cloudflared:20241/ready": ready(0) });
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241" },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(s.state, "disconnected");
  assert.equal(s.checks.connection.state, "down");
});

test("docker sidecar not answering → external_unreachable (not 'not installed')", async () => {
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241", CLOUDFLARE_TUNNEL_RETRIES: "0" },
    probes: probes({ container: true, fetchImpl: fakeFetch({}) }),
  });
  assert.equal(s.state, "external_unreachable");
  assert.equal(s.configured, false);
  assert.equal(s.canAcknowledge, true);
});

// ─── C: tunnel on the host, API in Docker ───────────────────────────────────

const HOST_AGENT_ENV = {
  CLOUDFLARE_TUNNEL_MODE: "external-host",
  CLOUDFLARE_TUNNEL_AGENT_URL: "http://host.docker.internal:9477",
  CLOUDFLARE_TUNNEL_AGENT_TOKEN: TOKEN,
  ...APP_ENV,
};

test("tunnel on the host via agent → configured and connected", async () => {
  const f = fakeFetch({ "http://host.docker.internal:9477/v1/status": { status: 200, body: agentBody() } });
  const p = probes({ container: true, fetchImpl: f });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: p });
  assert.equal(s.mode, "external-host");
  assert.equal(s.managedBy, "host-agent");
  assert.equal(s.state, "connected");
  assert.equal(s.configured, true);
  assert.equal(s.checks.binary.state, "ok");
  assert.equal(s.checks.config.state, "ok");
  assert.equal(s.checks.service.state, "ok");
  assert.equal(s.checks.connection.state, "ok");
  assert.equal(s.tunnel.domainAssociated, true);
  assert.deepEqual(p.calls, [], "the container must not probe its own filesystem/systemd");
  assert.equal(f.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!JSON.stringify(s).includes(TOKEN), "agent token must never appear in the response");
});

test("tunnel on the host: agent says service stopped → stopped", async () => {
  const f = fakeFetch({
    "http://host.docker.internal:9477/v1/status": {
      status: 200,
      body: agentBody({ service: { name: "cloudflared", active: false, enabled: true }, connection: { checked: false, readyConnections: null } }),
    },
  });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "stopped");
  assert.equal(s.configured, false);
});

test("tunnel on the host: agent says connection lost → disconnected", async () => {
  const f = fakeFetch({
    "http://host.docker.internal:9477/v1/status": { status: 200, body: agentBody({ connection: { checked: true, readyConnections: 0 } }) },
  });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "disconnected");
});

test("tunnel on the host: agent says config invalid → invalid_config", async () => {
  const f = fakeFetch({
    "http://host.docker.internal:9477/v1/status": {
      status: 200,
      body: agentBody({ config: { exists: true, valid: false, errors: ["`ingress:` has no rules"], tunnelId: null, hostnames: [], credentialsFilePresent: true } }),
    },
  });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "invalid_config");
  assert.match(s.checks.config.detail ?? "", /ingress/);
});

test("tunnel on the host: binary missing on host → not_installed", async () => {
  const f = fakeFetch({
    "http://host.docker.internal:9477/v1/status": {
      status: 200,
      body: agentBody({ binary: { installed: false, path: null, version: null } }),
    },
  });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "not_installed");
});

test("tunnel on the host: agent unreachable → external_unreachable", async () => {
  const s = await collectTunnelStatus({
    env: { ...HOST_AGENT_ENV, CLOUDFLARE_TUNNEL_RETRIES: "0" },
    probes: probes({ container: true, fetchImpl: fakeFetch({}) }),
  });
  assert.equal(s.state, "external_unreachable");
  assert.equal(s.configured, false);
  assert.equal(s.connected, false);
});

test("tunnel on the host: wrong agent token → external_unreachable, says so", async () => {
  const f = fakeFetch({ "http://host.docker.internal:9477/v1/status": { status: 401, body: { error: "unauthorized" } } });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "external_unreachable");
  assert.match(s.checks.connection.detail ?? "", /rejected the token/);
});

test("tunnel on the host: agent returns garbage → external_unreachable, not healthy", async () => {
  const f = fakeFetch({ "http://host.docker.internal:9477/v1/status": { status: 200, body: { ok: true } } });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "external_unreachable");
  assert.equal(s.configured, false);
});

test("tunnel on the host via metrics only → connected, rest unverified", async () => {
  const f = fakeFetch({ "http://host.docker.internal:20241/ready": ready(4) });
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "external-host", CLOUDFLARE_TUNNEL_METRICS_URL: "http://host.docker.internal:20241" },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(s.managedBy, "host-metrics");
  assert.equal(s.state, "connected");
  assert.equal(s.checks.binary.state, "unverified");
  assert.equal(s.checks.config.state, "unverified");
});

test("declared external tunnel with nothing to verify → external_unverified, NOT configured", async () => {
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "external-host" },
    probes: probes({ container: true }),
  });
  assert.equal(s.state, "external_unverified");
  assert.equal(s.configured, false);
  assert.equal(s.connected, false);
  assert.equal(s.canContinue, false);
  assert.equal(s.canAcknowledge, true);
});

// ─── config / env errors ────────────────────────────────────────────────────

test("invalid CLOUDFLARE_TUNNEL_MODE is reported and falls back to auto", async () => {
  const s = await collectTunnelStatus({ env: { CLOUDFLARE_TUNNEL_MODE: "kubernetes" }, probes: probes({ container: true }) });
  assert.equal(s.modeSource, "auto");
  assert.ok(s.problems.some((p) => /CLOUDFLARE_TUNNEL_MODE/.test(p)));
});

test("SSRF: metadata / public URLs in env are rejected and never fetched", async () => {
  const f = fakeFetch({});
  const s = await collectTunnelStatus({
    env: {
      CLOUDFLARE_TUNNEL_MODE: "docker",
      CLOUDFLARE_TUNNEL_METRICS_URL: "http://169.254.169.254",
      CLOUDFLARE_TUNNEL_AGENT_URL: "http://example.com:9477",
      CLOUDFLARE_TUNNEL_AGENT_TOKEN: TOKEN,
    },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(f.requests.length, 0);
  assert.equal(s.problems.length >= 2, true);
  assert.equal(s.state, "external_unverified");
});

test("agent URL without a token is reported", async () => {
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "external-host", CLOUDFLARE_TUNNEL_AGENT_URL: "http://host.docker.internal:9477" },
    probes: probes({ container: true, fetchImpl: fakeFetch({}) }),
  });
  assert.ok(s.problems.some((p) => /AGENT_TOKEN/.test(p)));
});

// ─── transport behaviour ────────────────────────────────────────────────────

test("transient transport error is retried, then succeeds", async () => {
  let n = 0;
  const f: FetchLike = async () => {
    if (n++ === 0) throw new Error("socket hang up");
    return new Response(JSON.stringify({ readyConnections: 3 }), { status: 200 });
  };
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241", CLOUDFLARE_TUNNEL_RETRIES: "1" },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(n, 2);
  assert.equal(s.state, "connected");
});

test("a /ready 503 is an answer, not retried", async () => {
  let n = 0;
  const f: FetchLike = async () => {
    n++;
    return new Response(JSON.stringify({ readyConnections: 0 }), { status: 503 });
  };
  const s = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241", CLOUDFLARE_TUNNEL_RETRIES: "3" },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(n, 1);
  assert.equal(s.state, "disconnected");
});

test("redirects are never followed (manual) and timeouts end as unreachable", async () => {
  let redirectOpt: string | undefined;
  const f: FetchLike = (_u, init) => {
    redirectOpt = init.redirect;
    return new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  };
  const s = await collectTunnelStatus({
    env: {
      CLOUDFLARE_TUNNEL_MODE: "docker",
      CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241",
      CLOUDFLARE_TUNNEL_RETRIES: "0",
      CLOUDFLARE_TUNNEL_TIMEOUT_MS: "200",
    },
    probes: probes({ container: true, fetchImpl: f }),
  });
  assert.equal(redirectOpt, "manual");
  assert.equal(s.state, "external_unreachable");
  assert.match(s.checks.connection.detail ?? "", /no answer within 200 ms/);
});

// ─── idempotent guidance: DNS / login / create ──────────────────────────────

test("DNS already routed to the tunnel → no route-dns step, no login/create, never --overwrite-dns", async () => {
  // Service stopped, config exists and already lists the hostname.
  const s = await collectTunnelStatus({
    env: APP_ENV,
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: { available: true, active: false, enabled: false } }),
  });
  const ids = s.nextSteps.map((x) => x.id);
  assert.ok(!ids.includes("route-dns"));
  assert.ok(!ids.includes("login"));
  assert.ok(!ids.includes("create"));
  assert.ok(!JSON.stringify(s.nextSteps).includes("--overwrite-dns"));
});

test("hostname not yet routed → route-dns step is offered once, without overwrite", async () => {
  const s = await collectTunnelStatus({
    env: { NEXT_PUBLIC_APP_URL: "https://other.example.com" },
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: { available: true, active: false, enabled: false } }),
  });
  assert.equal(s.tunnel.domainAssociated, false);
  const dns = s.nextSteps.filter((x) => x.id === "route-dns");
  assert.equal(dns.length, 1);
  assert.match(dns[0]?.command ?? "", new RegExp(`${TUNNEL} other\\.example\\.com`));
  assert.ok(!JSON.stringify(s.nextSteps).includes("--overwrite-dns"));
});

test("fresh server (no config) → list-before-create, login and create are conditional", async () => {
  const s = await collectTunnelStatus({ env: {}, probes: probes({ bin: "/usr/bin/cloudflared", config: null, systemd: { available: true, active: false, enabled: false } }) });
  assert.equal(s.state, "not_configured");
  const ids = s.nextSteps.map((x) => x.id);
  assert.ok(ids.indexOf("list") < ids.indexOf("create"));
  assert.match(s.nextSteps.find((x) => x.id === "create")?.title ?? "", /only if none exists/);
});

test("wildcard ingress hostname counts as associated", async () => {
  const cfg = GOOD_CFG.replace(`hostname: ${HOST}`, "hostname: '*.holdingtech.com.br'");
  const s = await collectTunnelStatus({
    env: APP_ENV,
    probes: probes({ bin: "/usr/bin/cloudflared", config: cfg, systemd: ACTIVE, fetchImpl: fakeFetch({ "http://127.0.0.1:20241/ready": ready(1) }) }),
  });
  assert.equal(s.tunnel.domainAssociated, true);
});

// ─── viaCloudflare hint ─────────────────────────────────────────────────────

test("viaCloudflare reflects the CF-Ray header of the status request", async () => {
  const base = { env: {}, probes: probes({ container: true }) };
  assert.equal((await collectTunnelStatus({ ...base, requestHeaders: new Headers({ "cf-ray": "abc-GRU" }) })).viaCloudflare, true);
  assert.equal((await collectTunnelStatus({ ...base, requestHeaders: new Headers() })).viaCloudflare, false);
  assert.equal((await collectTunnelStatus({ ...base })).viaCloudflare, null);
});

// ─── server-side gate of the wizard choice ──────────────────────────────────

test("choice gate: verified-connected passes; unverified needs explicit acknowledgement; everything else is refused", async () => {
  const connected = await collectTunnelStatus({
    env: { CLOUDFLARE_TUNNEL_MODE: "docker", CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241" },
    probes: probes({ container: true, fetchImpl: fakeFetch({ "http://cloudflared:20241/ready": ready(2) }) }),
  });
  assert.deepEqual(decideTunnelChoice(connected, false), { ok: true, acknowledged: false });

  const unverified = await collectTunnelStatus({ env: { CLOUDFLARE_TUNNEL_MODE: "external-host" }, probes: probes({ container: true }) });
  assert.deepEqual(decideTunnelChoice(unverified, false), { ok: false });
  assert.deepEqual(decideTunnelChoice(unverified, true), { ok: true, acknowledged: true });

  // a hard failure cannot be waved through, even with the acknowledgement flag
  const stopped = await collectTunnelStatus({
    env: {},
    probes: probes({ bin: "/usr/bin/cloudflared", config: GOOD_CFG, systemd: { available: true, active: false, enabled: false } }),
  });
  assert.deepEqual(decideTunnelChoice(stopped, true), { ok: false });
  const notInstalled = await collectTunnelStatus({ env: {}, probes: probes({ bin: null, config: null }) });
  assert.deepEqual(decideTunnelChoice(notInstalled, true), { ok: false });
});

// ─── host agent: automatic discovery of how cloudflared is run ─────────────

const hostAgentFetch = (service: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  fakeFetch({
    "http://host.docker.internal:9477/v1/status": {
      status: 200,
      body: agentBody({ service, ...over }),
    },
  });

test("host agent found the tunnel under a different unit name → connected, no manual step", async () => {
  const f = hostAgentFetch({ name: "cloudflared-doable", active: true, enabled: true, state: "active", via: "systemd", discovered: true, tried: ["cloudflared", "cloudflared-doable"] });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "connected");
  assert.match(s.checks.service.detail ?? "", /cloudflared-doable/);
  assert.match(s.checks.service.detail ?? "", /found automatically/);
});

test("host agent: cloudflared running outside systemd → still connected, with a persistence hint", async () => {
  const f = hostAgentFetch({ name: "process 321", active: true, enabled: null, state: "running outside systemd", via: "process", discovered: true, tried: ["cloudflared"] });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "connected");
  assert.match(s.checks.service.detail ?? "", /outside systemd/);
  assert.match(s.checks.service.detail ?? "", /service install/);
});

test("host agent: nothing found → stopped, and the panel lists exactly what was checked", async () => {
  const f = hostAgentFetch(
    { name: "cloudflared", active: false, enabled: false, state: "inactive", via: null, discovered: false, tried: ["cloudflared", "cloudflared-old"] },
    { connection: { checked: false, readyConnections: null } },
  );
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "stopped");
  assert.match(s.checks.service.detail ?? "", /inactive/);
  assert.match(s.checks.service.detail ?? "", /cloudflared, cloudflared-old/);
  assert.match(s.checks.service.detail ?? "", /no running cloudflared process/);
});

test("host agent: old agent without the new fields still works", async () => {
  const f = hostAgentFetch({ name: "cloudflared", active: true, enabled: true });
  const s = await collectTunnelStatus({ env: HOST_AGENT_ENV, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "connected");
});

// ─── paired agent (wizard pairing → no env vars) ───────────────────────────

import { applyPairedAgent, PAIRED_AGENT_URL } from "../pairing.js";

test("paired agent: container API verifies the host tunnel without any CLOUDFLARE_TUNNEL_* env", async () => {
  const f = fakeFetch({ [`${PAIRED_AGENT_URL}/v1/status`]: { status: 200, body: agentBody() } });
  const env = applyPairedAgent({ ...APP_ENV }, TOKEN);
  const s = await collectTunnelStatus({ env, probes: probes({ container: true, fetchImpl: f }) });
  assert.equal(s.state, "connected");
  assert.equal(s.managedBy, "host-agent");
  assert.equal(f.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!JSON.stringify(s).includes(TOKEN));
});
