/**
 * Local reverse proxy for ai_providers with auth_type='oauth'.
 *
 *   engine ──(x-api-key: HMAC)──▶ /__llm-oauth/:providerId/<vendor path>
 *                                   │  verify HMAC, load+refresh OAuth token
 *                                   ▼
 *                              vendor API (Authorization: Bearer <token>)
 *
 * The AI engine (BYOK / Copilot SDK) only knows "base URL + API key", so
 * routing it here keeps tokens inside the api process and gives one place for
 * refresh-on-expiry and the vendor-specific request tweaks.
 *
 * Mounted without session auth (like /__gemini-proxy): callers are the api's
 * own engine on 127.0.0.1, authenticated by the per-provider HMAC key.
 */

import { Hono } from "hono";
import { getAccessToken, verifyProxyKey } from "../lib/llm-oauth/store.js";
import type { OAuthProviderDef } from "../lib/llm-oauth/registry.js";
import { adaptCodexBody } from "../lib/llm-oauth/codex.js";

export const llmOauthProxyRoutes = new Hono({ strict: false });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Request headers never forwarded upstream (hop-by-hop, ours, or replaced). */
const DROP_REQ_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding", "accept-encoding",
  "x-api-key", "authorization", "cookie", "x-forwarded-for", "x-forwarded-host",
  "x-forwarded-proto", "x-real-ip", "forwarded", "via",
]);

/** Response headers that no longer describe the (already decoded) body. */
const DROP_RES_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

/**
 * Anthropic only accepts subscription (OAuth) tokens for requests that identify
 * as Claude Code: the system prompt must open with the Claude Code line.
 */
function injectClaudeCodeSystem(body: Record<string, unknown>): void {
  const marker = { type: "text", text: CLAUDE_CODE_SYSTEM };
  const sys = body.system;
  if (sys === undefined || sys === null || sys === "") {
    body.system = [marker];
  } else if (typeof sys === "string") {
    if (!sys.startsWith(CLAUDE_CODE_SYSTEM)) body.system = [marker, { type: "text", text: sys }];
  } else if (Array.isArray(sys)) {
    const first = sys[0] as { text?: string } | undefined;
    if (!first || typeof first.text !== "string" || !first.text.startsWith(CLAUDE_CODE_SYSTEM)) {
      body.system = [marker, ...sys];
    }
  }
}

function buildUpstreamHeaders(
  incoming: Headers,
  def: OAuthProviderDef,
  accessToken: string,
  accountId: string | null,
): Headers {
  const h = new Headers();
  incoming.forEach((value, key) => {
    if (!DROP_REQ_HEADERS.has(key.toLowerCase())) h.set(key, value);
  });
  h.set("authorization", `Bearer ${accessToken}`);
  if (def.providerType === "anthropic") {
    if (!h.has("anthropic-version")) h.set("anthropic-version", "2023-06-01");
    const beta = new Set(
      (h.get("anthropic-beta") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    );
    beta.add(ANTHROPIC_OAUTH_BETA);
    h.set("anthropic-beta", [...beta].join(","));
  }
  if (def.key === "codex") {
    h.set("originator", "codex_cli_rs");
    h.set("accept", "text/event-stream");
    if (accountId) h.set("chatgpt-account-id", accountId);
  }
  return h;
}

llmOauthProxyRoutes.all("/:providerId/*", async (c) => {
  const providerId = c.req.param("providerId");
  if (!UUID_RE.test(providerId)) return c.json({ error: "Not found" }, 404);

  const presented =
    c.req.header("x-api-key") ?? c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!verifyProxyKey(providerId, presented)) return c.json({ error: "Unauthorized" }, 401);

  const first = await getAccessToken(providerId);
  if (!first) {
    return c.json({ error: "OAuth login expired or missing — reconnect this provider in AI settings" }, 401);
  }
  const { def } = first;

  // The ChatGPT backend has no /models listing. Answer locally so provider
  // validation / model discovery work and show the models this login can call.
  if (def.key === "codex" && c.req.method === "GET" && /\/models\/?$/.test(new URL(c.req.url).pathname)) {
    return c.json({
      object: "list",
      data: (def.models ?? []).map((m) => ({ id: m.id, object: "model", owned_by: "openai" })),
    });
  }

  // Path after /__llm-oauth/<id>, query preserved.
  const prefix = `/__llm-oauth/${providerId}`;
  const url = new URL(c.req.url);
  const rest = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
  const target = `${def.upstreamBaseUrl.replace(/\/$/, "")}${rest}${url.search}`;

  const method = c.req.method;
  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await c.req.text();
    if (def.providerType === "anthropic" && body) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        injectClaudeCodeSystem(parsed);
        body = JSON.stringify(parsed);
      } catch {
        /* not JSON — forward untouched */
      }
    }
    if (def.key === "codex" && body) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        adaptCodexBody(parsed);
        body = JSON.stringify(parsed);
      } catch {
        /* not JSON — forward untouched */
      }
    }
  }

  const doFetch = (token: string, accountId: string | null) =>
    fetch(target, {
      method,
      headers: buildUpstreamHeaders(c.req.raw.headers, def, token, accountId),
      body,
      signal: c.req.raw.signal,
    });

  let upstream: Response;
  try {
    upstream = await doFetch(first.accessToken, first.accountId);
    // Token revoked/expired earlier than expected → refresh once and retry.
    if (upstream.status === 401) {
      const second = await getAccessToken(providerId, { forceRefresh: true });
      if (!second) {
        return c.json({ error: "OAuth login expired — reconnect this provider in AI settings" }, 401);
      }
      upstream = await doFetch(second.accessToken, second.accountId);
    }
  } catch (err) {
    return c.json({ error: `Upstream unreachable: ${err instanceof Error ? err.message : String(err)}` }, 502);
  }

  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!DROP_RES_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  return new Response(upstream.body, { status: upstream.status, headers });
});
