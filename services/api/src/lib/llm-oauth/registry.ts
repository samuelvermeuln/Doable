/**
 * LLM "login in the browser" (OAuth) provider registry.
 *
 * Each entry describes a vendor OAuth app (public PKCE client) whose login
 * yields tokens that can call that vendor's inference API on the user's
 * subscription instead of a metered API key.
 *
 * Flow is the remote-friendly "paste the callback" variant: the Doable server
 * is not on the user's machine, so a localhost redirect can never reach it.
 * The user opens the authorize URL, signs in, then pastes back either the
 * `code#state` shown by the vendor's callback page, or the full redirect URL
 * (even if the browser shows "localhost not found").
 *
 * NOTE: these are the vendors' own first-party CLI client ids. Using
 * subscription tokens outside the vendor's own apps may be restricted by their
 * terms of service — the setup UI surfaces a notice to the operator.
 */

export type OAuthProviderKey = "claude";

export interface OAuthProviderDef {
  key: OAuthProviderKey;
  /** Human label for the UI. */
  label: string;
  /** Catalog preset id (packages/shared) this login belongs to. */
  presetId: string;
  /** ai_providers.provider_type to create. */
  providerType: "anthropic" | "openai";
  /** Real upstream API base (the engine is pointed at the local proxy instead). */
  upstreamBaseUrl: string;
  authorizeUrl: string;
  /** Tried in order until one answers (vendors migrated hosts over time). */
  tokenUrls: string[];
  clientId: string;
  redirectUri: string;
  scopes: string[];
  /** Extra query params on the authorize URL. */
  authorizeParams?: Record<string, string>;
  /** Model used when the wizard doesn't send one. */
  defaultModel: string;
  /** Warning shown to the operator before they connect. */
  notice: string;
}

export const OAUTH_PROVIDERS: Record<OAuthProviderKey, OAuthProviderDef> = {
  claude: {
    key: "claude",
    label: "Claude (Pro / Max subscription)",
    presetId: "anthropic",
    providerType: "anthropic",
    upstreamBaseUrl: "https://api.anthropic.com",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrls: [
      "https://platform.claude.com/v1/oauth/token",
      "https://console.anthropic.com/v1/oauth/token",
    ],
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    scopes: [
      "org:create_api_key",
      "user:profile",
      "user:inference",
      "user:sessions:claude_code",
      "user:mcp_servers",
    ],
    authorizeParams: { code: "true" },
    defaultModel: "claude-sonnet-4-5",
    notice:
      "Uses your Claude subscription through Anthropic's Claude Code login. Anthropic's terms may restrict using subscription tokens outside their own apps, and access can be limited or revoked — use at your own risk. API key remains available as the supported option.",
  },
};

export function getOAuthProvider(key: string): OAuthProviderDef | null {
  return (OAUTH_PROVIDERS as Record<string, OAuthProviderDef>)[key] ?? null;
}

export function getOAuthProviderByPreset(presetId: string): OAuthProviderDef | null {
  return Object.values(OAUTH_PROVIDERS).find((p) => p.presetId === presetId) ?? null;
}
