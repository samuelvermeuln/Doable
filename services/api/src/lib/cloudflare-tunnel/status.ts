/**
 * Cloudflare Tunnel status collection.
 *
 * The core rule: the API never confuses WHERE IT RUNS with WHERE THE TUNNEL
 * RUNS. Being inside a container does not mean "no tunnel", and a declared
 * external tunnel is never reported as configured without something that can
 * actually be verified (host agent answer or the daemon's own /ready).
 *
 * See types.ts for the three modes and index.ts for the public entry point.
 */

import { fetchAgentStatus } from "./agent.js";
import { buildSteps } from "./guidance.js";
import { getJson, parseReady, type FetchLike } from "./http.js";
import { defaultHostProbes, type HostProbes } from "./host-probes.js";
import { readTunnelEnv, type TunnelEnv } from "./env.js";
import { parseCloudflaredConfig } from "./parse-config.js";
import { validateProbeUrl } from "./url-guard.js";
import type { AgentStatus, Check, ManagedBy, TunnelMode, TunnelState, TunnelStatus } from "./types.js";

type Checks = TunnelStatus["checks"];

const UNKNOWN = (detail: string): Check => ({ state: "unverified", detail });

function allUnverified(detail: string): Checks {
  return { binary: UNKNOWN(detail), config: UNKNOWN(detail), service: UNKNOWN(detail), connection: UNKNOWN(detail) };
}

interface Collected {
  checks: Checks;
  /** The status source for a declared external tunnel did not answer. */
  unreachable: boolean;
  /** Declared external tunnel, nothing configured to verify it with. */
  unverifiable: boolean;
  tunnelId: string | null;
  hostnames: string[];
  connections: number | null;
  version: string | null;
  configErrors: string[];
  managedBy: ManagedBy;
  /** Unit that actually runs cloudflared when the agent found/confirmed it. */
  serviceName?: string;
}

function empty(managedBy: ManagedBy, detail: string): Collected {
  return {
    checks: allUnverified(detail),
    unreachable: false,
    unverifiable: false,
    tunnelId: null,
    hostnames: [],
    connections: null,
    version: null,
    configErrors: [],
    managedBy,
  };
}

// ─── connection probe via the daemon's own /ready ───────────────────────────

async function readyCheck(
  origin: string,
  te: TunnelEnv,
  fetchImpl: FetchLike | undefined,
  retries = te.retries,
  timeoutMs = te.timeoutMs,
): Promise<{ reached: false; detail: string } | { reached: true; connections: number }> {
  // 503 is a meaningful answer: cloudflared is up with no ready connection.
  const res = await getJson(origin, "/ready", { timeoutMs, retries, okStatuses: [200, 503], fetchImpl });
  if (!res.ok) return { reached: false, detail: res.detail };
  const n = parseReady(res.json);
  if (n === null) return { reached: false, detail: "endpoint did not look like cloudflared /ready" };
  return { reached: true, connections: n };
}

function connectionCheck(n: number): Check {
  return n > 0
    ? { state: "ok", detail: `${n} live connection${n === 1 ? "" : "s"} to Cloudflare` }
    : { state: "down", detail: "daemon is up but has no live connection to Cloudflare" };
}

// ─── mode collectors ────────────────────────────────────────────────────────

