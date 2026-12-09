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

import { fetchCodexModels } from "./codex.js";

export type OAuthProviderKey = "claude" | "codex";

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
  /** Token endpoint body encoding. Default "json" (Anthropic); OpenAI expects RFC 6749 form posts. */
  tokenEncoding?: "json" | "form";
  /** Wire protocol the engine must speak to this vendor (ai_providers.wire_api). */
  wireApi?: "responses";
  /**
   * Models this login can actually call. When set they replace the catalog
   * preset's models (a ChatGPT login can't call gpt-4o, for example). With
   * `discoverModels` this is only the fallback used when discovery fails.
   */
  models?: { id: string; name: string }[];
  /** Ask the vendor which models this account can call right now (null = unavailable). */
  discoverModels?: (accessToken: string, accountId: string | null) => Promise<{ id: string; name: string }[] | null>;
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
  codex: {
    key: "codex",
    label: "ChatGPT (Plus / Pro subscription)",
    presetId: "openai",
    providerType: "openai",
    // The ChatGPT backend behind OpenAI's Codex CLI. It speaks the Responses
    // API only (the proxy adds the headers/body fields it requires).
    upstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrls: ["https://auth.openai.com/oauth/token"],
    // The Codex CLI's public PKCE client. OpenAI only registers this exact
    // loopback redirect for it, so the page after sign-in will fail to load —
    // the operator copies that address back (paste-back flow).
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    redirectUri: "http://localhost:1455/auth/callback",
    scopes: ["openid", "profile", "email", "offline_access"],
    authorizeParams: {
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
    },
    tokenEncoding: "form",
    wireApi: "responses",
    // Fallbacks only: the real list is fetched from the account after login.
    defaultModel: "gpt-5.5",
    models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
    discoverModels: (token, accountId) =>
      fetchCodexModels("https://chatgpt.com/backend-api/codex", token, accountId),
    notice:
      "Uses your ChatGPT subscription through OpenAI's Codex CLI login (an undocumented endpoint). OpenAI's terms may restrict this outside their own apps, and it can change or stop working without notice — use at your own risk. After you sign in, the browser shows a page that fails to load (localhost:1455): that's expected — copy the full address from the address bar and paste it below. API key remains the supported option.",
  },
};

export function getOAuthProvider(key: string): OAuthProviderDef | null {
  return (OAUTH_PROVIDERS as Record<string, OAuthProviderDef>)[key] ?? null;
}

export function getOAuthProviderByPreset(presetId: string): OAuthProviderDef | null {
  return Object.values(OAUTH_PROVIDERS).find((p) => p.presetId === presetId) ?? null;
}
