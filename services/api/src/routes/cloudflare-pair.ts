/**
 * POST /api/setup/cloudflare/pair — called by `install.sh --pair` ON THE HOST.
 *
 * Deliberately NOT behind authMiddleware: the host installer has no session.
 * Its authority is a single-use, 10-minute code that a platform admin created
 * from the setup wizard (see routes/setup.ts → /cloudflare/pair-code).
 *
 * Hardening: constant-time compare, code burned on success, failures throttled
 * (5 / 10 min, process-wide), tiny body limit, generic error text, the token
 * is stored encrypted and is never echoed back.
 */

import { Hono } from "hono";
import { getConfig, setConfig, setEncryptedConfig } from "../lib/platformConfig.js";
import {
  CONFIG_PAIRED_SECRET,
  CONFIG_PAIRED_AT,
  CONFIG_PAIR_CODE,
  checkPairCode,
  isValidAgentToken,
  makeThrottle,
  parseStoredPairCode,
} from "../lib/cloudflare-tunnel/pairing.js";

export const cloudflarePairRoutes = new Hono({ strict: false });

const throttle = makeThrottle(5, 10 * 60 * 1000);
const MAX_BODY = 2048;

cloudflarePairRoutes.post("/", async (c) => {
  if (throttle.blocked()) return c.json({ error: "Too many attempts. Try again later." }, 429);

  const len = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(len) && len > MAX_BODY) return c.json({ error: "Request too large" }, 413);

  let body: unknown;
  try {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "Request too large" }, 413);
    body = JSON.parse(text);
  } catch {
    return c.json({ error: "Invalid request" }, 400);
  }
  const { code, token } = (body ?? {}) as { code?: unknown; token?: unknown };

  const stored = parseStoredPairCode(await getConfig(CONFIG_PAIR_CODE));
  const verdict = checkPairCode(stored, code);
  if (verdict !== "ok") {
    throttle.fail();
    // One message for every failure: do not tell a guesser which part was wrong.
    return c.json({ error: "Invalid or expired pairing code. Generate a new one in the setup wizard." }, 403);
  }
  if (!isValidAgentToken(token)) {
    return c.json({ error: "Invalid agent token" }, 400);
  }

  // Burn the code first: it is single use even if storing the token fails.
  await setConfig(CONFIG_PAIR_CODE, null);
  await setEncryptedConfig(CONFIG_PAIRED_SECRET, token);
  await setConfig(CONFIG_PAIRED_AT, new Date().toISOString());
  throttle.reset();

  return c.json({ ok: true });
});
