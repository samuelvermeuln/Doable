/**
 * Environment contract for the Cloudflare Tunnel integration.
 *
 *   CLOUDFLARE_TUNNEL_MODE            auto | bare-metal | docker | external-host   (default auto)
 *   CLOUDFLARE_TUNNEL_CONFIG_PATH     bare-metal config.yml        (default /etc/cloudflared/config.yml)
 *   CLOUDFLARE_TUNNEL_SERVICE_NAME    bare-metal systemd unit      (default cloudflared)
 *   CLOUDFLARE_TUNNEL_METRICS_URL     docker / external-host: cloudflared --metrics origin (…/ready)
 *   CLOUDFLARE_TUNNEL_AGENT_URL       external-host: read-only host agent origin
 *   CLOUDFLARE_TUNNEL_AGENT_TOKEN     external-host: bearer token shared with the agent (SECRET)
 *   CLOUDFLARE_TUNNEL_HOSTNAME        public hostname expected behind the tunnel
 *                                     (default: host of NEXT_PUBLIC_APP_URL / DOABLE_DOMAIN)
 *   CLOUDFLARE_TUNNEL_TIMEOUT_MS      per-request timeout, 200–15000   (default 2500)
 *   CLOUDFLARE_TUNNEL_RETRIES         extra attempts on transport errors, 0–3 (default 1)
 *   CLOUDFLARE_TUNNEL_ALLOWED_HOSTS   comma list of extra FQDNs the probes may call
 *
 * All of these are server-side only — none is exposed to the browser and the
 * agent token never appears in any API response.
 */

import { validateProbeUrl } from "./url-guard.js";
import type { TunnelMode } from "./types.js";

export interface TunnelEnv {
  mode: "auto" | TunnelMode;
  configPath: string;
  serviceName: string;
  metricsOrigin: string | null;
  agentOrigin: string | null;
  agentToken: string | null;
  expectedHostname: string | null;
  timeoutMs: number;
  retries: number;
  allowedHosts: string[];
  /** Problems with the env values themselves (surfaced to the operator). */
  problems: string[];
}

type Env = Record<string, string | undefined>;

const MODES = ["auto", "bare-metal", "docker", "external-host"] as const;

function clampInt(raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function hostFromUrlish(v: string | undefined): string | null {
  if (!v || !v.trim()) return null;
  const s = v.trim();
  try {
    return new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function readTunnelEnv(env: Env = process.env): TunnelEnv {
  const problems: string[] = [];

  const rawMode = (env.CLOUDFLARE_TUNNEL_MODE ?? "").trim().toLowerCase();
  let mode: TunnelEnv["mode"] = "auto";
  if (rawMode) {
    if ((MODES as readonly string[]).includes(rawMode)) {
      mode = rawMode as TunnelEnv["mode"];
    } else {
      problems.push(
        `CLOUDFLARE_TUNNEL_MODE="${rawMode}" is not valid (use ${MODES.join(" | ")}); falling back to auto`,
      );
    }
  }

  const allowedHosts = (env.CLOUDFLARE_TUNNEL_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const urlVar = (name: string): string | null => {
    const raw = (env[name] ?? "").trim();
    if (!raw) return null;
    const v = validateProbeUrl(raw, allowedHosts);
    if (!v.ok) {
      problems.push(`${name} rejected: ${v.reason}`);
      return null;
    }
    return v.origin;
  };

  const metricsOrigin = urlVar("CLOUDFLARE_TUNNEL_METRICS_URL");
  const agentOrigin = urlVar("CLOUDFLARE_TUNNEL_AGENT_URL");

  const agentToken = (env.CLOUDFLARE_TUNNEL_AGENT_TOKEN ?? "").trim() || null;
  if (agentOrigin && !agentToken) {
    problems.push("CLOUDFLARE_TUNNEL_AGENT_URL is set but CLOUDFLARE_TUNNEL_AGENT_TOKEN is empty");
  }

  const configPath = (env.CLOUDFLARE_TUNNEL_CONFIG_PATH ?? "").trim() || "/etc/cloudflared/config.yml";
  if (!configPath.startsWith("/") || configPath.includes("\0") || configPath.split("/").includes("..")) {
    problems.push("CLOUDFLARE_TUNNEL_CONFIG_PATH must be an absolute path without '..'");
  }

  const serviceName = (env.CLOUDFLARE_TUNNEL_SERVICE_NAME ?? "").trim() || "cloudflared";
  if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(serviceName)) {
    problems.push("CLOUDFLARE_TUNNEL_SERVICE_NAME contains invalid characters");
  }

  const expectedHostname =
    hostFromUrlish(env.CLOUDFLARE_TUNNEL_HOSTNAME) ??
    hostFromUrlish(env.NEXT_PUBLIC_APP_URL) ??
    hostFromUrlish(env.DOABLE_DOMAIN) ??
    hostFromUrlish(env.DOMAIN);

  return {
    mode,
    configPath: problems.some((p) => p.startsWith("CLOUDFLARE_TUNNEL_CONFIG_PATH"))
      ? "/etc/cloudflared/config.yml"
      : configPath,
    serviceName: /^[A-Za-z0-9_.@-]{1,64}$/.test(serviceName) ? serviceName : "cloudflared",
    metricsOrigin,
    agentOrigin,
    agentToken,
    expectedHostname,
    timeoutMs: clampInt(env.CLOUDFLARE_TUNNEL_TIMEOUT_MS, 2500, 200, 15000),
    retries: clampInt(env.CLOUDFLARE_TUNNEL_RETRIES, 1, 0, 3),
    allowedHosts,
    problems,
  };
}
