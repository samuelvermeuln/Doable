/**
 * OAuth 2.0 authorization-code + PKCE flow (public client), paste-back variant.
 *
 *   startLogin()    → builds the authorize URL, remembers {verifier,state} for 10 min.
 *   completeLogin() → takes whatever the user pasted, validates `state`, exchanges
 *                     the code for tokens.
 *
 * Pending logins live in process memory: they are single-use and short-lived,
 * and the wizard talks to a single api process.
 */

import { createHash, randomBytes } from "node:crypto";
import { getOAuthProvider, type OAuthProviderDef } from "./registry.js";

const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 200;

interface PendingLogin {
  providerKey: string;
  verifier: string;
  state: string;
  userId: string;
  expiresAt: number;
}

const pending = new Map<string, PendingLogin>();

function sweep(): void {
  const now = Date.now();
  for (const [id, p] of pending) if (p.expiresAt <= now) pending.delete(id);
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  /** epoch ms; null when the vendor didn't say. */
  expiresAt: number | null;
  scopes: string[];
  accountLabel: string | null;
  /** Vendor account id some upstreams need as a header (ChatGPT workspace id). */
  accountId?: string | null;
}

export class OAuthFlowError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 401 | 422 | 429 | 502 = 400,
  ) {
    super(message);
  }
}

export function startLogin(providerKey: string, userId: string): { sessionId: string; authUrl: string } {
  const def = getOAuthProvider(providerKey);
  if (!def) throw new OAuthFlowError(`Unknown OAuth provider "${providerKey}"`, 400);

  sweep();
  if (pending.size >= MAX_PENDING) throw new OAuthFlowError("Too many pending logins, retry shortly", 429);

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(32));
  const sessionId = b64url(randomBytes(16));

  pending.set(sessionId, {
    providerKey,
    verifier,
    state,
    userId,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });

  const url = new URL(def.authorizeUrl);
  for (const [k, v] of Object.entries(def.authorizeParams ?? {})) url.searchParams.set(k, v);
  url.searchParams.set("client_id", def.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", def.redirectUri);
  url.searchParams.set("scope", def.scopes.join(" "));
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);

  return { sessionId, authUrl: url.toString() };
}

/**
 * Accepts: the full callback URL (…?code=X&state=Y), the vendor page's
 * `code#state`, or a bare code.
 */
export function parseCallbackInput(raw: string): { code: string; state: string | null } {
  const input = raw.trim();
  if (!input) throw new OAuthFlowError("Paste the callback URL or authorization code", 400);

  if (/^https?:\/\//i.test(input)) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      throw new OAuthFlowError("That doesn't look like a valid URL", 400);
    }
    const err = u.searchParams.get("error");
    if (err) {
      throw new OAuthFlowError(`Provider returned an error: ${u.searchParams.get("error_description") ?? err}`, 400);
    }
    const code = u.searchParams.get("code");
    if (!code) throw new OAuthFlowError("No authorization code found in that URL", 400);
    return { code, state: u.searchParams.get("state") };
  }

  const hash = input.indexOf("#");
  if (hash > 0) return { code: input.slice(0, hash), state: input.slice(hash + 1) || null };
  return { code: input, state: null };
}

export async function completeLogin(
  sessionId: string,
  rawInput: string,
  userId: string,
): Promise<{ def: OAuthProviderDef; tokens: OAuthTokens }> {
  sweep();
  const p = pending.get(sessionId);
  // Bound to the admin who started it; same error for unknown/expired/foreign so
  // session ids can't be probed.
  if (!p || p.userId !== userId) {
    throw new OAuthFlowError("Login session expired — start the login again", 400);
  }
  const def = getOAuthProvider(p.providerKey);
  if (!def) throw new OAuthFlowError("Unknown OAuth provider", 400);

  const { code, state } = parseCallbackInput(rawInput);
  if (state && state !== p.state) {
    throw new OAuthFlowError(
      "State mismatch — this code belongs to a different login attempt. Start again and use the newest link.",
      400,
    );
  }

  // Single-use: burn the session before the network call so a replay can't race it.
  pending.delete(sessionId);

  const tokens = await tokenRequest(def, {
    grant_type: "authorization_code",
    code,
    // Anthropic's token endpoint wants `state` echoed; RFC 6749 endpoints don't.
    ...(def.tokenEncoding === "form" ? {} : { state: p.state }),
    redirect_uri: def.redirectUri,
    client_id: def.clientId,
    code_verifier: p.verifier,
  });
  return { def, tokens };
}

export async function refreshTokens(def: OAuthProviderDef, refreshToken: string): Promise<OAuthTokens> {
  return tokenRequest(def, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: def.clientId,
    ...(def.tokenEncoding === "form" ? {} : { scope: def.scopes.join(" ") }),
  });
}

interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  account?: { email_address?: string; uuid?: string };
  id_token?: string;
  error?: string;
  error_description?: string;
}

/**
 * Reads the (unverified) claims of an id_token we just received directly from
 * the issuer over TLS. Only used for a display label and the ChatGPT account id,
 * never for authorization decisions.
 */
function idTokenInfo(idToken: string | undefined): { email: string | null; accountId: string | null } {
  const none = { email: null, accountId: null };
  if (!idToken) return none;
  try {
    const payload = idToken.split(".")[1];
    if (!payload) return none;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const auth = claims["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
    return {
      email: typeof claims.email === "string" ? claims.email : null,
      accountId: typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null,
    };
  } catch {
    return none;
  }
}

async function tokenRequest(def: OAuthProviderDef, body: Record<string, string>): Promise<OAuthTokens> {
  let lastErr: OAuthFlowError | null = null;

  for (const url of def.tokenUrls) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": def.tokenEncoding === "form" ? "application/x-www-form-urlencoded" : "application/json",
          Accept: "application/json",
        },
        body: def.tokenEncoding === "form" ? new URLSearchParams(body).toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      lastErr = new OAuthFlowError(
        `Could not reach ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
      continue; // try next host
    }

    let json: RawTokenResponse = {};
    try {
      json = (await res.json()) as RawTokenResponse;
    } catch {
      /* non-JSON error body */
    }

    if (res.ok && json.access_token) {
      const idInfo = idTokenInfo(json.id_token);
      return {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? null,
        expiresAt: typeof json.expires_in === "number" ? Date.now() + json.expires_in * 1000 : null,
        scopes: (json.scope ?? def.scopes.join(" ")).split(/[\s,]+/).filter(Boolean),
        accountLabel: json.account?.email_address ?? idInfo.email,
        accountId: idInfo.accountId,
      };
    }

    // A 4xx from a host that DID answer is authoritative (bad/expired code); don't retry elsewhere.
    if (res.status >= 400 && res.status < 500 && res.status !== 404) {
      throw new OAuthFlowError(
        json.error_description ?? json.error ?? `Token exchange rejected (HTTP ${res.status})`,
        res.status === 401 ? 401 : 422,
      );
    }
    lastErr = new OAuthFlowError(`Token endpoint ${new URL(url).host} returned HTTP ${res.status}`, 502);
  }

  throw lastErr ?? new OAuthFlowError("Token exchange failed", 502);
}
