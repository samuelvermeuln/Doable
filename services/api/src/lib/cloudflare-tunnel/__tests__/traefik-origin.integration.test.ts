/**
 * Integration test of the ORIGIN PROTECTION shipped in docker-compose.dokploy.yml,
 * run against a real Traefik binary.
 *
 * It takes the actual `traefik.*` labels of the `caddy` service, interpolates
 * the compose defaults / overrides, converts them 1:1 to Traefik's file-provider
 * config and puts two apps behind one shared Traefik — Doable and an unrelated
 * "other Dokploy app" — then checks, from 127.0.0.1:
 *
 *   - default (feature off)                      → Doable reachable, unchanged
 *   - allow-list that includes the caller         → Doable reachable
 *   - allow-list that does NOT include the caller → Doable 403 on both routers
 *   - in every case                               → the other app keeps working
 *
 * Skipped unless TRAEFIK_BIN points to a Traefik v3 binary:
 *   TRAEFIK_BIN=/path/to/traefik pnpm exec tsx --test <this file>
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TRAEFIK = process.env.TRAEFIK_BIN;
const here = dirname(fileURLToPath(import.meta.url));
const COMPOSE = join(here, "../../../../../../deployment/docker/docker-compose.dokploy.yml");

// ─── compose labels → traefik file config ───────────────────────────────────

function caddyLabels(): string[] {
  const text = readFileSync(COMPOSE, "utf-8").split("\r\n").join("\n");
  const caddy = text.slice(text.indexOf("\n  caddy:\n"), text.indexOf("\n  # --- Cloudflare Tunnel sidecar"));
  return [...caddy.matchAll(/^\s+- (traefik\.[^\n]+)$/gm)].map((m) => m[1]!);
}

function interpolate(s: string, env: Record<string, string>): string {
  return s.replace(/\$\{([A-Z_0-9]+)(?::-([^}]*)|:\?[^}]*)?\}/g, (_m, name: string, def?: string) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (def !== undefined) return def;
    throw new Error(`required variable ${name} missing`);
  });
}

type Json = { [k: string]: Json | string | string[] | number | Array<{ url: string }> };

function labelsToConfig(labels: string[], env: Record<string, string>, entryPoints: { web: string; websecure: string }, backend: string): Json {
  const root: Json = {};
  for (const raw of labels) {
    const eq = raw.indexOf("=");
    const key = interpolate(raw.slice(0, eq), env);
    let val = interpolate(raw.slice(eq + 1), env);
    const path = key.split(".").slice(1); // drop leading "traefik"
    if (path[0] !== "http") continue;
    const leaf = path[path.length - 1]!;
    // Test harness adaptations only: plain HTTP on both entrypoints, no ACME.
    if (path.includes("tls")) continue;
    if (path.includes("loadbalancer")) continue; // replaced below with the test backend
    let v: string | string[] = val;
    if (leaf === "entrypoints") v = [entryPoints[val as "web" | "websecure"]];
    else if (leaf === "middlewares" || leaf === "sourcerange") v = val.split(",").map((x) => x.trim());
    let cur = root;
    for (const p of path.slice(0, -1)) cur = (cur[p] ??= {}) as Json;
    cur[leaf] = v;
    val = "";
  }
  // service = test backend
  const svcName = interpolate("${DOABLE_ROUTER_NAME:-doable}", env);
  const http = root.http as Json;
  http.services = { [svcName]: { loadbalancer: { servers: [{ url: backend }] } } };
  // The Docker provider attaches a router with no explicit `service` to the
  // container's single service; the file provider needs it spelled out.
  for (const r of Object.values((http.routers ?? {}) as Json)) {
    const router = r as Json;
    if (!router.service) router.service = svcName;
  }
  return root;
}

// ─── harness ────────────────────────────────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function backend(name: string): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => res.end(name));
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as net.AddressInfo).port }));
  });
}

function get(port: number, host: string): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/", headers: { host }, agent: false, timeout: 3000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.end();
  });
}

async function waitFor(fn: () => Promise<boolean>, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("timed out waiting for traefik");
}

async function withTraefik(env: Record<string, string>, run: (p: { web: number; websecure: number }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "doable-traefik-"));
  const [web, websecure, doable, other] = [await freePort(), await freePort(), await backend("doable-app"), await backend("other-app")];

  const doableCfg = labelsToConfig(caddyLabels(), { DOABLE_DOMAIN: "doable.test", ...env }, { web: "web", websecure: "websecure" }, `http://127.0.0.1:${doable.port}`);
  const dyn = {
    http: {
      routers: {
        ...((doableCfg.http as Json).routers as Json),
        // an unrelated app sharing the same Traefik, with no middleware at all
        other: { rule: "Host(`other.test`)", entryPoints: ["web", "websecure"], service: "other" },
      },
      middlewares: (doableCfg.http as Json).middlewares,
      services: { ...((doableCfg.http as Json).services as Json), other: { loadBalancer: { servers: [{ url: `http://127.0.0.1:${other.port}` }] } } },
    },
  };
  const file = join(dir, "dynamic.json");
  writeFileSync(file, JSON.stringify(dyn));

  const proc: ChildProcess = spawn(
    TRAEFIK!,
    [
      `--entrypoints.web.address=127.0.0.1:${web}`,
      `--entrypoints.websecure.address=127.0.0.1:${websecure}`,
      `--providers.file.filename=${file}`,
      "--log.level=ERROR",
      "--global.checknewversion=false",
      "--global.sendanonymoususage=false",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let err = "";
  proc.stderr?.on("data", (d) => (err += d));
  proc.stdout?.on("data", (d) => (err += d));
  try {
    // ready when the "other" app (always routed) answers
    await waitFor(async () => (await get(websecure, "other.test")).status === 200);
    await run({ web, websecure });
  } catch (e) {
    throw new Error(`${(e as Error).message}\n--- traefik output ---\n${err}`);
  } finally {
    proc.kill();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    for (const b of [doable, other]) {
      b.server.closeAllConnections();
      b.server.close();
    }
  }
}

const opts = { skip: TRAEFIK ? false : "set TRAEFIK_BIN to run the Traefik integration test" };

test("labels shipped in the compose parse into a router + middleware per entrypoint", opts, async () => {
  const cfg = labelsToConfig(caddyLabels(), { DOABLE_DOMAIN: "doable.test" }, { web: "web", websecure: "websecure" }, "http://x");
  const http = cfg.http as Json;
  assert.deepEqual(Object.keys(http.routers as Json).sort(), ["doable-web", "doable-websecure"]);
  assert.deepEqual(((http.routers as Json)["doable-websecure"] as Json).middlewares, ["doable-origin"]);
  assert.deepEqual(((http.routers as Json)["doable-web"] as Json).middlewares, ["doable-origin", "doable-redirect"]);
});

test("protection OFF (default): Doable and other apps both work", opts, async () => {
  await withTraefik({}, async ({ web, websecure }) => {
    const d = await get(websecure, "doable.test");
    assert.equal(d.status, 200);
    assert.equal(d.body, "doable-app");
    const redirect = await get(web, "doable.test");
    assert.equal(redirect.status, 301, "http→https redirect still works");
    assert.equal((await get(websecure, "other.test")).body, "other-app");
  });
});

test("protection ON, caller allow-listed (the tunnel's source): Doable reachable", opts, async () => {
  await withTraefik({ DOABLE_ORIGIN_ALLOWED_SOURCES: "127.0.0.1/32" }, async ({ web, websecure }) => {
    assert.equal((await get(websecure, "doable.test")).status, 200);
    assert.equal((await get(web, "doable.test")).status, 301);
  });
});

test("protection ON, caller NOT allow-listed (direct hit): Doable 403 on both routers; other apps untouched", opts, async () => {
  await withTraefik({ DOABLE_ORIGIN_ALLOWED_SOURCES: "10.9.9.9/32" }, async ({ web, websecure }) => {
    assert.equal((await get(websecure, "doable.test")).status, 403);
    assert.equal((await get(web, "doable.test")).status, 403, "the HTTP→HTTPS router must not leak either");
    // The rest of the Dokploy server is unaffected.
    const other = await get(websecure, "other.test");
    assert.equal(other.status, 200);
    assert.equal(other.body, "other-app");
    assert.equal((await get(web, "other.test")).status, 200);
  });
});

test("multiple allowed sources are accepted (comma list)", opts, async () => {
  await withTraefik({ DOABLE_ORIGIN_ALLOWED_SOURCES: "10.9.9.9/32,127.0.0.1/32" }, async ({ websecure }) => {
    assert.equal((await get(websecure, "doable.test")).status, 200);
  });
});
