// The dashboard talks to one of two back ends with the same interface:
// - ServerApi: a running Patchwork server (real agents plus the simulated fleet)
// - LocalApi: the same engine running in this browser tab (used on GitHub Pages)

import { createDemo, type Fleet } from "../engine/fleet.ts";
import type { JobSpec } from "../engine/model.ts";
import { Rmm } from "../engine/rmm.ts";
import { snapshot, type Snapshot } from "../engine/snapshot.ts";

export interface Api {
  mode: "server" | "local";
  subscribe(fn: (s: Snapshot) => void): void;
  approve(patchId: string, state: "approved" | "declined"): Promise<void>;
  ack(alertId: string): Promise<void>;
  job(deviceId: string, spec: JobSpec): Promise<void>;
  installNow(deviceId: string): Promise<void>;
  setSpeed(speed: number): Promise<void>;
  release(): Promise<void>;
}

const TECH = "you";

export async function connect(): Promise<Api> {
  if (!new URLSearchParams(location.search).has("local")) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 1200);
      const r = await fetch("./api/state", { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok && (r.headers.get("content-type") ?? "").includes("json")) {
        const s = (await r.json()) as Snapshot;
        if (s.mode === "server") return new ServerApi(s);
      }
    } catch {
      // No server here. Fall through to the in-browser simulation.
    }
  }
  return new LocalApi();
}

class ServerApi implements Api {
  mode = "server" as const;
  private last: Snapshot;
  private fns: ((s: Snapshot) => void)[] = [];

  constructor(first: Snapshot) {
    this.last = first;
    setInterval(() => void this.poll(), 1000);
  }

  subscribe(fn: (s: Snapshot) => void): void {
    this.fns.push(fn);
    fn(this.last);
  }

  private async poll(): Promise<void> {
    try {
      const r = await fetch(`./api/state?v=${this.last.version}`);
      if (r.status !== 200) return;
      this.last = await r.json();
      for (const f of this.fns) f(this.last);
    } catch {
      // Server restarting. Try again next second.
    }
  }

  private async post(path: string, body: unknown): Promise<void> {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    await this.poll();
  }

  approve = (patchId: string, state: "approved" | "declined") => this.post("./api/approve", { patchId, state });
  ack = (alertId: string) => this.post("./api/ack", { alertId });
  job = (deviceId: string, spec: JobSpec) => this.post("./api/jobs", { deviceId, spec });
  installNow = (deviceId: string) => this.post("./api/jobs", { deviceId, installNow: true });
  setSpeed = (speed: number) => this.post("./api/sim", { speed });
  release = () => this.post("./api/sim", { release: true });
}

class LocalApi implements Api {
  mode = "local" as const;
  private rmm: Rmm;
  private fleet: Fleet;
  private now: number;
  private speed = 600;
  private fns: ((s: Snapshot) => void)[] = [];
  private sentVersion = -1;
  private lastEmit = 0;

  constructor() {
    const demo = createDemo((clients, sites) => new Rmm({ clients, sites }));
    this.rmm = demo.rmm;
    this.fleet = demo.fleet;
    this.now = demo.now;
    const tick = 250;
    setInterval(() => {
      if (this.speed > 0) {
        this.now += tick * this.speed;
        this.fleet.step(this.rmm, this.now, tick * this.speed);
        this.rmm.evaluate(this.now);
      }
      if (performance.now() - this.lastEmit > 450) this.emit();
    }, tick);
  }

  private emit(force = false): void {
    if (!force && this.rmm.version === this.sentVersion) return;
    this.sentVersion = this.rmm.version;
    this.lastEmit = performance.now();
    const s = snapshot(this.rmm, this.now, { mode: "local", speed: this.speed, released: this.fleet.released(this.now) });
    for (const f of this.fns) f(s);
  }

  subscribe(fn: (s: Snapshot) => void): void {
    this.fns.push(fn);
    this.emit(true);
  }

  private act(f: () => void): Promise<void> {
    f();
    this.rmm.version++;
    this.emit(true);
    return Promise.resolve();
  }

  approve = (patchId: string, state: "approved" | "declined") => this.act(() => this.rmm.approve(patchId, state, TECH, this.now));
  ack = (alertId: string) => this.act(() => this.rmm.ack(alertId, TECH, this.now));
  job = (deviceId: string, spec: JobSpec) => this.act(() => void this.rmm.queueJob(deviceId, spec, TECH, this.now));
  installNow = (deviceId: string) => this.act(() => void this.rmm.installNow(deviceId, TECH, this.now));
  setSpeed = (speed: number) => this.act(() => (this.speed = speed));
  release = () => this.act(() => this.fleet.releaseNow(this.now));
}
