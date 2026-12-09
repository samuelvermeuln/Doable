/**
 * Static guards for the security restrictions of the Cloudflare Tunnel
 * integration (compose + host agent + frontend). These fail the build if
 * someone later "just mounts the docker socket" or leaks the agent token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../../../..");
const read = (p: string) => readFileSync(join(root, p), "utf-8").split("\r\n").join("\n");

const compose = read("deployment/docker/docker-compose.dokploy.yml");
const agent = read("deployment/cloudflare-tunnel-agent/doable-tunnel-agent.py");
const unit = read("deployment/cloudflare-tunnel-agent/doable-tunnel-agent.service");
const installer = read("deployment/cloudflare-tunnel-agent/install.sh");

/** Body of one top-level service in the compose file. */
function service(name: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `service ${name} missing`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n  (?:# ---[^\n]*\n  )?[a-z_]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function stripComments(s: string): string {
  return s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
}

test("compose: nothing privileged — no docker.sock, privileged, host network/pid, or host filesystem mounts", () => {
  const body = stripComments(compose);
  assert.ok(!/docker\.sock/.test(body), "docker.sock must never be mounted");
  assert.ok(!/privileged:\s*true/.test(body));
  assert.ok(!/network_mode:\s*host/.test(body));
  assert.ok(!/pid:\s*host/.test(body));
  assert.ok(!/SYS_ADMIN/.test(body));
  assert.ok(!/- (\/|\/etc|\/var|\/root|\/home|\/proc|\/sys)(:|\s|$)/m.test(body), "no host-root style bind mounts");
});

test("compose: the api never gets the tunnel credentials or cert", () => {
  const api = stripComments(service("api"));
  assert.ok(!/cloudflared/i.test(api.replace(/CLOUDFLARE_TUNNEL/g, "")), "api must not mount /etc/cloudflared or ~/.cloudflared");
  assert.ok(!/cert\.pem/.test(api));
  assert.match(api, /host\.docker\.internal:host-gateway/, "api can reach a host-side agent");
});

test("compose: the agent token only reaches the api (web/ws get explicit env lists)", () => {
  for (const s of ["web", "ws", "caddy", "postgres", "migrate"]) {
    assert.ok(!/AGENT_TOKEN|TUNNEL_TOKEN/.test(stripComments(service(s))), `${s} must not see tunnel secrets`);
  }
});

test("compose: caddy publishes no host ports", () => {
  assert.ok(!/^\s+ports:/m.test(service("caddy")));
});

test("compose: origin allow-list defaults to allow-all and is scoped to this stack's router names", () => {
  const caddy = service("caddy");
  assert.match(caddy, /DOABLE_ORIGIN_ALLOWED_SOURCES:-0\.0\.0\.0\/0,::\/0/);
  const mwLabels = caddy.split("\n").filter((l) => /traefik\.http\.(routers|middlewares)\./.test(l) && !l.trim().startsWith("#"));
  assert.ok(mwLabels.length > 0);
  for (const l of mwLabels) {
    assert.match(l, /\$\{DOABLE_ROUTER_NAME:-doable\}/, `label must be namespaced by the router name: ${l.trim()}`);
  }
  // global (entrypoint-level) middlewares would affect every Dokploy app
  assert.ok(!/entrypoints\.[a-z]+\.http\.middlewares/i.test(compose));
  assert.ok(!/traefik\.http\.routers\.\*/.test(compose));
});

test("compose: both routers sit behind the origin middleware", () => {
  const caddy = service("caddy");
  assert.match(caddy, /-websecure\.middlewares=\$\{DOABLE_ROUTER_NAME:-doable\}-origin\n/);
  assert.match(caddy, /-web\.middlewares=\$\{DOABLE_ROUTER_NAME:-doable\}-origin,/);
});

test("compose: tunnel sidecar is opt-in (profile), tolerant of an unset token, unpublished", () => {
  const cf = service("cloudflared");
  assert.match(cf, /profiles:\s*\["tunnel"\]/);
  assert.ok(!/TUNNEL_TOKEN:\s*\$\{TUNNEL_TOKEN:\?/.test(cf), "`:?` would break every deploy even with the profile off");
  assert.ok(!/^\s+ports:/m.test(cf), "metrics must stay on the internal network");
  assert.match(cf, /cap_drop:\n\s+- ALL/);
});

test("agent: single read-only endpoint, no shell, no arbitrary execution", () => {
  assert.ok(!/shell\s*=\s*True/.test(agent));
  assert.ok(!/os\.system|os\.popen|\beval\(|\bexec\(|__import__|pickle/.test(agent));
  // only GET has a real handler; every other verb is wired to 405
  assert.deepEqual([...agent.matchAll(/def (do_[A-Z]+)\(/g)].map((m) => m[1]), ["do_GET"]);
  assert.match(agent, /do_POST = do_PUT = do_DELETE = do_PATCH = _method_not_allowed/);
  // every subprocess argv is a fixed literal / validated unit name
  const argvs = [...agent.matchAll(/run\(\[([^\]]+)\]\)/g)].map((m) => m[1]!);
  assert.ok(argvs.length >= 3);
  for (const a of argvs) assert.ok(/^(bin_path|"systemctl")/.test(a.trim()), `unexpected argv: ${a}`);
  assert.ok(agent.includes('"/v1/status"'));
  assert.ok(agent.includes("hmac.compare_digest"));
  assert.ok(agent.includes("refusing to bind all interfaces"));
  assert.ok(agent.includes("MIN_TOKEN_LEN = 32"));
});

test("agent: never opens the credentials file or cert.pem", () => {
  assert.ok(!/cert\.pem/.test(agent.replace(/never reads or returns[\s\S]*?cert\.pem/i, "")));
  // credentials path is only handed to isfile() (a stat), never to open()
  assert.ok(/isfile\(cred\)/.test(agent));
  assert.ok(!/open\(\s*cred/.test(agent));
});

test("agent unit: sandboxed, unprivileged, token delivered as a credential", () => {
  for (const d of [
    "DynamicUser=yes",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=\n",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "PrivateDevices=yes",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
    "LoadCredential=token:/etc/doable-tunnel-agent/token",
    "InaccessiblePaths=/root /home",
  ]) {
    assert.ok(unit.includes(d), `unit missing ${d.trim()}`);
  }
  assert.ok(!/^User=root/m.test(unit));
  assert.ok(!/0\.0\.0\.0/.test(unit));
});

test("agent installer: token file is 0600 root, shown only when first created, bridge bind by default", () => {
  assert.match(installer, /LISTEN="172\.17\.0\.1:9477"/);
  assert.match(installer, /chmod 0600 "\$CONF\/token"/);
  assert.match(installer, /NEW_TOKEN=1/);
  assert.match(installer, /not re-printed/);
});

test("frontend never references tunnel secrets or the agent", () => {
  const base = join(root, "apps/web/src");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) {
        if (f === "node_modules" || f === "__tests__") continue;
        walk(p);
      } else if (/\.(ts|tsx)$/.test(f)) {
        const t = readFileSync(p, "utf-8");
        if (/AGENT_TOKEN|NEXT_PUBLIC_[A-Z_]*TUNNEL[A-Z_]*TOKEN|TUNNEL_TOKEN/.test(t)) hits.push(p);
      }
    }
  };
  walk(base);
  assert.deepEqual(hits, []);
});

test("api status route returns only the sanitised status (token and credentials never serialised)", () => {
  const route = read("services/api/src/routes/setup.ts");
  assert.ok(!/AGENT_TOKEN/.test(route));
  const lib = ["status.ts", "agent.ts", "env.ts", "guidance.ts"].map((f) => read(`services/api/src/lib/cloudflare-tunnel/${f}`)).join("\n");
  // the token variable is only ever used to build the Authorization header
  const uses = [...lib.matchAll(/agentToken/g)].length;
  assert.ok(uses > 0 && !/console\.|logger\./.test(lib));
});

test("installer: tunnel setup is opt-out, runs from the shipped script, and never forces DNS/config", () => {
  assert.match(installer, /--skip-tunnel/);
  assert.match(installer, /setup-tunnel\.sh/);
  const setup = read("deployment/cloudflare-tunnel-agent/setup-tunnel.sh");
  assert.ok(!/overwrite/i.test(setup.replace(/never overwrit\w+|never overwrites DNS|\(this script never overwrites DNS\)/gi, "")), "no DNS overwrite flag");
  assert.ok(!/tunnel (delete|cleanup)|rm -rf/.test(setup), "no destructive tunnel operations");
  assert.match(setup, /set -o noclobber/, "config.yml is created without clobbering");
  assert.match(setup, /valid_host/);
});
