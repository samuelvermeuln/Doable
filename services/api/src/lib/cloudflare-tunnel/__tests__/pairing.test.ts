import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PAIRED_AGENT_URL,
  PAIR_TTL_MS,
  applyPairedAgent,
  buildPairCommand,
  checkPairCode,
  isValidAgentToken,
  makeStoredPairCode,
  makeThrottle,
  newPairCode,
  parseStoredPairCode,
  pickPublicOrigin,
} from "../pairing.js";

const TOKEN = "a".repeat(64);

test("pair code: random, single format, only its hash is stored", () => {
  const a = newPairCode();
  const b = newPairCode();
  assert.notEqual(a, b);
  assert.match(a, /^([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
  const stored = makeStoredPairCode(a, 1000);
  assert.ok(!JSON.stringify(stored).includes(a));
  assert.equal(stored.expiresAt, 1000 + PAIR_TTL_MS);
});

test("pair code: accepts the right code inside the window", () => {
  const code = newPairCode();
  const stored = makeStoredPairCode(code, 0);
  assert.equal(checkPairCode(stored, code, 1000), "ok");
  assert.equal(checkPairCode(stored, code.toUpperCase(), 1000), "ok"); // hex is case-insensitive
});

test("pair code: wrong, expired, missing and malformed are all refused", () => {
  const code = newPairCode();
  const stored = makeStoredPairCode(code, 0);
  assert.equal(checkPairCode(stored, newPairCode(), 1000), "invalid");
  assert.equal(checkPairCode(stored, code, PAIR_TTL_MS + 1), "expired");
  assert.equal(checkPairCode(null, code, 0), "none");
  assert.equal(checkPairCode(stored, "short", 0), "invalid");
  assert.equal(checkPairCode(stored, 12345 as unknown, 0), "invalid");
  assert.equal(checkPairCode(stored, undefined, 0), "invalid");
});

test("stored pair code parsing rejects junk", () => {
  assert.equal(parseStoredPairCode(null), null);
  assert.equal(parseStoredPairCode({ hash: "nope", expiresAt: 1 }), null);
  assert.equal(parseStoredPairCode({ hash: "a".repeat(64), expiresAt: "1" }), null);
  assert.deepEqual(parseStoredPairCode({ hash: "a".repeat(64), expiresAt: 1 }), { hash: "a".repeat(64), expiresAt: 1 });
});

test("agent token validation", () => {
  assert.ok(isValidAgentToken(TOKEN));
  assert.ok(!isValidAgentToken("short"));
  assert.ok(!isValidAgentToken("a".repeat(31)));
  assert.ok(!isValidAgentToken("a".repeat(201)));
  assert.ok(!isValidAgentToken(`${"a".repeat(40)}\n; rm -rf /`));
  assert.ok(!isValidAgentToken(undefined));
});

test("paired agent fills in the env only where the operator set nothing", () => {
  const env = applyPairedAgent({}, TOKEN);
  assert.equal(env.CLOUDFLARE_TUNNEL_MODE, "external-host");
  assert.equal(env.CLOUDFLARE_TUNNEL_AGENT_URL, PAIRED_AGENT_URL);
  assert.equal(env.CLOUDFLARE_TUNNEL_AGENT_TOKEN, TOKEN);
});

test("explicit env always wins over a paired agent", () => {
  const explicitUrl = { CLOUDFLARE_TUNNEL_AGENT_URL: "http://10.0.0.5:9477", CLOUDFLARE_TUNNEL_AGENT_TOKEN: "x".repeat(40) };
  assert.deepEqual(applyPairedAgent(explicitUrl, TOKEN), explicitUrl);
  const metrics = { CLOUDFLARE_TUNNEL_METRICS_URL: "http://cloudflared:20241" };
  assert.deepEqual(applyPairedAgent(metrics, TOKEN), metrics);
  assert.equal(applyPairedAgent({ CLOUDFLARE_TUNNEL_MODE: "docker" }, TOKEN).CLOUDFLARE_TUNNEL_AGENT_URL, undefined);
  assert.equal(applyPairedAgent({ CLOUDFLARE_TUNNEL_MODE: "bare-metal" }, TOKEN).CLOUDFLARE_TUNNEL_AGENT_URL, undefined);
});

test("no paired token → env untouched", () => {
  const env = { A: "1" };
  assert.equal(applyPairedAgent(env, null), env);
});

test("public origin: https only (http allowed for localhost), no credentials", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  assert.equal(pickPublicOrigin({ NEXT_PUBLIC_APP_URL: "https://doable.example.com/" }, h(), "http://api:3001/x"), "https://doable.example.com");
  assert.equal(pickPublicOrigin({}, h({ "x-forwarded-host": "d.example.com", "x-forwarded-proto": "https" }), "http://api:3001/x"), "https://d.example.com");
  assert.equal(pickPublicOrigin({}, h({ host: "localhost:3000" }), "http://localhost:3000/x"), "http://localhost:3000");
  assert.equal(pickPublicOrigin({ NEXT_PUBLIC_APP_URL: "http://doable.example.com" }, h(), "http://api:3001/x"), null);
  assert.equal(pickPublicOrigin({ NEXT_PUBLIC_APP_URL: "https://u:p@doable.example.com" }, h(), "http://api:3001/x"), null);
});

test("pair command targets the installer and never contains the agent token", () => {
  const cmd = buildPairCommand("abcd-1234", "https://doable.example.com");
  assert.match(cmd, /\| sudo bash -s -- --pair abcd-1234 --api https:\/\/doable\.example\.com --hostname doable\.example\.com$/);
  assert.ok(!buildPairCommand("abcd-1234", "http://localhost:3000").includes("--hostname"));
  assert.ok(!cmd.includes(TOKEN));
});

test("throttle blocks after N failures and recovers after the window", () => {
  let now = 0;
  const t = makeThrottle(3, 1000, () => now);
  t.fail();
  t.fail();
  assert.equal(t.blocked(), false);
  t.fail();
  assert.equal(t.blocked(), true);
  now = 1001;
  assert.equal(t.blocked(), false);
  t.fail();
  t.fail();
  t.fail();
  t.reset();
  assert.equal(t.blocked(), false);
});
