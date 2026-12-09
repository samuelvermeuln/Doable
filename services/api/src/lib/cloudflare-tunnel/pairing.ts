/**
 * One-time pairing between the setup wizard and the host agent.
 *
 * Goal: the operator runs ONE command on the server; the agent token reaches the
 * API without anybody copying it into the Dokploy environment.
 *
 *   1. An authenticated platform admin asks for a pairing code (10 min, single use).
 *      Only the SHA-256 of the code is stored.
 *   2. `install.sh --pair <code> --api <url>` runs on the host, installs/refreshes
 *      the agent and POSTs { code, token } to /api/setup/cloudflare/pair.
 *   3. The API checks the code (constant time, not expired, not used), burns it,
 *      and stores the token ENCRYPTED. The token is never returned by any route.
 *
 * What pairing does NOT do: it does not let anyone supply a URL (the agent
 * address stays the fixed `host.docker.internal:9477`, so the SSRF guard keeps
 * working), and it does not run anything on the host.
 *
 * Pure helpers only; persistence lives in routes/setup.ts + routes/cloudflare-pair.ts.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const PAIR_TTL_MS = 10 * 60 * 1000;
export const PAIRED_AGENT_URL = "http://host.docker.internal:9477";
export const CONFIG_PAIR_CODE = "setup.cloudflare_pair";
export const CONFIG_PAIRED_SECRET = "setup.cloudflare_agent_token";
export const CONFIG_PAIRED_AT = "setup.cloudflare_paired_at";

export interface StoredPairCode {
  hash: string;
  expiresAt: number;
}

export function newPairCode(): string {
  // 128 bits, grouped for easier reading/typing: XXXX-XXXX-…
  return randomBytes(16).toString("hex").replace(/(.{4})(?=.)/g, "$1-");
}

export function hashPairCode(code: string): string {
  return createHash("sha256").update(code.trim().toLowerCase()).digest("hex");
}

export function makeStoredPairCode(code: string, now: number = Date.now()): StoredPairCode {
  return { hash: hashPairCode(code), expiresAt: now + PAIR_TTL_MS };
}

export function parseStoredPairCode(v: unknown): StoredPairCode | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return typeof o.hash === "string" && /^[0-9a-f]{64}$/.test(o.hash) && typeof o.expiresAt === "number"
    ? { hash: o.hash, expiresAt: o.expiresAt }
    : null;
}

export type PairCheck = "ok" | "none" | "expired" | "invalid";

export function checkPairCode(stored: StoredPairCode | null, code: unknown, now: number = Date.now()): PairCheck {
  if (!stored) return "none";
  if (typeof code !== "string" || code.length < 16 || code.length > 64) return "invalid";
  if (now > stored.expiresAt) return "expired";
  const a = Buffer.from(hashPairCode(code), "hex");
  const b = Buffer.from(stored.hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b) ? "ok" : "invalid";
}

/** Same shape the agent installer generates (openssl/secrets hex); generous but bounded. */
export function isValidAgentToken(t: unknown): t is string {
  return typeof t === "string" && /^[A-Za-z0-9._~+=-]{32,200}$/.test(t);
}

/**
 * Environment seen by the tunnel status logic. A paired token fills in ONLY
 * what the operator did not set explicitly: explicit env always wins, and a
 * mode other than `auto`/`external-host` (docker, bare-metal) is never overridden.
 */
export function applyPairedAgent(env: NodeJS.ProcessEnv, pairedToken: string | null): NodeJS.ProcessEnv {
  if (!pairedToken) return env;
  const mode = (env.CLOUDFLARE_TUNNEL_MODE ?? "auto").trim().toLowerCase() || "auto";
  if (mode !== "auto" && mode !== "external-host") return env;
  if (env.CLOUDFLARE_TUNNEL_AGENT_URL || env.CLOUDFLARE_TUNNEL_METRICS_URL) return env;
  return {
    ...env,
    CLOUDFLARE_TUNNEL_MODE: "external-host",
    CLOUDFLARE_TUNNEL_AGENT_URL: PAIRED_AGENT_URL,
    CLOUDFLARE_TUNNEL_AGENT_TOKEN: env.CLOUDFLARE_TUNNEL_AGENT_TOKEN || pairedToken,
  };
}

/** Public base URL the installer must call back (https required except for localhost). */
export function pickPublicOrigin(env: NodeJS.ProcessEnv, headers: Headers, requestUrl: string): string | null {
  const candidates: Array<string | undefined> = [env.NEXT_PUBLIC_APP_URL, env.APP_URL];
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (host) candidates.push(`${headers.get("x-forwarded-proto") ?? new URL(requestUrl).protocol.replace(":", "")}://${host}`);
  for (const c of candidates) {
    if (!c) continue;
    try {
      const u = new URL(c);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      if ((u.protocol === "https:" || (u.protocol === "http:" && local)) && !u.username && !u.password) return u.origin;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

export const INSTALL_URL =
  "https://raw.githubusercontent.com/samuelvermeuln/Doable/main/deployment/cloudflare-tunnel-agent/install.sh";

export function buildPairCommand(code: string, apiOrigin: string): string {
  // The domain is passed along so the installer can create the tunnel without asking.
  let host = "";
  try {
    const h = new URL(apiOrigin).hostname;
    if (h !== "localhost" && h !== "127.0.0.1" && /^[A-Za-z0-9.-]+$/.test(h)) host = ` --hostname ${h}`;
  } catch {
    /* no hostname hint */
  }
  return `curl -fsSL ${INSTALL_URL} | sudo bash -s -- --pair ${code} --api ${apiOrigin}${host}`;
}

/** Tiny in-memory failure throttle for the unauthenticated pair endpoint. */
export function makeThrottle(maxFailures: number, windowMs: number, now: () => number = Date.now) {
  let fails: number[] = [];
  return {
    blocked(): boolean {
      const t = now();
      fails = fails.filter((x) => t - x < windowMs);
      return fails.length >= maxFailures;
    },
    fail(): void {
      fails.push(now());
    },
    reset(): void {
      fails = [];
    },
  };
}
