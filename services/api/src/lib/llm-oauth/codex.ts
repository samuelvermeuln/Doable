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
