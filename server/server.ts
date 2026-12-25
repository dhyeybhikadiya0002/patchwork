// Patchwork server: the agent API, the dashboard API and the built dashboard.
// Run: npm run serve   (Node 22.6+, no other dependencies)
//
// Environment:
//   PORT=8080          port to listen on
//   SIM=0              start without the simulated fleet (only real agents)
//   SPEED=60           virtual seconds per real second (1 = real time)
//   AGENT_TOKEN=...    enrollment token for the "Lab" site (random if not set)
//   ADMIN_TOKEN=...    if set, dashboard API calls need header x-admin-token.
//                      If not set, the dashboard API answers only to this machine.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemo, Fleet } from "../src/engine/fleet.ts";
import type { Client, JobSpec, Site } from "../src/engine/model.ts";
import { Rmm, RmmError, type Secrets } from "../src/engine/rmm.ts";
import { snapshot } from "../src/engine/snapshot.ts";

const secrets: Secrets = {
  make: () => randomBytes(24).toString("base64url"),
  hash: (s) => createHash("sha256").update(s).digest("hex"),
};

const LAB_CLIENT: Client = { id: "lab", name: "Lab (real agents)" };

export interface Options {
  port?: number;
  sim?: boolean;
  speed?: number;
  agentToken?: string;
  adminToken?: string;
  distDir?: string;
  tickMs?: number;
}

/** A clock that can run faster than real time, so a two-week patch cycle fits in a demo. */
class Clock {
  base: number;
  realBase: number;
  speed: number;
  constructor(start: number, speed: number) {
    this.base = start;
    this.realBase = Date.now();
    this.speed = speed;
  }
  now(): number {
    return this.base + (Date.now() - this.realBase) * this.speed;
  }
  setSpeed(speed: number): void {
    this.base = this.now();
    this.realBase = Date.now();
    this.speed = speed;
  }
}

