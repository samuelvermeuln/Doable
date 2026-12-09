/**
 * Client + strict validator for the read-only host agent
 * (deployment/cloudflare-tunnel-agent/doable-tunnel-agent.py).
 *
 * The agent exposes exactly one endpoint — GET /v1/status — guarded by a
 * bearer token. Its JSON is validated field-by-field here: anything that does
 * not match the contract is treated as "agent answered garbage", never as
 * "tunnel healthy".
 */

import { getJson, type FetchLike } from "./http.js";
import type { AgentStatus } from "./types.js";

export type AgentResult =
  | { ok: true; status: AgentStatus }
  | { ok: false; reason: "timeout" | "network" | "unauthorized" | "bad_response" | "too_large"; detail: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v.slice(0, 256) : null);
const boolOr = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);

export function parseAgentStatus(json: unknown): AgentStatus | null {
  if (!isObj(json) || json.version !== 1) return null;
  const { binary, config, service, connection } = json as Record<string, unknown>;
  if (!isObj(binary) || !isObj(config) || !isObj(service) || !isObj(connection)) return null;
  if (typeof binary.installed !== "boolean") return null;
  if (typeof config.exists !== "boolean" || typeof config.valid !== "boolean") return null;
  if (typeof service.active !== "boolean") return null;

  const list = (v: unknown, max: number): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max).map((s) => s.slice(0, 256)) : [];

  const rc = connection.readyConnections;
  return {
    version: 1,
    binary: {
      installed: binary.installed,
      path: strOrNull(binary.path),
      version: strOrNull(binary.version),
    },
    config: {
      exists: config.exists,
      valid: config.valid,
      errors: list(config.errors, 10),
      tunnelId: strOrNull(config.tunnelId),
      hostnames: list(config.hostnames, 50),
      credentialsFilePresent: boolOr(config.credentialsFilePresent, false),
    },
    service: {
      name: strOrNull(service.name) ?? "cloudflared",
      active: service.active,
      enabled: typeof service.enabled === "boolean" ? service.enabled : null,
      state: strOrNull(service.state),
      via: service.via === "systemd" || service.via === "process" || service.via === "metrics" ? service.via : null,
      discovered: boolOr(service.discovered, false),
      tried: list(service.tried, 8),
    },
    connection: {
      checked: boolOr(connection.checked, false),
      readyConnections: typeof rc === "number" && Number.isInteger(rc) && rc >= 0 ? rc : null,
    },
  };
}

export async function fetchAgentStatus(
  origin: string,
  token: string,
  opts: { timeoutMs: number; retries: number; fetchImpl?: FetchLike },
): Promise<AgentResult> {
  const res = await getJson(origin, "/v1/status", {
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    headers: { authorization: `Bearer ${token}` },
    fetchImpl: opts.fetchImpl,
  });
  if (!res.ok) return res;
  const status = parseAgentStatus(res.json);
  if (!status) return { ok: false, reason: "bad_response", detail: "agent response did not match the v1 contract" };
  return { ok: true, status };
}
