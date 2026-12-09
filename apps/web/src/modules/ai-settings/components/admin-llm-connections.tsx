"use client";

import { useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { apiListWorkspaces, type ApiWorkspace } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useCustomProviders } from "../hooks/use-ai-settings";
import { CustomProvidersTab } from "./custom-providers-tab";

/**
 * LLM connections (API key or "Login in the browser") managed from /admin →
 * Integrations. Same list + Add Provider wizard as AI Settings → Connections,
 * bound to the workspace picked here, so a platform admin doesn't have to leave
 * the admin screen to connect a model provider.
 */
export function AdminLlmConnections() {
  const { user } = useAuth();
  const [workspaces, setWorkspaces] = useState<ApiWorkspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiListWorkspaces()
      .then(({ data }) => {
        if (cancelled) return;
        setWorkspaces(data);
        const persisted = localStorage.getItem("doable_active_workspace_id");
        const found = data.find((w) => w.id === persisted);
        setWorkspaceId(found ? found.id : (data[0]?.id ?? null));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const providers = useCustomProviders(workspaceId);
  const workspace = workspaces.find((w) => w.id === workspaceId);
  const isWorkspaceAdmin = workspace?.userRole === "owner" || workspace?.userRole === "admin";

  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <Sparkles className="h-4 w-4 text-brand-400 mt-1 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-foreground">AI model connections</h2>
            <p className="text-xs text-muted-foreground">
              Connect the LLMs Doable uses. Choose <strong>Anthropic</strong> and then{" "}
              <strong>Login in the browser</strong> to use a Claude subscription instead of an API key.
            </p>
          </div>
        </div>
        {workspaces.length > 1 && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground shrink-0">
            Workspace
            <select
              value={workspaceId ?? ""}
              onChange={(e) => setWorkspaceId(e.target.value || null)}
              className="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {!loaded ? (
        <div className="flex justify-center py-6">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      ) : !workspaceId ? (
        <p className="text-xs text-muted-foreground">No workspace available to attach a connection to.</p>
      ) : (
        <CustomProvidersTab
          workspaceId={workspaceId}
          isWorkspaceAdmin={isWorkspaceAdmin}
          currentUserId={user?.id ?? null}
          providers={providers.providers}
          loading={providers.loading}
          onAdd={providers.add}
          onRemove={providers.remove}
          onValidate={providers.validate}
          onPromote={providers.promoteToWorkspace}
          onRefresh={providers.refresh}
        />
      )}
    </section>
  );
}
