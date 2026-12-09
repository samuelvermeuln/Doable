/**
 * Idempotent "what is left to do" guidance for the setup wizard.
 *
 * The wizard never creates tunnels, logs in or writes DNS itself — it tells
 * the operator the commands to run on the machine that owns the tunnel. The
 * point of this module is that the list is derived from VERIFIED state, so it
 * never tells someone with a working tunnel to log in / create / route again:
 *
 *   - login + create only appear when no config exists,
 *   - `route dns` only appears while the hostname is not already routed
 *     (and never suggests --overwrite-dns, so existing records are untouched),
 *   - service install only appears when the service is not running.
 */

import type { Check, TunnelMode, TunnelState, TunnelStep } from "./types.js";

export interface GuidanceInput {
  mode: TunnelMode | null;
  state: TunnelState;
  inContainer: boolean;
  checks: { binary: Check; config: Check; service: Check; connection: Check };
  configPath: string;
  serviceName: string;
  tunnelId: string | null;
  expectedHostname: string | null;
  domainAssociated: boolean | null;
  configErrors: string[];
}

const DOCS = "docs/CLOUDFLARE_TUNNEL.md";

const INSTALL_CMD =
  "curl -L --output cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb && sudo dpkg -i cloudflared.deb";

function where(mode: TunnelMode | null): string {
  return mode === "external-host" ? "On the HOST (not inside the Doable container)" : "On the server";
}

function dnsStep(g: GuidanceInput): TunnelStep | null {
  if (g.domainAssociated === true) return null;
  const host = g.expectedHostname ?? "<your-hostname>";
  const tunnel = g.tunnelId ?? "<tunnel-name-or-id>";
  return {
    id: "route-dns",
    title: `Route ${host} to the tunnel`,
    detail:
      "Skip if the DNS record already points at this tunnel. Existing records are never overwritten: if one exists the command just reports it, and you decide what to do in the Cloudflare dashboard.",
    command: `cloudflared tunnel route dns ${tunnel} ${host}`,
  };
}

function declarationSteps(): TunnelStep[] {
  return [
    {
      id: "declare-docker",
      title: "Tunnel runs as a container (sidecar)",
      detail: `Enable the compose profile and point the API at the daemon's metrics port. See ${DOCS}.`,
      command: "COMPOSE_PROFILES=tunnel\nTUNNEL_TOKEN=<token from Zero Trust → Tunnels>\nCLOUDFLARE_TUNNEL_MODE=docker\nCLOUDFLARE_TUNNEL_METRICS_URL=http://cloudflared:20241",
    },
    {
      id: "declare-host-agent",
      title: "Tunnel is installed on the host (recommended: read-only agent)",
      detail: `Run on the server itself (SSH, not inside a container; nothing to clone), then tell the API where it listens. See ${DOCS}.`,
      command:
        "# 1) on the server (prints the token once):\ncurl -fsSL https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh | sudo bash\n\n# 2) in the Doable environment:\nCLOUDFLARE_TUNNEL_MODE=external-host\nCLOUDFLARE_TUNNEL_AGENT_URL=http://host.docker.internal:9477\nCLOUDFLARE_TUNNEL_AGENT_TOKEN=<same token as the agent>",
    },
    {
      id: "declare-host-metrics",
      title: "Tunnel is installed on the host (connection check only)",
      detail:
        "Add `metrics: 172.17.0.1:20241` to the host's config.yml, restart cloudflared and point the API at it. Only the live connection can be verified this way.",
      command: "CLOUDFLARE_TUNNEL_MODE=external-host\nCLOUDFLARE_TUNNEL_METRICS_URL=http://host.docker.internal:20241",
    },
  ];
}

export function buildSteps(g: GuidanceInput): TunnelStep[] {
  const steps = baseSteps(g);
  // Whatever the state, a hostname that the tunnel verifiably does NOT route
  // yet gets exactly one (non-overwriting) route-dns step.
  if (g.domainAssociated === false && !steps.some((s) => s.id === "route-dns")) {
    const d = dnsStep(g);
    if (d) steps.push(d);
  }
  return steps;
}

