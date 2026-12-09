import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCodexBody, fetchCodexModels, parseCodexModels } from "../codex.js";
import { OAUTH_PROVIDERS, getOAuthProviderByPreset } from "../registry.js";
import { completeLogin, parseCallbackInput, refreshTokens, startLogin } from "../flow.js";

const codex = OAUTH_PROVIDERS.codex;

function jwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(claims)}.sig`;
}

/** Runs `fn` with fetch stubbed; returns what the token endpoint received. */
async function withFetch<T>(
  reply: { status?: number; json: unknown },
  fn: (calls: { url: string; init: RequestInit }[]) => Promise<T>,
): Promise<T> {
  const real = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(reply.json), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test("registry: the openai preset offers the ChatGPT login", () => {
  assert.equal(getOAuthProviderByPreset("openai")?.key, "codex");
  assert.equal(getOAuthProviderByPreset("anthropic")?.key, "claude");
  assert.equal(codex.wireApi, "responses");
  assert.ok(codex.discoverModels, "models are discovered from the account, not hardcoded");
});

test("parseCodexModels: keeps visible models, ordered by priority", () => {
  const out = parseCodexModels({
    models: [
      { slug: "b", display_name: "B", visibility: "list", priority: 2 },
      { slug: "hidden", visibility: "hide", priority: 0 },
      { slug: "a", display_name: "A", visibility: "list", priority: 1 },
      { slug: "noname", visibility: "list", priority: 3 },
    ],
  });
  assert.deepEqual(out, [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
    { id: "noname", name: "noname" },
  ]);
  assert.deepEqual(parseCodexModels({}), []);
  assert.deepEqual(parseCodexModels(null), []);
});

test("fetchCodexModels: sends account headers + client_version; null on failure", async () => {
  await withFetch({ json: { models: [{ slug: "m1", display_name: "M1", visibility: "list", priority: 1 }] } }, async (calls) => {
    const out = await fetchCodexModels("https://x.test/codex/", "tok", "acct-1");
    assert.deepEqual(out, [{ id: "m1", name: "M1" }]);
    assert.match(calls[0]!.url, /^https:\/\/x\.test\/codex\/models\?client_version=\d+\.\d+\.\d+$/);
    const h = calls[0]!.init.headers as Record<string, string>;
    assert.equal(h.authorization, "Bearer tok");
    assert.equal(h["chatgpt-account-id"], "acct-1");
  });
  await withFetch({ status: 403, json: {} }, async () => {
    assert.equal(await fetchCodexModels("https://x.test", "tok", null), null);
  });
});

test("startLogin: Codex authorize URL carries PKCE, the fixed loopback redirect and Codex params", () => {
  const { authUrl } = startLogin("codex", "user-1");
  const u = new URL(authUrl);
  assert.equal(u.origin + u.pathname, "https://auth.openai.com/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), codex.clientId);
  assert.equal(u.searchParams.get("redirect_uri"), "http://localhost:1455/auth/callback");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("scope"), "openid profile email offline_access");
  assert.equal(u.searchParams.get("originator"), "codex_cli_rs");
  assert.ok(u.searchParams.get("state"));
  // Anthropic-only param must not leak into the OpenAI URL.
  assert.equal(u.searchParams.get("code"), null);
});

test("parseCallbackInput: accepts the failed localhost callback URL", () => {
  const r = parseCallbackInput("http://localhost:1455/auth/callback?code=abc&state=xyz");
  assert.deepEqual(r, { code: "abc", state: "xyz" });
  assert.throws(() => parseCallbackInput("http://localhost:1455/auth/callback?error=access_denied"));
});

test("completeLogin: form-encoded exchange, no state field, account id + email from id_token", async () => {
  const { sessionId, authUrl } = startLogin("codex", "user-2");
  const state = new URL(authUrl).searchParams.get("state");
  const idToken = jwt({
    email: "me@example.com",
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
  });

  const out = await withFetch(
    { json: { access_token: "AT", refresh_token: "RT", expires_in: 3600, id_token: idToken } },
    async (calls) => {
      const r = await completeLogin(
        sessionId,
        `http://localhost:1455/auth/callback?code=thecode&state=${state}`,
        "user-2",
      );
      assert.equal(calls.length, 1);
      const call = calls[0]!;
      assert.equal(call.url, "https://auth.openai.com/oauth/token");
      assert.equal((call.init.headers as Record<string, string>)["Content-Type"], "application/x-www-form-urlencoded");
      const form = new URLSearchParams(String(call.init.body));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "thecode");
      assert.equal(form.get("client_id"), codex.clientId);
      assert.equal(form.get("redirect_uri"), codex.redirectUri);
      assert.ok(form.get("code_verifier"));
      assert.equal(form.has("state"), false);
      return r;
    },
  );

  assert.equal(out.tokens.accessToken, "AT");
  assert.equal(out.tokens.refreshToken, "RT");
  assert.equal(out.tokens.accountId, "acct-123");
  assert.equal(out.tokens.accountLabel, "me@example.com");
});

test("completeLogin: a session cannot be completed by another user or twice", async () => {
  const { sessionId } = startLogin("codex", "owner");
  await assert.rejects(() => completeLogin(sessionId, "code", "someone-else"), /expired/);
  await withFetch({ json: { access_token: "AT" } }, async () => {
    await completeLogin(sessionId, "code", "owner");
    await assert.rejects(() => completeLogin(sessionId, "code", "owner"), /expired/);
  });
});

test("refreshTokens: Codex refresh is form-encoded without a scope field", async () => {
  await withFetch({ json: { access_token: "AT2", refresh_token: "RT2", expires_in: 60 } }, async (calls) => {
    const t = await refreshTokens(codex, "RT");
    assert.equal(t.accessToken, "AT2");
    assert.equal(t.accountId, null); // refresh responses carry no id_token
    const form = new URLSearchParams(String(calls[0]!.init.body));
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "RT");
    assert.equal(form.has("scope"), false);
  });
});

test("Claude flow is unchanged: JSON body with state", async () => {
  const claude = OAUTH_PROVIDERS.claude;
  const { sessionId } = startLogin("claude", "u");
  await withFetch({ json: { access_token: "AT" } }, async (calls) => {
    await completeLogin(sessionId, "code123", "u");
    const call = calls[0]!;
    assert.equal((call.init.headers as Record<string, string>)["Content-Type"], "application/json");
    const body = JSON.parse(String(call.init.body)) as Record<string, string>;
    assert.equal(body.grant_type, "authorization_code");
    assert.ok(body.state);
    assert.equal(call.url, claude.tokenUrls[0]);
  });
});

test("adaptCodexBody: forces stateless streaming and drops fields the backend rejects", () => {
  const body: Record<string, unknown> = {
    model: "gpt-5-codex",
    input: [{ role: "user", content: "hi" }],
    stream: false,
    store: true,
    temperature: 0.2,
    max_output_tokens: 100,
    tools: [{ type: "function", name: "x" }],
  };
  adaptCodexBody(body);
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(typeof body.instructions, "string");
  assert.equal("temperature" in body, false);
  assert.equal("max_output_tokens" in body, false);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.ok(Array.isArray(body.tools)); // everything else is kept
});

test("adaptCodexBody: keeps caller instructions and existing include entries", () => {
  const body: Record<string, unknown> = {
    instructions: "Be terse.",
    include: ["file_search_call.results"],
  };
  adaptCodexBody(body);
  assert.equal(body.instructions, "Be terse.");
  assert.deepEqual(body.include, ["file_search_call.results", "reasoning.encrypted_content"]);
});
