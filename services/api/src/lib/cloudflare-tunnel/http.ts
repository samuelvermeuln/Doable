/**
 * Tiny, hardened HTTP GET used by the tunnel probes.
 *
 * Guarantees: fixed path allow-list, no redirects followed, per-attempt
 * timeout, bounded retries on transport errors / 5xx, response body capped.
 * Targets are origins already vetted by url-guard.ts.
 */

export type HttpFailure = "timeout" | "network" | "unauthorized" | "bad_response" | "too_large";

export type HttpResult =
  | { ok: true; status: number; json: unknown }
  | { ok: false; reason: HttpFailure; detail: string };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const ALLOWED_PATHS = new Set(["/ready", "/v1/status"]);
const MAX_BODY_BYTES = 64 * 1024;

export interface GetJsonOptions {
  timeoutMs: number;
  retries: number;
  headers?: Record<string, string>;
  /** Statuses whose body is a meaningful answer (e.g. 503 from /ready). */
  okStatuses?: number[];
  fetchImpl?: FetchLike;
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return await res.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function getJson(
  origin: string,
  path: string,
  opts: GetJsonOptions,
): Promise<HttpResult> {
  if (!ALLOWED_PATHS.has(path)) {
    return { ok: false, reason: "bad_response", detail: `path ${path} is not allowed` };
  }
  const okStatuses = opts.okStatuses ?? [200];
  const doFetch: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const attempts = Math.max(0, opts.retries) + 1;
  let last: HttpResult = { ok: false, reason: "network", detail: "no attempt made" };

  for (let i = 0; i < attempts; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
    try {
      const res = await doFetch(origin + path, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json", ...(opts.headers ?? {}) },
        signal: ctrl.signal,
      });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, reason: "unauthorized", detail: `HTTP ${res.status}` };
      }
      const text = await readCapped(res, MAX_BODY_BYTES);
      if (text === null) {
        return { ok: false, reason: "too_large", detail: "response exceeded size limit" };
      }
      if (!okStatuses.includes(res.status)) {
        last = { ok: false, reason: "bad_response", detail: `HTTP ${res.status}` };
        if (res.status >= 500) continue; // transient — retry
        return last;
      }
      try {
        return { ok: true, status: res.status, json: text ? JSON.parse(text) : {} };
      } catch {
        return { ok: false, reason: "bad_response", detail: "response was not JSON" };
      }
    } catch (err) {
      const aborted = (err as { name?: string })?.name === "AbortError";
      last = aborted
        ? { ok: false, reason: "timeout", detail: `no answer within ${opts.timeoutMs} ms` }
        : { ok: false, reason: "network", detail: (err as Error)?.message?.slice(0, 160) || "connection failed" };
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

/** cloudflared GET /ready → { status, readyConnections, connectorId }. */
export function parseReady(json: unknown): number | null {
  if (!json || typeof json !== "object") return null;
  const n = (json as { readyConnections?: unknown }).readyConnections;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}