export function start(opts: Options = {}): Promise<{ server: Server; port: number; agentToken: string; rmm: Rmm; close: () => Promise<void> }> {
  const agentToken = opts.agentToken ?? `lab-${randomBytes(9).toString("base64url")}`;
  const lab: Site = { id: "lab", clientId: "lab", name: "Workbench", timeZone: "America/Toronto", token: agentToken };
  const make = (clients: Client[], sites: Site[]) => new Rmm({ clients: [...clients, LAB_CLIENT], sites: [...sites, lab], secrets });

  let rmm: Rmm;
  let fleet: Fleet | null = null;
  let clock: Clock;
  if (opts.sim ?? true) {
    const demo = createDemo(make);
    rmm = demo.rmm;
    fleet = demo.fleet;
    clock = new Clock(demo.now, opts.speed ?? 60);
  } else {
    rmm = make([], []);
    clock = new Clock(Date.now(), opts.speed ?? 1);
  }

  const tickMs = opts.tickMs ?? 500;
  const timer = setInterval(() => {
    const now = clock.now();
    fleet?.step(rmm, now, tickMs * clock.speed);
    rmm.evaluate(now);
  }, tickMs);

  const distDir = opts.distDir ?? fileURLToPath(new URL("../dist/", import.meta.url));

  const server = createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (e) {
      const status = e instanceof RmmError ? e.status : e instanceof SyntaxError ? 400 : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? "Server error" : (e as Error).message });
    }
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const now = clock.now();

    // ---- Agent API: open to the network, authenticated per device ----
    if (path === "/api/agent/enroll" && req.method === "POST") {
      const body = await json(req);
      const inventory = { ...body.inventory, simulated: false };
      const r = rmm.enroll(String(body.token ?? ""), inventory, now, { ring: body.ring === "pilot" ? "pilot" : undefined });
      console.log(`enrolled ${inventory.hostname} as ${r.deviceId}`);
      return send(res, 200, r);
    }
    if (path === "/api/agent/checkin" && req.method === "POST") {
      const [id, secret] = bearer(req);
      const body = await json(req);
      // Ask agents to check in at the policy rate in virtual time, but never faster than every 2 s.
      const realMs = Math.min(rmm.policy.checkInSec * 1000, Math.max(2000, (rmm.policy.checkInSec * 1000) / clock.speed));
      const r = rmm.checkIn(id, secret, body, now, realMs * clock.speed);
      return send(res, 200, { ...r, nextCheckInMs: realMs, serverTime: now });
    }

    // ---- Dashboard API: admin only ----
    if (path.startsWith("/api/")) {
      if (!isAdmin(req)) return send(res, 403, { error: "Dashboard API is local-only. Set ADMIN_TOKEN to allow remote access." });
      if (path === "/api/state" && req.method === "GET") {
        const since = Number(url.searchParams.get("v") ?? -1);
        if (since === rmm.version) {
          res.writeHead(204).end();
          return;
        }
        return send(res, 200, snapshot(rmm, now, { mode: "server", speed: clock.speed, released: fleet ? fleet.released(now) : true }));
      }
      if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
      const body = await json(req);
      const by = "technician";
      if (path === "/api/approve") {
        if (body.state !== "approved" && body.state !== "declined") throw new RmmError(400, "state must be approved or declined");
        rmm.approve(String(body.patchId), body.state, by, now);
      } else if (path === "/api/ack") {
        rmm.ack(String(body.alertId), by, now);
      } else if (path === "/api/jobs") {
        if (body.installNow) rmm.installNow(String(body.deviceId), by, now);
        else rmm.queueJob(String(body.deviceId), parseSpec(body.spec), by, now);
      } else if (path === "/api/sim") {
        if (typeof body.speed === "number" && body.speed >= 1 && body.speed <= 100_000) clock.setSpeed(body.speed);
        if (body.release) fleet?.releaseNow(now);
      } else {
        return send(res, 404, { error: "Not found" });
      }
      return send(res, 200, { ok: true, version: rmm.version });
    }

    // ---- Built dashboard ----
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed" });
    const rel = normalize(decodeURIComponent(path === "/" ? "/index.html" : path)).replace(/^([/\\])+/, "");
    if (rel.startsWith("..")) return send(res, 400, { error: "Bad path" });
    try {
      const data = await readFile(join(distDir, rel));
      res.writeHead(200, { "content-type": TYPES[extname(rel)] ?? "application/octet-stream", "x-content-type-options": "nosniff" });
      res.end(data);
    } catch {
      send(res, 404, { error: "Not found. Run `npm run build` first." });
    }
  }

  function isAdmin(req: IncomingMessage): boolean {
    if (opts.adminToken) {
      const got = Buffer.from(String(req.headers["x-admin-token"] ?? ""));
      const want = Buffer.from(opts.adminToken);
      return got.length === want.length && timingSafeEqual(got, want);
    }
    const ip = req.socket.remoteAddress ?? "";
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  }

  return new Promise((resolve) => {
    server.listen(opts.port ?? 8080, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server, port, agentToken, rmm,
        close: () => new Promise<void>((r) => { clearInterval(timer); server.close(() => r()); server.closeAllConnections(); }),
      });
    });
  });
}

function parseSpec(s: unknown): JobSpec {
  const spec = s as JobSpec;
  if (spec?.kind === "script" && typeof spec.script === "string") return { kind: "script", script: spec.script };
  if (spec?.kind === "reboot") return { kind: "reboot" };
  throw new RmmError(400, "Bad job spec");
}

function bearer(req: IncomingMessage): [string, string] {
  const h = String(req.headers.authorization ?? "");
  const m = /^Bearer ([^:\s]+):(\S+)$/.exec(h);
  if (!m) throw new RmmError(401, "Missing device credentials");
  return [m[1], m[2]];
}

async function json(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 512 * 1024) throw new RmmError(413, "Body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env;
  start({
    port: Number(env.PORT ?? 8080),
    sim: env.SIM !== "0",
    speed: env.SPEED ? Number(env.SPEED) : undefined,
    agentToken: env.AGENT_TOKEN,
    adminToken: env.ADMIN_TOKEN,
  }).then(({ port, agentToken }) => {
    console.log(`Patchwork on http://localhost:${port}/`);
    console.log(`Enroll an agent:  ./patchwork-agent -server http://<this-host>:${port} -token ${agentToken}`);
  });
}
