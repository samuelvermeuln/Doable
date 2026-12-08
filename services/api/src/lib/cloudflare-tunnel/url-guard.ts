/**
 * SSRF guard for the operator-configured tunnel status URLs
 * (CLOUDFLARE_TUNNEL_METRICS_URL / CLOUDFLARE_TUNNEL_AGENT_URL).
 *
 * These URLs come from the environment, never from a request or the database,
 * so an attacker with API access cannot choose them. The guard is defence in
 * depth against a mistyped / poisoned env value turning the status probe into
 * a request to a cloud metadata service or an arbitrary internet host:
 *
 *   - http(s) only, no credentials, no path/query/fragment (probe paths are
 *     fixed in code),
 *   - literal IPs must be loopback or RFC1918 (public / link-local rejected),
 *   - names must be a single label (docker service name), one of a few known
 *     container-host aliases, or explicitly allow-listed by the operator.
 */

export interface ProbeUrlOk {
  ok: true;
  /** Normalised origin, no trailing slash. */
  origin: string;
}
export interface ProbeUrlBad {
  ok: false;
  reason: string;
}

const KNOWN_HOST_ALIASES = new Set([
  "localhost",
  "host.docker.internal",
  "host.containers.internal",
  "gateway.docker.internal",
]);

// Cloud metadata endpoints reachable by bare name / well-known FQDN.
const DENIED_NAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

function parseIPv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function ipv4Allowed(p: number[]): boolean {
  const [a, b] = p as [number, number];
  if (a === 127) return true; // loopback
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false; // public, 0.0.0.0, 169.254/16 (metadata), 100.64/10, multicast…
}

export function validateProbeUrl(
  raw: string,
  allowedHosts: readonly string[] = [],
): ProbeUrlOk | ProbeUrlBad {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: "only http:// and https:// are allowed" };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "credentials in the URL are not allowed" };
  }
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) {
    return { ok: false, reason: "give only scheme://host:port (probe paths are fixed)" };
  }

  let host = u.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return { ok: false, reason: "empty host" };

  if (host.startsWith("[")) {
    // IPv6 literal. Only loopback is accepted.
    if (host === "[::1]") return { ok: true, origin: u.origin };
    return { ok: false, reason: "IPv6 literals other than ::1 are not allowed" };
  }

  const v4 = parseIPv4(host);
  if (v4) {
    return ipv4Allowed(v4)
      ? { ok: true, origin: u.origin }
      : { ok: false, reason: "IP address must be loopback or private (RFC1918)" };
  }

  if (DENIED_NAMES.has(host)) {
    return { ok: false, reason: "host is a cloud metadata endpoint" };
  }
  const allow = allowedHosts.map((h) => h.toLowerCase());
  if (allow.includes(host)) return { ok: true, origin: u.origin };
  if (KNOWN_HOST_ALIASES.has(host)) return { ok: true, origin: u.origin };
  if (!host.includes(".")) return { ok: true, origin: u.origin }; // docker service name
  return {
    ok: false,
    reason:
      "hostname must be a docker service name or host alias; add it to CLOUDFLARE_TUNNEL_ALLOWED_HOSTS to allow it",
  };
}
