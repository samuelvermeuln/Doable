import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { ProviderPreset } from "@doable/shared";
import type {
  AuthMode,
  BrowserLoginState,
  OAuthProviderInfo,
} from "@/app/setup/steps/BrowserLogin";

interface Options {
  workspaceId: string | null;
  open: boolean;
  preset: ProviderPreset | null;
  scope: "user" | "workspace";
  label: string;
  /** Called after the provider row was created. */
  onConnected: () => void;
}

/**
 * "Login in the browser" for the Add Provider wizard (workspace Connections and
 * the /admin integrations tab). Same paste-back flow as the setup wizard, but the
 * API creates a regular ai_providers row instead of the platform default.
 *
 * Only presets the API reports in GET …/llm-oauth/providers get a login option;
 * everything else stays API-key only.
 */
export function useWizardBrowserLogin({ workspaceId, open, preset, scope, label, onConnected }: Options) {
  const [providers, setProviders] = useState<OAuthProviderInfo[]>([]);
  const [mode, setMode] = useState<AuthMode>("api_key");
  const [session, setSession] = useState<{ sessionId: string; authUrl: string } | null>(null);
  const [input, setInput] = useState("");
  const [starting, setStarting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !workspaceId) return;
    let cancelled = false;
    apiFetch<{ data: OAuthProviderInfo[] }>(`/workspaces/${workspaceId}/ai-settings/llm-oauth/providers`)
      .then((res) => {
        if (!cancelled) setProviders(res.data ?? []);
      })
      .catch(() => {
        /* older api without the endpoint → API key only */
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId]);

  // A different preset (or closing the wizard) always starts from a clean slate.
  const presetId = preset?.id ?? null;
  useEffect(() => {
    setMode("api_key");
    setSession(null);
    setInput("");
    setError(null);
  }, [presetId, open]);

  const provider = preset ? (providers.find((p) => p.presetId === preset.id) ?? null) : null;

  const start = useCallback(async () => {
    if (!workspaceId || !provider) return;
    setStarting(true);
    setError(null);
    try {
      const res = await apiFetch<{ data: { sessionId: string; authUrl: string } }>(
        `/workspaces/${workspaceId}/ai-settings/llm-oauth/start`,
        { method: "POST", body: JSON.stringify({ provider: provider.key }) },
      );
      setSession({ sessionId: res.data.sessionId, authUrl: res.data.authUrl });
      setInput("");
      // May be blocked by the popup blocker after the await; the link is shown too.
      window.open(res.data.authUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the login.");
    } finally {
      setStarting(false);
    }
  }, [workspaceId, provider]);

  const active = mode === "browser" && !!provider;
  const canConnect = active && !!session && input.trim().length > 0 && label.trim().length > 0 && !connecting;

  const connect = useCallback(async () => {
    if (!workspaceId || !session || !provider) return;
    setConnecting(true);
    setError(null);
    try {
      await apiFetch(`/workspaces/${workspaceId}/ai-settings/llm-oauth/complete`, {
        method: "POST",
        body: JSON.stringify({
          sessionId: session.sessionId,
          input: input.trim(),
          label: label.trim(),
          scope,
        }),
      });
      onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete the login.");
    } finally {
      setConnecting(false);
    }
  }, [workspaceId, session, provider, input, label, scope, onConnected]);

  const state: BrowserLoginState | undefined = provider
    ? {
        provider,
        mode,
        onModeChange: (m) => {
          setMode(m);
          setError(null);
        },
        authUrl: session?.authUrl ?? null,
        starting,
        onStart: () => void start(),
        input,
        onInputChange: (v) => {
          setInput(v);
          setError(null);
        },
      }
    : undefined;

  return { state, active, canConnect, connecting, error, connect };
}
