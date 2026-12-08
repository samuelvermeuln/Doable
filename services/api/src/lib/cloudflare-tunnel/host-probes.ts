/**
 * Local-host probes (bare-metal mode only).
 *
 * Wrapped behind an interface so the status logic can be tested without a real
 * systemd / filesystem, and so these are impossible to reach from any mode
 * where the API does not share a host with the daemon.
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import type { FetchLike } from "./http.js";

export interface SystemdState {
  /** false when there is no usable systemd (container, macOS, WSL…). */
  available: boolean;
  active: boolean;
  enabled: boolean | null;
}

export interface HostProbes {
  inContainer(): Promise<boolean>;
  /** Absolute path of the executable, or null. */
  which(cmd: string): Promise<string | null>;
  /** File content, or null when the file does not exist. Throws on other errors. */
  readFile(path: string): Promise<string | null>;
  systemd(unit: string): Promise<SystemdState>;
  fetchImpl?: FetchLike;
}

function run(cmd: string, args: string[], timeoutMs = 3000): Promise<{ code: number | null; out: string; err: string; spawnError: boolean }> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    const done = (r: { code: number | null; spawnError: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, out, err });
    };
    // Fixed argv, no shell: nothing user-controlled is ever interpreted.
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ code: null, spawnError: false });
    }, timeoutMs);
    child.stdout?.on("data", (d) => (out += d.toString()));
    child.stderr?.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => done({ code, spawnError: false }));
    child.on("error", () => done({ code: null, spawnError: true }));
  });
}

const UNIT_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const FALLBACK_BIN_DIRS = ["/usr/local/bin", "/usr/bin", "/bin", "/opt/cloudflared"];

export const defaultHostProbes: HostProbes = {
  async inContainer() {
    if (process.env.DOABLE_IN_CONTAINER === "1") return true;
    if (process.env.DOABLE_IN_CONTAINER === "0") return false;
    try {
      await fs.access("/.dockerenv");
      return true;
    } catch {
      /* fall through */
    }
    try {
      const cg = await fs.readFile("/proc/1/cgroup", "utf-8");
      return /(docker|kubepods|containerd|libpod)/.test(cg);
    } catch {
      return false;
    }
  },

  async which(cmd) {
    if (!/^[A-Za-z0-9_.-]+$/.test(cmd)) return null;
    const r = await run("which", [cmd]);
    const found = r.out.trim().split("\n")[0];
    if (r.code === 0 && found) return found;
    // The API service may run with a trimmed PATH; look in the usual places.
    for (const dir of FALLBACK_BIN_DIRS) {
      try {
        await fs.access(`${dir}/${cmd}`);
        return `${dir}/${cmd}`;
      } catch {
        /* next */
      }
    }
    return null;
  },

  async readFile(path) {
    try {
      return await fs.readFile(path, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  },

  async systemd(unit) {
    if (!UNIT_RE.test(unit)) return { available: false, active: false, enabled: null };
    const [a, e] = await Promise.all([
      run("systemctl", ["is-active", unit]),
      run("systemctl", ["is-enabled", unit]),
    ]);
    if (a.spawnError) return { available: false, active: false, enabled: null };
    if (/not been booted|Failed to connect to bus|System has not/i.test(a.err + a.out)) {
      return { available: false, active: false, enabled: null };
    }
    const enabledOut = e.out.trim();
    return {
      available: true,
      active: a.out.trim() === "active",
      enabled: enabledOut === "enabled" ? true : enabledOut ? false : null,
    };
  },
};