async function collectBareMetal(te: TunnelEnv, probes: HostProbes, inContainer: boolean): Promise<Collected> {
  const c = empty("host-systemd", "");
  const hint = inContainer
    ? " (the API runs in a container — set CLOUDFLARE_TUNNEL_MODE=docker or external-host if the tunnel is elsewhere)"
    : "";

  const binPath = await probes.which("cloudflared");
  c.checks.binary = binPath
    ? { state: "ok", detail: binPath }
    : { state: "missing", detail: `cloudflared not found on this machine${hint}` };

  // Where the daemon publishes /ready: config `metrics:` (if any) first, then
  // cloudflared's default 127.0.0.1:20241-20245 probe range.
  const candidates: string[] = [];

  let cfgText: string | null = null;
  let cfgReadError: string | null = null;
  try {
    cfgText = await probes.readFile(te.configPath);
  } catch (err) {
    cfgReadError = (err as NodeJS.ErrnoException).code ?? "read error";
  }
  if (cfgReadError) {
    c.checks.config = UNKNOWN(`${te.configPath} not readable (${cfgReadError})`);
  } else if (cfgText === null) {
    c.checks.config = { state: "missing", detail: `${te.configPath} not found${hint}` };
  } else {
    const parsed = parseCloudflaredConfig(cfgText);
    c.tunnelId = parsed.tunnelId;
    c.hostnames = parsed.hostnames;
    c.configErrors = parsed.errors;
    c.checks.config = parsed.errors.length
      ? { state: "invalid", detail: parsed.errors.join("; ") }
      : { state: "ok", detail: te.configPath };

    if (parsed.metrics) {
      const v = validateProbeUrl(`http://${parsed.metrics}`, te.allowedHosts);
      if (v.ok) candidates.push(v.origin);
    }
  }
  for (let p = 20241; p <= 20245; p++) candidates.push(`http://127.0.0.1:${p}`);

  const sd = await probes.systemd(te.serviceName);
  if (!sd.available) {
    c.checks.service = UNKNOWN("systemd is not available to the API");
  } else if (sd.active) {
    c.checks.service = { state: "ok", detail: `${te.serviceName} active${sd.enabled ? ", enabled at boot" : ""}` };
  } else {
    c.checks.service = { state: "stopped", detail: `${te.serviceName} is not running` };
  }

  if (c.checks.service.state === "stopped") {
    c.checks.connection = { state: "down", detail: "service not running" };
    return c;
  }

  let found: number | null = null;
  for (const origin of candidates) {
    const r = await readyCheck(origin, te, probes.fetchImpl, 0, Math.min(te.timeoutMs, 1000));
    if (r.reached) {
      found = r.connections;
      break;
    }
  }
  if (found === null) {
    c.checks.connection = UNKNOWN("cloudflared metrics endpoint not reachable (set `metrics:` in config.yml)");
  } else {
    c.connections = found;
    c.checks.connection = connectionCheck(found);
    if (c.checks.service.state === "unverified") c.checks.service = { state: "ok", detail: "answering on its metrics endpoint" };
  }
  return c;
}

async function collectDocker(te: TunnelEnv, probes: HostProbes): Promise<Collected> {
  const c = empty("container", "");
  if (!te.metricsOrigin) {
    c.unverifiable = true;
    c.checks = allUnverified("CLOUDFLARE_TUNNEL_METRICS_URL is not set — nothing to verify the container with");
    return c;
  }
  const r = await readyCheck(te.metricsOrigin, te, probes.fetchImpl);
  if (!r.reached) {
    c.unreachable = true;
    c.checks = allUnverified(`cloudflared container not reachable: ${r.detail}`);
    return c;
  }
  c.connections = r.connections;
  c.checks = {
    binary: { state: "ok", detail: "running in a container" },
    config: { state: "not_applicable", detail: "managed by the container (token / mounted config)" },
    service: { state: "ok", detail: "container answering on its metrics endpoint" },
    connection: connectionCheck(r.connections),
  };
  return c;
}

