/** Request shaping for the ChatGPT (Codex) backend. Pure, so it is unit-testable. */

/** Fields the ChatGPT Codex backend rejects (it manages sampling and limits itself). */
const CODEX_STRIP_FIELDS = [
  "max_output_tokens", "max_tokens", "max_completion_tokens", "temperature", "top_p",
  "frequency_penalty", "presence_penalty", "service_tier", "user", "metadata",
] as const;

const CODEX_DEFAULT_INSTRUCTIONS = "You are a helpful coding assistant.";

/**
 * The ChatGPT backend only serves stateless, streamed Responses calls and
 * requires an `instructions` field.
 */
export function adaptCodexBody(body: Record<string, unknown>): void {
  body.stream = true;
  body.store = false;
  if (typeof body.instructions !== "string" || body.instructions.trim() === "") {
    body.instructions = CODEX_DEFAULT_INSTRUCTIONS;
  }
  for (const f of CODEX_STRIP_FIELDS) delete body[f];
  // Stateless calls must ask for the encrypted reasoning items to replay them.
  const include = Array.isArray(body.include) ? (body.include as unknown[]) : [];
  if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");
  body.include = include;
}

/** Version string the ChatGPT backend expects on `/models` (it hides models newer than the client). */
export const CODEX_CLIENT_VERSION = "0.166.0";

export interface LoginModel { id: string; name: string }

/** Parse the ChatGPT backend `/models` response into the picker list (visible models, best first). */
export function parseCodexModels(data: unknown): LoginModel[] {
  const raw = (data as { models?: unknown } | null)?.models;
  if (!Array.isArray(raw)) return [];
  const rows = raw.filter((m): m is Record<string, unknown> => !!m && typeof m === "object");
  return rows
    .filter((m) => typeof m.slug === "string" && m.slug && (m.visibility === undefined || m.visibility === "list"))
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((m) => ({
      id: m.slug as string,
      name: typeof m.display_name === "string" && m.display_name ? m.display_name : (m.slug as string),
    }));
}

/**
 * Ask the ChatGPT backend which models this account can call (what the Codex
 * CLI itself does). Returns null on any failure so callers can fall back.
 */
export async function fetchCodexModels(
  upstreamBaseUrl: string,
  accessToken: string,
  accountId: string | null,
): Promise<LoginModel[] | null> {
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      originator: "codex_cli_rs",
      accept: "application/json",
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;
    const res = await fetch(
      `${upstreamBaseUrl.replace(/\/$/, "")}/models?client_version=${CODEX_CLIENT_VERSION}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return null;
    const models = parseCodexModels(await res.json());
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}
