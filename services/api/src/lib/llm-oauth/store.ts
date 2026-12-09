/**
 * Persistence + refresh of OAuth credentials for ai_providers rows with
 * auth_type='oauth', plus the helpers that point the AI engine at the local
 * proxy instead of the vendor.
 *
 * Tokens are encrypted with the same pgp_sym_encrypt key as API keys and kept in
 * ai_provider_oauth (never in ai_providers, so list endpoints can't leak them).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "../../db/index.js";
import { ENCRYPTION_KEY, INTERNAL_SECRET } from "../secrets.js";
import { getOAuthProvider, type OAuthProviderDef } from "./registry.js";
import { refreshTokens, type OAuthTokens } from "./flow.js";

/** Refresh this long before the access token actually expires. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

interface StoredCredentials {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  scopes: string[];
  accountId?: string | null;
}

export async function saveCredentials(
  providerId: string,
  def: OAuthProviderDef,
  tokens: OAuthTokens,
): Promise<void> {
  const blob: StoredCredentials = {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    scopes: tokens.scopes,
    accountId: tokens.accountId ?? null,
  };
  const expiresAt = tokens.expiresAt ? new Date(tokens.expiresAt) : null;
  await sql`
    INSERT INTO ai_provider_oauth (provider_id, oauth_provider, encrypted_credentials, expires_at, account_label)
    VALUES (
      ${providerId}, ${def.key},
      pgp_sym_encrypt(${JSON.stringify(blob)}, ${ENCRYPTION_KEY}),
      ${expiresAt}, ${tokens.accountLabel}
    )
    ON CONFLICT (provider_id) DO UPDATE SET
      oauth_provider = EXCLUDED.oauth_provider,
      encrypted_credentials = EXCLUDED.encrypted_credentials,
      expires_at = EXCLUDED.expires_at,
      account_label = COALESCE(EXCLUDED.account_label, ai_provider_oauth.account_label),
      updated_at = now()
  `;
}

/**
 * Models this login can call: asked from the vendor when it has a listing
 * endpoint (the catalog goes stale), else the registry's static list.
 * Empty when the vendor has no login-specific model set.
 */
export async function resolveLoginModels(
  def: OAuthProviderDef,
  accessToken: string,
  accountId: string | null,
): Promise<{ id: string; name: string }[]> {
  if (def.discoverModels) {
    const live = await def.discoverModels(accessToken, accountId);
    if (live && live.length > 0) return live;
  }
  return def.models ?? [];
}

/**
 * Per-vendor settings a freshly created login-backed provider needs: the wire
 * protocol the engine must use and the models this login can actually call
 * (replacing the catalog preset's API-key models).
 */
export async function applyLoginDefaults(
  providerId: string,
  def: OAuthProviderDef,
  models: { id: string; name: string }[] = def.models ?? [],
): Promise<void> {
  if (def.wireApi) {
    await sql`UPDATE ai_providers SET wire_api = ${def.wireApi} WHERE id = ${providerId}`;
  }
  if (models.length > 0) {
    await sql`DELETE FROM ai_provider_models WHERE provider_id = ${providerId}`;
    for (const m of models) {
      await sql`
        INSERT INTO ai_provider_models (provider_id, model_id, display_name, supports_tools, supports_vision)
        VALUES (${providerId}, ${m.id}, ${m.name}, true, false)
        ON CONFLICT (provider_id, model_id) DO NOTHING
      `;
    }
  }
}

/** Provider row that owns the tokens (itself, or the platform-default it was cloned from). */
async function credentialOwner(providerId: string): Promise<string> {
  const [row] = await sql<{ owner: string }[]>`
    SELECT COALESCE(oauth_credentials_from, id) AS owner FROM ai_providers WHERE id = ${providerId}
  `;
  return row?.owner ?? providerId;
}

async function loadCredentials(
  ownerId: string,
): Promise<{ def: OAuthProviderDef; creds: StoredCredentials } | null> {
  const [row] = await sql<{ oauth_provider: string; creds: string }[]>`
    SELECT oauth_provider, pgp_sym_decrypt(encrypted_credentials::bytea, ${ENCRYPTION_KEY}) AS creds
    FROM ai_provider_oauth WHERE provider_id = ${ownerId}
  `;
  if (!row) return null;
  const def = getOAuthProvider(row.oauth_provider);
  if (!def) return null;
  return { def, creds: JSON.parse(row.creds) as StoredCredentials };
}