async function collectExternalHost(te: TunnelEnv, probes: HostProbes): Promise<Collected> {
  if (te.agentOrigin && te.agentToken) {
    const a = await fetchAgentStatus(te.agentOrigin, te.agentToken, {
      timeoutMs: te.timeoutMs,
      retries: te.retries,
      fetchImpl: probes.fetchImpl,
    });
    const c = empty("host-agent", "");
    if (!a.ok) {
      c.unreachable = true;
      const why = a.reason === "unauthorized" ? "agent rejected the token" : a.detail;
      c.checks = allUnverified(`host agent not usable: ${why}`);
      return c;
    }
    const s = a.status;
    c.tunnelId = s.config.tunnelId;
    c.hostnames = s.config.hostnames.map((h) => h.toLowerCase());
    c.configErrors = s.config.errors;
    c.version = s.binary.version;
    c.checks.binary = s.binary.installed
      ? { state: "ok", detail: [s.binary.path, s.binary.version].filter(Boolean).join(" · ") || "installed on the host" }
      : { state: "missing", detail: "cloudflared is not installed on the host" };
    c.checks.config = !s.config.exists
      ? { state: "missing", detail: "config.yml not found on the host" }
      : !s.config.valid
      ? { state: "invalid", detail: s.config.errors.join("; ") || "config failed validation" }
      : { state: "ok", detail: "config.yml valid on the host" };
    c.checks.service = serviceCheck(s.service);
    if (s.service.active && s.service.via === "systemd") c.serviceName = s.service.name;

    let conn: number | null = s.connection.checked ? s.connection.readyConnections : null;
    if (conn === null && te.metricsOrigin) {
      const r = await readyCheck(te.metricsOrigin, te, probes.fetchImpl);
      if (r.reached) conn = r.connections;
    }
    if (c.checks.service.state === "stopped") {
      c.checks.connection = { state: "down", detail: "service not running" };
    } else if (conn === null) {
      c.checks.connection = UNKNOWN("the agent could not read the daemon's connection state");
    } else {
      c.connections = conn;
      c.checks.connection = connectionCheck(conn);
    }
    return c;
  }

  if (te.metricsOrigin) {
    const c = empty("host-metrics", "");
    const r = await readyCheck(te.metricsOrigin, te, probes.fetchImpl);
    if (!r.reached) {
      c.unreachable = true;
      c.checks = allUnverified(`host metrics endpoint not reachable: ${r.detail}`);
      return c;
    }
    c.connections = r.connections;
    c.checks = {
      binary: UNKNOWN("not verifiable without the host agent"),
      config: UNKNOWN("not verifiable without the host agent"),
      service: { state: "ok", detail: "daemon answering on the host metrics endpoint" },
      connection: connectionCheck(r.connections),
    };
    return c;
  }

  const c = empty("unknown", "");
  c.unverifiable = true;
  c.checks = allUnverified("tunnel declared as external but no CLOUDFLARE_TUNNEL_AGENT_URL / CLOUDFLARE_TUNNEL_METRICS_URL is set");
  return c;
}

/** Explains what the agent found (or did not) so nobody has to read host logs. */
function serviceCheck(svc: AgentStatus["service"]): Check {
  if (svc.active) {
    if (svc.via === "process") {
      return {
        state: "ok",
        detail: `cloudflared is running on the host outside systemd (${svc.name}); it will not come back after a reboot. Run \`sudo cloudflared service install\` to manage it with systemd.`,
      };
    }
    if (svc.via === "metrics") {
      return { state: "ok", detail: "cloudflared is running on the host (found through its metrics endpoint; no systemd unit was identified)" };
    }
    return {
      state: "ok",
      detail: `${svc.name} active on the host${svc.discovered ? " (unit found automatically)" : ""}${svc.enabled ? ", enabled at boot" : ""}`,
    };
  }
  if (svc.state === "unknown") {
    return {
      state: "stopped",
      detail: "the agent could not query systemd and found no cloudflared process or metrics endpoint. Check `journalctl -u doable-tunnel-agent -n 30` on the host.",
    };
  }
  const looked = svc.tried.length ? ` Looked at systemd units: ${svc.tried.join(", ")}; no running cloudflared process or metrics endpoint was found.` : "";
  return {
    state: "stopped",
    detail: `${svc.name} is ${svc.state ?? "not running"} on the host.${looked}`,
  };
}

// ─── verdict ────────────────────────────────────────────────────────────────

