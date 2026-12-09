"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CircleHelp,
  ExternalLink,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import {
  canOfferPairing,
  describeTunnel,
  secondsLeft,
  type CheckRow,
  type CloudflareStatusResponse,
  type PairCodeResponse,
  type Tone,
} from "./cloudflare-view";

interface StepProps {
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
}

type SaveStatus = "idle" | "saving" | "success" | "error";

const TONE_TEXT: Record<Tone, string> = {
  success: "text-green-500",
  warning: "text-amber-400",
  danger: "text-red-400",
  neutral: "text-muted-foreground",
};

function RowIcon({ state }: { state: CheckRow["state"] }) {
  if (state === "ok") return <CheckCircle2 className="h-3.5 w-3.5 text-green-500 shrink-0" />;
  if (state === "unverified" || state === "not_applicable") {
    return <CircleHelp className="h-3.5 w-3.5 text-muted-foreground shrink-0" />;
  }
  return <XCircle className="h-3.5 w-3.5 text-red-400 shrink-0" />;
}

/**
 * One command on the server does everything that is still missing (agent,
 * cloudflared, login, tunnel, DNS, service) and hands the agent token to Doable,
 * so no environment variables have to be edited. The page keeps re-checking
 * while the code is valid.
 */
function PairingCard({ paired, onRefresh }: { paired: boolean; onRefresh: () => Promise<void> }) {
  const [pair, setPair] = useState<PairCodeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => {
      const s = secondsLeft(pair.expiresAt);
      setLeft(s);
      if (s <= 0) {
        setPair(null);
        return;
      }
      void onRefresh();
    }, 3000);
    return () => clearInterval(t);
  }, [pair, onRefresh]);

  async function generate() {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const res = await apiFetch<PairCodeResponse>("/setup/cloudflare/pair-code", { method: "POST" });
      setPair(res);
      setLeft(secondsLeft(res.expiresAt));
    } catch {
      setError("Could not create a pairing code. Make sure NEXT_PUBLIC_APP_URL is your public https address.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!pair) return;
    try {
      await navigator.clipboard.writeText(pair.command);
      setCopied(true);
    } catch {
      /* the command is selectable text; copying by hand still works */
    }
  }

  return (
    <div className="rounded-lg border border-brand-500/30 bg-brand-500/5 p-4 flex flex-col gap-3" data-testid="pairing-card">
      <p className="text-sm font-medium text-foreground">Set up this server automatically</p>
      <p className="text-xs text-muted-foreground">
        Run <span className="font-medium text-foreground">one command on the server itself</span> (SSH — not inside a
        container). It installs only what is missing: cloudflared, the Cloudflare login (it prints a URL to open in any
        browser and continues by itself once you authorise), the tunnel, DNS and the service. Existing tunnels, configs
        and DNS records are reused and never overwritten. Nothing needs to be added to the environment variables.
      </p>
      {paired && !pair && (
        <p className="text-xs text-green-500" data-testid="paired-note">
          A server is already paired. Generate a new command only to re-run the setup.
        </p>
      )}
      {pair ? (
        <>
          <code
            className="block rounded bg-background px-2 py-1.5 font-mono text-xs text-foreground whitespace-pre-wrap break-all"
            data-testid="pair-command"
          >
            {pair.command}
          </code>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <Button size="sm" variant="ghost" onClick={copy}>
              {copied ? "Copied" : "Copy command"}
            </Button>
            <span>
              Single use · expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} · this page updates
              by itself
            </span>
          </div>
        </>
      ) : (
        <Button size="sm" onClick={generate} disabled={busy} className="self-start bg-brand-600 text-white hover:bg-brand-500">
          {busy && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
          Generate command
        </Button>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}

export function StepCloudflare({ onNext, onBack }: StepProps) {
  const [data, setData] = useState<CloudflareStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [rechecking, setRechecking] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [showSkipConfirm, setShowSkipConfirm] = useState(false);
  const [showAckConfirm, setShowAckConfirm] = useState(false);
  const [ackChecked, setAckChecked] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await apiFetch<CloudflareStatusResponse>("/setup/cloudflare/status");
      setData(res);
    } catch {
      // keep the previous status (if any) on a failed re-check
    }
  }, []);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  async function recheck() {
    setRechecking(true);
    await refresh();
    setRechecking(false);
  }

  async function persistChoice(action: "skip" | "use_tunnel", acknowledgeUnverified = false) {
    setSaveStatus("saving");
    try {
      await apiFetch("/setup/cloudflare", {
        method: "POST",
        body: JSON.stringify({ action, ...(acknowledgeUnverified ? { acknowledgeUnverified: true } : {}) }),
      });
      setSaveStatus("success");
      onNext();
    } catch {
      setSaveStatus("error");
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center py-10">
        <Loader2 className="h-6 w-6 animate-spin text-brand-500" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex flex-col gap-4">
        <h2 className="text-2xl font-semibold text-foreground tracking-tight">Cloudflare Tunnel</h2>
        <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-4 text-sm text-foreground">
          Could not read the tunnel status from the API. You can retry, or skip this step.
        </div>
        <div className="flex items-center justify-between">
          <Button variant="ghost" onClick={onBack} className="gap-2 text-muted-foreground">
            <ArrowLeft className="h-4 w-4" /> Back
          </Button>
          <Button onClick={recheck} variant="ghost" disabled={rechecking}>
            {rechecking && <Loader2 className="h-3 w-3 animate-spin mr-1" />} Retry
          </Button>
        </div>
      </div>
    );
  }

  const status = data.status;
  const view = describeTunnel(status);
  const ok = view.tone === "success";

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h2 className="text-2xl font-semibold text-foreground tracking-tight">Cloudflare Tunnel</h2>
        <p className="text-sm text-muted-foreground">
          We strongly recommend running Doable behind a Cloudflare Tunnel. Your server never exposes ports 80 or 443 to
          the public internet — all traffic enters through Cloudflare&apos;s edge, with built-in DDoS protection and TLS.
          The tunnel can run on this server, in a container, or on the host next to Docker/Dokploy — Doable adapts.
        </p>
      </div>

      {/* Current status panel */}
      <div className="rounded-lg border border-border bg-card p-4 flex flex-col gap-3" data-testid="tunnel-status">
        <div className="flex items-center gap-2">
          {ok ? <ShieldCheck className="h-5 w-5 text-green-500" /> : <ShieldAlert className={`h-5 w-5 ${TONE_TEXT[view.tone]}`} />}
          <span className="text-sm font-medium text-foreground">{view.headline}</span>
        </div>
        <p className="text-xs text-muted-foreground pl-7">{view.summary}</p>

        <dl className="text-xs pl-7 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
          <dt className="text-muted-foreground">Where it runs</dt>
          <dd className="text-foreground">{view.managedLabel}</dd>
          {status.tunnel.id && (
            <>
              <dt className="text-muted-foreground">Tunnel</dt>
              <dd className="text-foreground font-mono">{status.tunnel.id}</dd>
            </>
          )}
          {view.domain && (
            <>
              <dt className="text-muted-foreground">Domain</dt>
              <dd className={TONE_TEXT[view.domain.tone]}>{view.domain.text}</dd>
            </>
          )}
          {status.tunnel.connections !== null && (
            <>
              <dt className="text-muted-foreground">Live connections</dt>
              <dd className="text-foreground">{status.tunnel.connections}</dd>
            </>
          )}
        </dl>

        <ul className="text-xs space-y-1.5 pl-7">
          {view.rows.map((r) => (
            <li key={r.key} className="flex items-start gap-2" data-testid={`check-${r.key}`}>
              <RowIcon state={r.state} />
              <span className={r.state === "ok" ? "text-foreground" : "text-muted-foreground"}>
                {r.label}: <span className="font-medium">{r.text}</span>
                {r.detail && r.state !== "ok" && <span className="block text-[11px] opacity-80">{r.detail}</span>}
              </span>
            </li>
          ))}
        </ul>

        {status.problems.length > 0 && (
          <ul className="pl-7 text-xs text-amber-400 list-disc ml-4 space-y-1">
            {status.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>

      {canOfferPairing(status) && <PairingCard paired={data.paired === true} onRefresh={refresh} />}

      {/* What is left to do — derived from verified state, never repeats finished work */}
      {view.showSteps && (
        <div className="rounded-lg border border-border bg-muted/30 p-4 flex flex-col gap-3">
          <p className="text-sm font-medium text-foreground">Next steps</p>
          <ol className="text-xs text-muted-foreground space-y-3 list-decimal pl-5">
            {status.nextSteps.map((s) => (
              <li key={s.id}>
                <span className="text-foreground">{s.title}</span>
                {s.detail && <span className="block mt-0.5">{s.detail}</span>}
                {s.command && (
                  <code className="block mt-1 rounded bg-background px-2 py-1.5 font-mono text-foreground whitespace-pre-wrap break-all">
                    {s.command}
                  </code>
                )}
              </li>
            ))}
          </ol>
          <div className="flex items-center gap-3">
            <a
              href={data.loginUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs text-brand-400 hover:text-brand-300 underline-offset-2 hover:underline"
            >
              Open Cloudflare dashboard <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      )}

      {ok && (
        <div className="rounded-lg border border-green-500/30 bg-green-500/5 p-4 flex items-center gap-2">
          <CheckCircle2 className="h-5 w-5 text-green-500" />
          <span className="text-sm text-foreground">
            All set — your install is reachable through Cloudflare without exposing any ports.
            {status.viaCloudflare === false && " (You are viewing this page directly, not through the tunnel.)"}
          </span>
        </div>
      )}

      <Button onClick={recheck} variant="ghost" size="sm" className="self-start gap-2 text-muted-foreground" disabled={rechecking}>
        {rechecking && <Loader2 className="h-3 w-3 animate-spin" />}
        Re-check status
      </Button>

      {/* Acknowledge: a tunnel the API cannot verify (external host / container) */}
      {view.continueMode === "acknowledge" && showAckConfirm && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2 text-amber-400">
            <ShieldAlert className="h-4 w-4" />
            <span className="text-sm font-medium">Continue without verification?</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Doable could not confirm your tunnel. Nothing will be reinstalled or created — this only records that you
            manage it yourself. It is <span className="font-medium text-foreground">not</span> shown as configured until it
            can be verified.
          </p>
          <label className="flex items-start gap-2 text-xs text-foreground">
            <input type="checkbox" className="mt-0.5" checked={ackChecked} onChange={(e) => setAckChecked(e.target.checked)} />
            I confirm my Cloudflare Tunnel is running and managed outside this app.
          </label>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowAckConfirm(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!ackChecked || saveStatus === "saving"}
              onClick={() => persistChoice("use_tunnel", true)}
              className="bg-brand-600 text-white hover:bg-brand-500"
            >
              {saveStatus === "saving" && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
              Confirm and continue
            </Button>
          </div>
        </div>
      )}

      {/* Skip-with-warning panel */}
      {!ok && showSkipConfirm && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2 text-amber-400">
            <ShieldAlert className="h-4 w-4" />
            <span className="text-sm font-medium">Skip and use direct ports?</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Without Cloudflare your server will need ports 80 and 443 open to the public. You become directly responsible
            for DDoS handling, TLS cert renewal, and origin IP exposure. You can add Cloudflare later in{" "}
            <span className="font-medium text-foreground">/admin</span>.
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowSkipConfirm(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => persistChoice("skip")}
              disabled={saveStatus === "saving"}
              className="bg-amber-600 text-white hover:bg-amber-500"
            >
              {saveStatus === "saving" && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
              Skip Cloudflare anyway
            </Button>
          </div>
        </div>
      )}

      {saveStatus === "error" && (
        <p className="text-xs text-red-400">
          Could not save your choice — the tunnel state may have changed. Re-check the status and try again.
        </p>
      )}

      {/* Nav */}
      <div className="flex items-center justify-between">
        <Button variant="ghost" onClick={onBack} className="gap-2 text-muted-foreground">
          <ArrowLeft className="h-4 w-4" /> Back
        </Button>
        <div className="flex items-center gap-3">
          {!ok && !showSkipConfirm && (
            <button
              type="button"
              onClick={() => setShowSkipConfirm(true)}
              className="text-sm text-muted-foreground hover:text-foreground underline underline-offset-2 transition-colors"
            >
              Skip Cloudflare
            </button>
          )}
          <Button
            onClick={() => (view.continueMode === "acknowledge" ? setShowAckConfirm(true) : persistChoice("use_tunnel"))}
            disabled={view.continueMode === "blocked" || saveStatus === "saving"}
            className="bg-brand-600 text-white hover:bg-brand-500 gap-2 disabled:opacity-50"
          >
            {saveStatus === "saving" && view.continueMode === "continue" && <Loader2 className="h-3 w-3 animate-spin" />}
            {view.continueLabel}
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}