function baseSteps(g: GuidanceInput): TunnelStep[] {
  const steps: TunnelStep[] = [];
  const validate: TunnelStep = {
    id: "validate",
    title: "Validate the configuration",
    command: `cloudflared --config ${g.configPath} tunnel ingress validate`,
  };

  switch (g.state) {
    case "connected":
      return steps;

    case "not_installed": {
      steps.push({ id: "install", title: `${where(g.mode)}: install cloudflared`, command: INSTALL_CMD });
      if (g.checks.config.state !== "ok") steps.push(...createSteps(g));
      return steps;
    }

    case "not_configured": {
      if (g.mode === null) return declarationSteps();
      steps.push(...createSteps(g));
      return steps;
    }

    case "invalid_config": {
      steps.push({
        id: "fix-config",
        title: `Fix ${g.configPath}`,
        detail: g.configErrors.length ? g.configErrors.join("; ") : "The file failed validation.",
      });
      steps.push(validate);
      return steps;
    }

    case "stopped": {
      steps.push({
        id: "start-service",
        title: `${where(g.mode)}: start the service`,
        detail: "If systemd reports the unit is not found, install it first with `sudo cloudflared service install`.",
        command: `sudo systemctl enable --now ${g.serviceName}`,
      });
      return steps;
    }

    case "disconnected": {
      steps.push({
        id: "logs",
        title: "The daemon is running but has no live connection to Cloudflare",
        detail: "Check the logs, and that outbound TCP/UDP 7844 to Cloudflare is allowed.",
        command: g.mode === "docker" ? "docker logs --tail 50 <cloudflared-container>" : `journalctl -u ${g.serviceName} -n 50 --no-pager`,
      });
      return steps;
    }

    case "running_unverified": {
      steps.push({
        id: "enable-metrics",
        title: "Running, but the connection state cannot be read",
        detail:
          "Add `metrics: 127.0.0.1:20241` to config.yml and restart cloudflared so the wizard can confirm the edge connection — or acknowledge and continue.",
      });
      return steps;
    }

    case "external_unreachable": {
      steps.push({
        id: "check-reachability",
        title: "The tunnel status source is not answering",
        detail: "Check the agent/daemon is running, the URL and token match, and the host firewall allows the Docker subnet to reach it.",
      });
      steps.push(...declarationSteps().filter((s) => (g.mode === "docker" ? s.id === "declare-docker" : s.id !== "declare-docker")));
      return steps;
    }

    case "external_unverified": {
      steps.push(...declarationSteps().filter((s) => (g.mode === "docker" ? s.id === "declare-docker" : s.id !== "declare-docker")));
      return steps;
    }
  }
}

/** login/create/route/service — only the parts that are actually missing. */
function createSteps(g: GuidanceInput): TunnelStep[] {
  const out: TunnelStep[] = [];
  const w = where(g.mode);
  if (g.checks.config.state === "missing" || g.checks.config.state === "unverified") {
    out.push({
      id: "list",
      title: `${w}: check for an existing tunnel first`,
      detail: "If a tunnel for Doable is already listed, reuse it — do not log in or create another one.",
      command: "cloudflared tunnel list",
    });
    out.push({
      id: "login",
      title: "Log in (only if ~/.cloudflared/cert.pem does not exist)",
      command: "cloudflared tunnel login",
    });
    out.push({
      id: "create",
      title: "Create the tunnel (only if none exists)",
      command: "cloudflared tunnel create doable",
    });
    out.push({
      id: "write-config",
      title: `Write ${g.configPath}`,
      detail: `Point the ingress at your origin (Traefik/Caddy). Ready-made examples: ${DOCS}.`,
    });
  }
  const d = dnsStep(g);
  if (d) out.push(d);
  if (g.checks.service.state !== "ok") {
    out.push({
      id: "install-service",
      title: "Run it as a service",
      command: `sudo cloudflared service install && sudo systemctl enable --now ${g.serviceName}`,
    });
  }
  return out;
}
