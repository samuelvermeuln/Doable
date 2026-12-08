"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink, KeyRound, Loader2, LogIn } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export interface OAuthProviderInfo {
  key: string;
  presetId: string;
  label: string;
  notice: string;
  defaultModel: string;
}

export type AuthMode = "api_key" | "browser";

export interface BrowserLoginState {
  provider: OAuthProviderInfo;
  mode: AuthMode;
  onModeChange: (m: AuthMode) => void;
  /** Present once step 1 ran. */
  authUrl: string | null;
  starting: boolean;
  onStart: () => void;
  input: string;
  onInputChange: (v: string) => void;
}

/** "API key | Login in the browser" switch shown above the credential field. */
export function AuthModeToggle({
  mode,
  onModeChange,
}: {
  mode: AuthMode;
  onModeChange: (m: AuthMode) => void;
}) {
  const base =
    "flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors";
  return (
    <div className="flex gap-1 rounded-lg border border-input bg-background p-1" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={mode === "api_key"}
        onClick={() => onModeChange("api_key")}
        className={cn(base, mode === "api_key" ? "bg-brand-600 text-white" : "text-muted-foreground hover:text-foreground")}
      >
        <KeyRound className="h-3.5 w-3.5" /> API key
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "browser"}
        onClick={() => onModeChange("browser")}
        className={cn(base, mode === "browser" ? "bg-brand-600 text-white" : "text-muted-foreground hover:text-foreground")}
      >
        <LogIn className="h-3.5 w-3.5" /> Login in the browser
      </button>
    </div>
  );
}

/**
 * Remote-friendly login: open the provider's sign-in page, then paste back the
 * code (or the full callback URL, even if that page shows an error).
 */
export function BrowserLoginPanel({ state }: { state: BrowserLoginState }) {
  const { provider, authUrl, starting, onStart, input, onInputChange } = state;
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (!authUrl) return;
    try {
      await navigator.clipboard.writeText(authUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked — the link is still selectable */
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-yellow-500/90">{provider.notice}</p>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-foreground">Step 1 — sign in with {provider.label}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            onClick={onStart}
            disabled={starting}
            className="bg-brand-600 text-white hover:bg-brand-500 gap-2"
          >
            {starting ? <Loader2 className="h-3 w-3 animate-spin" /> : <ExternalLink className="h-3 w-3" />}
            {authUrl ? "Open a new login link" : "Open login page"}
          </Button>
          {authUrl && (
            <Button type="button" size="sm" variant="outline" onClick={copy} className="gap-2">
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? "Copied" : "Copy link"}
            </Button>
          )}
        </div>
        {authUrl && (
          <a
            href={authUrl}
            target="_blank"
            rel="noreferrer"
            className="break-all text-[11px] font-mono text-brand-400 hover:text-brand-300 underline underline-offset-2"
          >
            {authUrl}
          </a>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-foreground">
          Step 2 — paste the code or the callback URL here
        </label>
        <p className="text-xs text-muted-foreground">
          After you authorize, the provider shows a code (or redirects to a page that fails to load —
          that&apos;s expected). Copy the code, or the full address from the browser bar, and paste it below.
        </p>
        <textarea
          value={input}
          onChange={(e) => onInputChange(e.target.value)}
          disabled={!authUrl}
          rows={3}
          placeholder={authUrl ? "code#state   or   https://…?code=…&state=…" : "Open the login page first"}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background disabled:opacity-60"
        />
      </div>
    </div>
  );
}
