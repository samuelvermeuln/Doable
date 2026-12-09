/**
 * Presentation logic for the Cloudflare Tunnel wizard step — kept free of
 * React so every state can be unit-tested (see __tests__/cloudflare-view.test.ts).
 *
 * The API reports WHERE the tunnel runs and WHAT could be verified; this module
 * turns that into honest wording. It must never claim "not installed" for
 * something the API simply cannot see from inside a container.
 */

export type CheckState = "ok" | "missing" | "stopped" | "invalid" | "down" | "unverified" | "not_applicable";
export type TunnelState =
  | "connected"
  | "disconnected"
  | "running_unverified"
  | "stopped"
  | "invalid_config"
  | "not_installed"
  | "not_configured"
  | "external_unreachable"
  | "external_unverified";
export type TunnelMode = "bare-metal" | "docker" | "external-host";
export type ManagedBy = "host-systemd" | "container" | "host-agent" | "host-metrics" | "unknown";

export interface Check {
  state: CheckState;
  detail?: string;
}

export interface TunnelStatusDto {
  mode: TunnelMode | null;
  modeSource: "env" | "auto";
  managedBy: ManagedBy;
  inContainer: boolean;
  state: TunnelState;
  configured: boolean;
  connected: boolean;
  checks: { binary: Check; config: Check; service: Check; connection: Check };
  tunnel: {
    id: string | null;
    hostnames: string[];
    expectedHostname: string | null;
    domainAssociated: boolean | null;
    connections: number | null;
    version: string | null;
  };
  problems: string[];
  nextSteps: Array<{ id: string; title: string; detail?: string; command?: string }>;
  canContinue: boolean;
  canAcknowledge: boolean;
  viaCloudflare: boolean | null;
}

export interface CloudflareStatusResponse {
  status: TunnelStatusDto;
  skipped: boolean;
  acknowledged: boolean;
  /** A host agent was paired from this wizard (its token lives encrypted on the server). */
  paired?: boolean;
  pairedAt?: string | null;
  loginUrl: string;
}

/**
 * The one-command host setup (install agent + cloudflared + login + tunnel) only makes
 * sense when the API runs in a container — it can then not see the host itself —
 * and the tunnel is not already verified. A container sidecar (`docker` mode)
 * has no host to set up.
 */
export function canOfferPairing(status: Pick<TunnelStatusDto, "inContainer" | "connected" | "mode">): boolean {
  return status.inContainer && !status.connected && status.mode !== "docker";
}

export interface PairCodeResponse {
  command: string;
  expiresAt: string;
  ttlSeconds: number;
}

/** Seconds left on a pairing code (never negative). */
export function secondsLeft(expiresAt: string, now: number = Date.now()): number {
  const t = Date.parse(expiresAt);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : 0;
}

export type Tone = "success" | "warning" | "danger" | "neutral";

export interface CheckRow {
  key: "binary" | "config" | "service" | "connection";
  label: string;
  state: CheckState;
  /** Short status word, e.g. "installed", "not verifiable from here". */
  text: string;
  detail?: string;
}

export interface TunnelView {
  tone: Tone;
  headline: string;
  summary: string;
  /** "Where it runs / who manages it", e.g. "On the host, outside Docker". */
  managedLabel: string;
  rows: CheckRow[];
  domain: { text: string; tone: Tone } | null;
  /** continue straight away / continue after explicit confirmation / not yet. */
  continueMode: "continue" | "acknowledge" | "blocked";
  continueLabel: string;
  /** Show the "what is left to do" list. */
  showSteps: boolean;
}

const ROW_LABELS: Record<CheckRow["key"], string> = {
  binary: "cloudflared binary",
  config: "tunnel config",
  service: "cloudflared service",
  connection: "connection to Cloudflare",
};

const WORDS: Record<CheckRow["key"], Partial<Record<CheckState, string>>> = {
  binary: { ok: "installed", missing: "not installed", unverified: "not verifiable from here", not_applicable: "not applicable" },
  config: {
    ok: "present and valid",
    missing: "missing",
    invalid: "invalid",
    unverified: "not verifiable from here",
    not_applicable: "managed by the container",
  },
  service: { ok: "running", stopped: "stopped", unverified: "not verifiable from here", not_applicable: "not applicable" },
  connection: { ok: "connected", down: "disconnected", unverified: "not verifiable from here", not_applicable: "not applicable" },
};