// One refresh at a time per provider: refresh tokens are usually single-use, so
// two concurrent chat requests refreshing in parallel would invalidate each other.
const refreshing = new Map<string, Promise<StoredCredentials>>();

async function refreshStored(
  providerId: string,
  def: OAuthProviderDef,
  creds: StoredCredentials,
): Promise<StoredCredentials> {
  const inFlight = refreshing.get(providerId);
  if (inFlight) return inFlight;

  const job = (async () => {
    if (!creds.refreshToken) throw new Error("No refresh token — reconnect the provider");
    const t = await refreshTokens(def, creds.refreshToken);
    await saveCredentials(providerId, def, {
      ...t,
      // Some vendors omit a new refresh token when it isn't rotated.
      refreshToken: t.refreshToken ?? creds.refreshToken,
      // A refresh response usually carries no id_token: keep the known account.
      accountId: t.accountId ?? creds.accountId ?? null,
    });
    return {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken ?? creds.refreshToken,
      expiresAt: t.expiresAt,
      scopes: t.scopes,
      accountId: t.accountId ?? creds.accountId ?? null,
    };
  })().finally(() => refreshing.delete(providerId));

  refreshing.set(providerId, job);
  return job;
}

/**
 * A valid access token for the provider, refreshing it when (nearly) expired.
 * `forceRefresh` is used after the vendor answered 401.
 */
export async function getAccessToken(
  providerId: string,
  opts: { forceRefresh?: boolean } = {},
): Promise<{ def: OAuthProviderDef; accessToken: string; accountId: string | null } | null> {
  const ownerId = await credentialOwner(providerId);
  const loaded = await loadCredentials(ownerId);
  if (!loaded) return null;
  let { creds } = loaded;

  const nearExpiry = creds.expiresAt !== null && creds.expiresAt - Date.now() < REFRESH_SKEW_MS;
  if (opts.forceRefresh || nearExpiry) {
    try {
      creds = await refreshStored(ownerId, loaded.def, creds);
    } catch (err) {
      console.error(`[llm-oauth] refresh failed for provider ${ownerId}:`, err instanceof Error ? err.message : err);
      // Still-valid token: keep using it. Expired: surface as "no token" so the
      // caller returns a clear 401 and the admin can reconnect.
      if (opts.forceRefresh || (creds.expiresAt !== null && creds.expiresAt <= Date.now())) {
        await sql`
          UPDATE ai_providers SET is_valid = false, updated_at = now()
          WHERE id = ${ownerId} OR oauth_credentials_from = ${ownerId}
        `;
        return null;
      }
    }
  }
  return { def: loaded.def, accessToken: creds.accessToken, accountId: creds.accountId ?? null };
}

// ─── Local proxy wiring ───────────────────────────────────────────────────

/** Secret the engine presents to the local proxy (proves the call is ours, not a stray container's). */
export function proxyKeyFor(providerId: string): string {
  return createHmac("sha256", INTERNAL_SECRET).update(`llm-oauth:${providerId}`).digest("hex");
}

export function verifyProxyKey(providerId: string, presented: string | undefined): boolean {
  if (!presented) return false;
  const a = Buffer.from(proxyKeyFor(providerId));
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function proxyBaseUrlFor(providerId: string): string {
  const port = process.env.API_PORT ?? process.env.PORT ?? "4000";
  return `http://127.0.0.1:${port}/__llm-oauth/${providerId}`;
}

/**
 * For auth_type='oauth' providers, swap the real endpoint/credentials for the
 * local proxy ones so every consumer (chat engine, suggestions, validate,
 * model discovery) transparently goes through token injection/refresh.
 * api-key providers are returned untouched.
 */
export function withOAuthProxy<
  T extends { row: { id: string; auth_type?: string | null; base_url: string }; apiKey: string | null; bearerToken: string | null },
>(data: T): T {
  if (data.row.auth_type !== "oauth") return data;
  return {
    ...data,
    row: { ...data.row, base_url: proxyBaseUrlFor(data.row.id) },
    apiKey: proxyKeyFor(data.row.id),
    bearerToken: null,
  };
}
