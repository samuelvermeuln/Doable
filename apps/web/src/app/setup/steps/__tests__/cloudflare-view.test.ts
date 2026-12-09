/**
 * Frontend behaviour of the Cloudflare step, per state.
 * Run: pnpm exec tsx --test apps/web/src/app/setup/steps/__tests__/cloudflare-view.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { canOfferPairing, describeTunnel, managedLabel, secondsLeft, type TunnelStatusDto, type CheckState, type TunnelState } from "../cloudflare-view";

function dto(over: Partial<TunnelStatusDto> = {}, checks: Partial<Record<"binary" | "config" | "service" | "connection", CheckState>> = {}): TunnelStatusDto {
  const c = (k: "binary" | "config" | "service" | "connection"): { state: CheckState } => ({ state: checks[k] ?? "unverified" });
  return {
    mode: "bare-metal",
    modeSource: "auto",
    managedBy: "host-systemd",
    inContainer: false,
    state: "not_configured" as TunnelState,
    configured: false,
    connected: false,
    checks: { binary: c("binary"), config: c("config"), service: c("service"), connection: c("connection") },
    tunnel: { id: null, hostnames: [], expectedHostname: null, domainAssociated: null, connections: null, version: null },
    problems: [],
    nextSteps: [],
    canContinue: false,
    canAcknowledge: false,
    viaCloudflare: null,
    ...over,
  };
}

const row = (v: ReturnType<typeof describeTunnel>, k: string) => v.rows.find((r) => r.key === k)!;

test("bare-metal, nothing installed → classic 'not installed / missing / stopped'", () => {
  const v = describeTunnel(
    dto({ state: "not_installed", nextSteps: [{ id: "install", title: "x" }] }, { binary: "missing", config: "missing", service: "stopped", connection: "down" }),
  );
  assert.equal(v.tone, "warning");
  assert.equal(row(v, "binary").text, "not installed");
  assert.equal(row(v, "config").text, "missing");
  assert.equal(row(v, "service").text, "stopped");
  assert.equal(v.continueMode, "blocked");
  assert.equal(v.showSteps, true);
});

test("bare-metal connected → success, continue enabled, no steps", () => {
  const v = describeTunnel(
    dto(
      { state: "connected", configured: true, connected: true, canContinue: true, tunnel: { id: "00252c27-b983-474a-b990-52236964e478", hostnames: ["d.example.com"], expectedHostname: "d.example.com", domainAssociated: true, connections: 4, version: null } },
      { binary: "ok", config: "ok", service: "ok", connection: "ok" },
    ),
  );
  assert.equal(v.tone, "success");
  assert.equal(v.headline, "Cloudflare Tunnel connected");
  assert.equal(v.continueMode, "continue");
  assert.equal(v.continueLabel, "Continue");
  assert.equal(v.showSteps, false);
  assert.equal(v.domain?.tone, "success");
  assert.equal(row(v, "connection").text, "connected");
});

test("tunnel on the host, verified: says it is managed by the host, never 'not installed'", () => {
  const s = dto(
    { mode: "external-host", managedBy: "host-agent", inContainer: true, state: "connected", configured: true, connected: true, canContinue: true },
    { binary: "ok", config: "ok", service: "ok", connection: "ok" },
  );
  const v = describeTunnel(s);
  assert.match(v.managedLabel, /host, outside Docker/);
  assert.match(v.managedLabel, /host agent/);
  assert.match(v.summary, /administered on the host/);
  assert.ok(v.rows.every((r) => r.text !== "not installed" && r.text !== "missing" && r.text !== "stopped"));
});

test("docker container tunnel → 'In a Docker container', config 'managed by the container'", () => {
  const v = describeTunnel(
    dto({ mode: "docker", managedBy: "container", inContainer: true, state: "connected", connected: true, configured: true, canContinue: true }, { binary: "ok", config: "not_applicable", service: "ok", connection: "ok" }),
  );
  assert.match(v.managedLabel, /Docker container/);
  assert.equal(row(v, "config").text, "managed by the container");
});

test("API in a container with no declaration → neutral, 'not verifiable from here' (not 'missing'), acknowledge allowed", () => {
  const v = describeTunnel(
    dto({ mode: null, managedBy: "unknown", inContainer: true, state: "not_configured", canAcknowledge: true, nextSteps: [{ id: "declare-docker", title: "x" }] }),
  );
  assert.equal(v.tone, "neutral");
  assert.match(v.headline, /Tell Doable where your tunnel runs/);
  assert.match(v.summary, /cannot see the host/);
  assert.ok(v.rows.every((r) => r.text === "not verifiable from here"));
  assert.equal(v.continueMode, "acknowledge");
});

test("service stopped / invalid config / disconnected have distinct headlines and tones", () => {
  const stopped = describeTunnel(dto({ state: "stopped" }, { binary: "ok", config: "ok", service: "stopped" }));
  const invalid = describeTunnel(dto({ state: "invalid_config" }, { binary: "ok", config: "invalid" }));
  const down = describeTunnel(dto({ state: "disconnected", configured: true }, { binary: "ok", config: "ok", service: "ok", connection: "down" }));
  assert.equal(stopped.headline, "Tunnel service is stopped");
  assert.equal(invalid.headline, "Tunnel configuration is invalid");
  assert.equal(invalid.tone, "danger");
  assert.equal(down.headline, "Tunnel is running but not connected to Cloudflare");
  assert.equal(row(down, "connection").text, "disconnected");
  assert.equal(new Set([stopped.headline, invalid.headline, down.headline]).size, 3);
  for (const v of [stopped, invalid, down]) assert.equal(v.continueMode, "blocked");
});

test("external unreachable → communication error wording, acknowledge allowed, still blocked from 'connected'", () => {
  const v = describeTunnel(dto({ mode: "external-host", managedBy: "host-agent", inContainer: true, state: "external_unreachable", canAcknowledge: true }));
  assert.equal(v.tone, "danger");
  assert.match(v.headline, /Cannot reach the tunnel's status source/);
  assert.match(v.summary, /may be fine/);
  assert.equal(v.continueMode, "acknowledge");
  assert.equal(v.continueLabel, "Continue — I manage the tunnel");
});

test("external unverified → says not counted as configured, acknowledge allowed", () => {
  const v = describeTunnel(dto({ mode: "external-host", managedBy: "unknown", inContainer: true, state: "external_unverified", canAcknowledge: true }));
  assert.match(v.headline, /managed externally — not verified/);
  assert.match(v.summary, /not counted as configured/);
  assert.match(v.managedLabel, /nothing configured to verify/);
  assert.equal(v.continueMode, "acknowledge");
});

test("running but connection unverifiable → warning, acknowledge allowed", () => {
  const v = describeTunnel(dto({ state: "running_unverified", configured: true, canAcknowledge: true }, { binary: "ok", config: "ok", service: "ok", connection: "unverified" }));
  assert.equal(v.tone, "warning");
  assert.equal(v.continueMode, "acknowledge");
  assert.equal(row(v, "connection").text, "not verifiable from here");
});

test("domain line distinguishes routed / not routed / unknown", () => {
  const mk = (a: boolean | null) =>
    describeTunnel(dto({ tunnel: { id: null, hostnames: [], expectedHostname: "d.example.com", domainAssociated: a, connections: null, version: null } })).domain;
  assert.equal(mk(true)?.tone, "success");
  assert.equal(mk(false)?.tone, "warning");
  assert.match(mk(null)?.text ?? "", /not verifiable/);
  assert.equal(describeTunnel(dto()).domain, null);
});

test("managedLabel covers every managedBy value", () => {
  for (const m of ["host-systemd", "container", "host-agent", "host-metrics", "unknown"] as const) {
    assert.ok(managedLabel({ mode: null, managedBy: m, inContainer: false }).length > 0);
  }
});

test("pairing is offered only when the API is in a container and the tunnel is not verified", () => {
  assert.equal(canOfferPairing({ inContainer: true, connected: false, mode: null }), true);
  assert.equal(canOfferPairing({ inContainer: true, connected: false, mode: "external-host" }), true);
  assert.equal(canOfferPairing({ inContainer: true, connected: true, mode: "external-host" }), false);
  assert.equal(canOfferPairing({ inContainer: true, connected: false, mode: "docker" }), false);
  assert.equal(canOfferPairing({ inContainer: false, connected: false, mode: "bare-metal" }), false);
});

test("pairing countdown never goes negative or NaN", () => {
  const now = Date.parse("2026-12-09T10:00:00Z");
  assert.equal(secondsLeft("2026-12-09T10:10:00Z", now), 600);
  assert.equal(secondsLeft("2026-12-09T09:59:00Z", now), 0);
  assert.equal(secondsLeft("garbage", now), 0);
});
