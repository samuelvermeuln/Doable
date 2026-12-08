/**
 * Minimal reader for the subset of cloudflared's config.yml the wizard needs.
 * No YAML dependency on purpose: cloudflared configs are flat and the only
 * nesting that matters is the `ingress:` list.
 *
 * Never reads or returns the credentials JSON — only the *path* declared in
 * `credentials-file:` (used to check the file is referenced, not its content).
 */

import type { ParsedTunnelConfig } from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripComment(line: string): string {
  // A '#' starts a comment at line start or after whitespace (YAML rule).
  const m = /(^|\s)#/.exec(line);
  return m ? line.slice(0, m.index) : line;
}

function unquote(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseCloudflaredConfig(text: string): ParsedTunnelConfig {
  const out: ParsedTunnelConfig = {
    tunnel: null,
    tunnelId: null,
    credentialsFile: null,
    metrics: null,
    hostnames: [],
    ingressCount: 0,
    errors: [],
  };

  interface Rule { hostname?: string; path?: string; service?: string }
  const rules: Rule[] = [];
  let inIngress = false;
  let cur: Rule | null = null;

  for (const rawLine of text.replace(/\r/g, "").split("\n")) {
    const line = stripComment(rawLine);
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();

    if (indent === 0 && !body.startsWith("- ")) {
      inIngress = false;
      cur = null;
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(body);
      if (!m) continue;
      const key = m[1]!;
      const val = unquote(m[2] ?? "");
      if (key === "ingress") inIngress = true;
      else if (key === "tunnel") out.tunnel = val || null;
      else if (key === "credentials-file") out.credentialsFile = val || null;
      else if (key === "metrics") out.metrics = val || null;
      continue;
    }

    if (!inIngress) continue;

    let kv = body;
    if (body.startsWith("- ")) {
      cur = {};
      rules.push(cur);
      kv = body.slice(2).trim();
    }
    if (!cur) continue;
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(kv);
    if (!m) continue;
    const key = m[1]!;
    const val = unquote(m[2] ?? "");
    if (key === "hostname") cur.hostname = val;
    else if (key === "path") cur.path = val;
    else if (key === "service") cur.service = val;
    // originRequest and its children are ignored.
  }

  out.ingressCount = rules.length;
  out.hostnames = [...new Set(rules.map((r) => r.hostname?.toLowerCase()).filter((h): h is string => !!h))];
  if (out.tunnel && UUID_RE.test(out.tunnel)) out.tunnelId = out.tunnel.toLowerCase();

  if (!out.tunnel) out.errors.push("`tunnel:` is not set");
  if (!out.credentialsFile) out.errors.push("`credentials-file:` is not set");
  if (rules.length === 0) {
    out.errors.push("`ingress:` has no rules");
  } else {
    const last = rules[rules.length - 1]!;
    if (last.hostname || last.path) {
      out.errors.push("the last ingress rule must be a catch-all (no hostname/path), e.g. `- service: http_status:404`");
    }
    if (rules.some((r) => !r.service)) out.errors.push("every ingress rule needs a `service:`");
  }
  return out;
}