export function managedLabel(s: Pick<TunnelStatusDto, "mode" | "managedBy" | "inContainer">): string {
  switch (s.managedBy) {
    case "host-systemd":
      return "On this server — managed by systemd";
    case "container":
      return "In a Docker container — managed by Docker";
    case "host-agent":
      return "On the host, outside Docker — checked through the read-only host agent";
    case "host-metrics":
      return "On the host, outside Docker — only the live connection is checked";
    default:
      if (s.mode === "external-host") return "On the host, outside Docker — nothing configured to verify it";
      return s.inContainer ? "Not declared (Doable runs in a container)" : "Unknown";
  }
}

function headline(s: TunnelStatusDto): { tone: Tone; text: string } {
  switch (s.state) {
    case "connected":
      return { tone: "success", text: "Cloudflare Tunnel connected" };
    case "disconnected":
      return { tone: "danger", text: "Tunnel is running but not connected to Cloudflare" };
    case "running_unverified":
      return { tone: "warning", text: "Tunnel is running — connection could not be verified" };
    case "stopped":
      return { tone: "warning", text: "Tunnel service is stopped" };
    case "invalid_config":
      return { tone: "danger", text: "Tunnel configuration is invalid" };
    case "not_installed":
      return { tone: "warning", text: "cloudflared is not installed" };
    case "external_unreachable":
      return { tone: "danger", text: "Cannot reach the tunnel's status source" };
    case "external_unverified":
      return { tone: "warning", text: "Tunnel is managed externally — not verified" };
    case "not_configured":
      return s.mode === null && s.inContainer
        ? { tone: "neutral", text: "Tell Doable where your tunnel runs" }
        : { tone: "warning", text: "Cloudflare Tunnel not yet configured" };
  }
}

function summary(s: TunnelStatusDto): string {
  switch (s.state) {
    case "connected":
      return s.mode === "external-host"
        ? "Your tunnel is installed and administered on the host. Nothing needs to be installed or created inside Docker."
        : "Traffic reaches this install through Cloudflare. Nothing else to do here.";
    case "not_configured":
      if (s.mode === null && s.inContainer) {
        return "Doable is running inside a container, so it cannot see the host's cloudflared. Declare where the tunnel runs (container or host) so it can be verified — do not reinstall it.";
      }
      return "No tunnel configuration was found on this server.";
    case "external_unverified":
      return "A tunnel managed outside this app was declared, but nothing is configured to verify it. It is not counted as configured until it can be verified.";
    case "external_unreachable":
      return "The tunnel was declared as managed elsewhere, but the agent / metrics endpoint did not answer. The tunnel itself may be fine — the check could not be completed.";
    case "running_unverified":
      return "The service is up, but the daemon's connection state could not be read.";
    case "disconnected":
      return "The daemon is up but holds no live connection to the Cloudflare edge.";
    case "stopped":
      return "The configuration exists but the service is not running.";
    case "invalid_config":
      return "The tunnel configuration failed validation. Fix it before starting the service.";
    case "not_installed":
      return "cloudflared was not found on this server.";
  }
}

function domainView(s: TunnelStatusDto): TunnelView["domain"] {
  const host = s.tunnel.expectedHostname;
  if (!host) return null;
  if (s.tunnel.domainAssociated === true) return { text: `${host} — routed by this tunnel`, tone: "success" };
  if (s.tunnel.domainAssociated === false) return { text: `${host} — not found in this tunnel's ingress rules`, tone: "warning" };
  return { text: `${host} — routing not verifiable`, tone: "neutral" };
}

export function describeTunnel(s: TunnelStatusDto): TunnelView {
  const h = headline(s);
  const rows: CheckRow[] = (["binary", "config", "service", "connection"] as const).map((key) => {
    const c = s.checks[key];
    const text = WORDS[key][c.state] ?? c.state;
    return { key, label: ROW_LABELS[key], state: c.state, text, detail: c.detail };
  });

  let continueMode: TunnelView["continueMode"] = "blocked";
  let continueLabel = "Waiting for tunnel…";
  if (s.canContinue) {
    continueMode = "continue";
    continueLabel = "Continue";
  } else if (s.canAcknowledge) {
    continueMode = "acknowledge";
    continueLabel = "Continue — I manage the tunnel";
  }

  return {
    tone: h.tone,
    headline: h.text,
    summary: summary(s),
    managedLabel: managedLabel(s),
    rows,
    domain: domainView(s),
    continueMode,
    continueLabel,
    showSteps: s.nextSteps.length > 0,
  };
}