export function deriveState(mode: TunnelMode | null, c: Pick<Collected, "checks" | "unreachable" | "unverifiable">): TunnelState {
  if (c.unreachable) return "external_unreachable";
  if (c.unverifiable) return "external_unverified";
  if (mode === null) return "not_configured";
  const { binary, config, service, connection } = c.checks;
  if (binary.state === "missing") return "not_installed";
  if (config.state === "missing") return "not_configured";
  if (config.state === "invalid") return "invalid_config";
  if (service.state === "stopped") return "stopped";
  if (connection.state === "ok") return "connected";
  if (connection.state === "down") return "disconnected";
  return "running_unverified";
}

function hostMatches(pattern: string, host: string): boolean {
  if (pattern === host) return true;
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return false;
}

export interface CollectDeps {
  env?: Record<string, string | undefined>;
  probes?: HostProbes;
  /** Request headers of the status call, to report whether it came via Cloudflare. */
  requestHeaders?: { get(name: string): string | null } | null;
}

export async function collectTunnelStatus(deps: CollectDeps = {}): Promise<TunnelStatus> {
  const te = readTunnelEnv(deps.env ?? process.env);
  const probes = deps.probes ?? defaultHostProbes;
  const inContainer = await probes.inContainer();

  let mode: TunnelMode | null;
  let modeSource: "env" | "auto";
  if (te.mode !== "auto") {
    mode = te.mode;
    modeSource = "env";
  } else {
    modeSource = "auto";
    if (te.agentOrigin) mode = "external-host";
    else if (te.metricsOrigin) mode = "docker";
    else mode = inContainer ? null : "bare-metal";
  }

  let c: Collected;
  if (mode === "bare-metal") c = await collectBareMetal(te, probes, inContainer);
  else if (mode === "docker") c = await collectDocker(te, probes);
  else if (mode === "external-host") c = await collectExternalHost(te, probes);
  else c = empty("unknown", "the API runs in a container and no tunnel location was declared");

  const state = deriveState(mode, c);
  const domainAssociated =
    te.expectedHostname && c.hostnames.length > 0
      ? c.hostnames.some((h) => hostMatches(h, te.expectedHostname!))
      : null;

  const steps = buildSteps({
    mode,
    state,
    inContainer,
    checks: c.checks,
    configPath: te.configPath,
    serviceName: c.serviceName ?? te.serviceName,
    tunnelId: c.tunnelId,
    expectedHostname: te.expectedHostname,
    domainAssociated,
    configErrors: c.configErrors,
  });

  const configured = state === "connected" || state === "disconnected" || state === "running_unverified";
  const canAcknowledge =
    state === "external_unverified" ||
    state === "external_unreachable" ||
    state === "running_unverified" ||
    (state === "not_configured" && mode === null);

  const rayHeader = deps.requestHeaders ? deps.requestHeaders.get("cf-ray") : undefined;

  return {
    mode,
    modeSource,
    managedBy: c.managedBy,
    inContainer,
    state,
    configured,
    connected: state === "connected",
    checks: c.checks,
    tunnel: {
      id: c.tunnelId,
      hostnames: c.hostnames,
      expectedHostname: te.expectedHostname,
      domainAssociated,
      connections: c.connections,
      version: c.version,
    },
    problems: te.problems,
    nextSteps: steps,
    canContinue: state === "connected",
    canAcknowledge,
    viaCloudflare: rayHeader === undefined ? null : rayHeader !== null && rayHeader !== "",
  };
}

/**
 * Server-side gate for the wizard's "use the tunnel" choice. A client cannot
 * claim a tunnel that is not there: it must be verified connected, or the
 * operator must explicitly acknowledge a state that cannot be verified from
 * here (external host / container / unreadable connection).
 */
export function decideTunnelChoice(
  status: Pick<TunnelStatus, "canContinue" | "canAcknowledge">,
  acknowledgeUnverified: boolean,
): { ok: true; acknowledged: boolean } | { ok: false } {
  if (status.canContinue) return { ok: true, acknowledged: false };
  if (status.canAcknowledge && acknowledgeUnverified) return { ok: true, acknowledged: true };
  return { ok: false };
}
