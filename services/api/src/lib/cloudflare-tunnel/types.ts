/**
 * Cloudflare Tunnel integration — shared types.
 *
 * The tunnel daemon (`cloudflared`) can run in three different places relative
 * to the Doable API process. The API must NEVER assume it shares a host (or an
 * init system) with the daemon, so every check is tied to an explicit "mode"
 * that says where the tunnel is administered and how it is observed:
 *
 *   bare-metal     API and cloudflared share the host. The API inspects the
 *                  binary, /etc/cloudflared/config.yml and systemd directly.
 *   docker         cloudflared is a container (sidecar or separate compose
 *                  service) reachable over a docker network. The API reads the
 *                  daemon's own /ready endpoint (cloudflared --metrics).
 *   external-host  API is in a container, cloudflared is installed on the
 *                  host. The API cannot see the host, so it asks a read-only
 *                  host agent (and/or the host's metrics endpoint).
 */

export type TunnelMode = "bare-metal" | "docker" | "external-host";

/** Result of one individual check. */
export type CheckState =
  /** Verified healthy. */
  | "ok"
  /** Verified absent (binary not installed, config file not found). */
  | "missing"
  /** Verified present but not running. */
  | "stopped"
  /** Verified present but wrong (config failed validation). */
  | "invalid"
  /** Verified up but with no live edge connection. */
  | "down"
  /** Could not be determined from where the API runs. */
  | "unverified"
  /** Does not apply in this mode (e.g. no config file for a token tunnel). */
  | "not_applicable";

export interface Check {
  state: CheckState;
  /** Short human-readable detail (never contains secrets). */
  detail?: string;
}

/** Overall verdict, in the order the UI should treat them. */
export type TunnelState =
  /** Tunnel running and holding live connections to Cloudflare. */
  | "connected"
  /** Service up, but zero live connections. */
  | "disconnected"
  /** Service up, connection state could not be read. */
  | "running_unverified"
  /** Config + binary present but the service is not running. */
  | "stopped"
  /** Config exists but fails validation. */
  | "invalid_config"
  /** Bare-metal: binary missing. */
  | "not_installed"
  /** Nothing configured (or, in a container, nothing declared). */
  | "not_configured"
  /** Declared external tunnel, but the status source is not answering. */
  | "external_unreachable"
  /** Declared external tunnel, but no verifiable source is configured. */
  | "external_unverified";

/** Who administers the daemon. */
export type ManagedBy =
  | "host-systemd"
  | "container"
  | "host-agent"
  | "host-metrics"
  | "unknown";

export interface TunnelInfo {
  id: string | null;
  /** Hostnames routed by the tunnel's ingress rules (config.yml). */
  hostnames: string[];
  /** Hostname the Doable install is served on (from env), if known. */
  expectedHostname: string | null;
  /** true/false when both sides are known, else null. */
  domainAssociated: boolean | null;
  /** Live edge connections, null when unknown. */
  connections: number | null;
  version: string | null;
}

export interface TunnelStep {
  id: string;
  title: string;
  detail?: string;
  command?: string;
}

export interface TunnelStatus {
  mode: TunnelMode | null;
  modeSource: "env" | "auto";
  managedBy: ManagedBy;
  /** true when the API process itself runs inside a container. */
  inContainer: boolean;
  state: TunnelState;
  /** Verified: a tunnel is installed+configured and its service is up. */
  configured: boolean;
  /** Verified: live connections to the Cloudflare edge. */
  connected: boolean;
  checks: {
    binary: Check;
    config: Check;
    service: Check;
    connection: Check;
  };
  tunnel: TunnelInfo;
  /** Operator-facing env/config problems (invalid mode, bad URL, bad YAML…). */
  problems: string[];
  nextSteps: TunnelStep[];
  /** Wizard may continue straight away (verified connected). */
  canContinue: boolean;
  /** Wizard may continue only after the operator explicitly acknowledges. */
  canAcknowledge: boolean;
  /** This request itself arrived through Cloudflare (CF-Ray present). */
  viaCloudflare: boolean | null;
}

/** Shape returned by the host agent (GET /v1/status). Mirrors the agent. */
export interface AgentStatus {
  version: number;
  binary: { installed: boolean; path: string | null; version: string | null };
  config: {
    exists: boolean;
    valid: boolean;
    errors: string[];
    tunnelId: string | null;
    hostnames: string[];
    credentialsFilePresent: boolean;
  };
  service: {
    name: string;
    active: boolean;
    enabled: boolean | null;
    /** Raw systemd state / description, e.g. "inactive", "failed", "running outside systemd". */
    state: string | null;
    /** How the agent found the daemon running. */
    via: "systemd" | "process" | "metrics" | null;
    /** The unit was found by the agent itself, not the default/configured name. */
    discovered: boolean;
    /** Unit names the agent looked at (for the "what was checked" detail). */
    tried: string[];
  };
  connection: { checked: boolean; readyConnections: number | null };
}

/** Parsed subset of a cloudflared config.yml. */
export interface ParsedTunnelConfig {
  tunnel: string | null;
  tunnelId: string | null;
  credentialsFile: string | null;
  metrics: string | null;
  hostnames: string[];
  ingressCount: number;
  errors: string[];
}
