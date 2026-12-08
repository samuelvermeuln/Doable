-- 103_llm_oauth.sql
-- "Login in the browser" (OAuth) as an alternative to API keys for LLM providers.
--
-- ai_providers.auth_type  : 'api_key' (default, unchanged behaviour) | 'oauth'
-- ai_provider_oauth       : one row per oauth-authenticated provider. Tokens are
--                           stored ENCRYPTED (pgp_sym_encrypt, same key as the
--                           api key columns) as a JSON blob
--                           {accessToken, refreshToken, expiresAt, ...}. Kept in a
--                           separate table so `SELECT * FROM ai_providers` (used by
--                           several list endpoints) can never leak the ciphertext.
--
-- The api never hands these tokens to the AI engine: it routes the engine to a
-- local proxy (/__llm-oauth/<providerId>) that injects/refreshes the token.

ALTER TABLE ai_providers
  ADD COLUMN IF NOT EXISTS auth_type text NOT NULL DEFAULT 'api_key',
  -- Workspace copies of a platform-default oauth provider (see cloneProvider)
  -- point at the row that owns the tokens instead of duplicating them: refresh
  -- tokens rotate, so two independent copies would invalidate each other.
  ADD COLUMN IF NOT EXISTS oauth_credentials_from uuid REFERENCES ai_providers(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_providers_auth_type_check'
  ) THEN
    ALTER TABLE ai_providers
      ADD CONSTRAINT ai_providers_auth_type_check CHECK (auth_type IN ('api_key', 'oauth'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ai_provider_oauth (
  provider_id           uuid PRIMARY KEY REFERENCES ai_providers(id) ON DELETE CASCADE,
  oauth_provider        text NOT NULL,
  encrypted_credentials text NOT NULL,
  expires_at            timestamptz,
  account_label         text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
