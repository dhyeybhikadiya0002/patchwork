// The RMM core. The HTTP server and the browser simulation both drive this class.
// Every method takes `now`, so tests and the simulation can control time.

import type {
  AgentJob, Alert, Approval, Client, Device, FeedEvent, Inventory, Job, JobResult, JobSpec, MonitorKind,
  PatchInfo, PatchRef, Report, Ring, Severity, Site,
} from "./model.ts";
import { RINGS } from "./model.ts";
import { defaultPolicy, SCRIPTS, type Policy } from "./policy.ts";
import { DAY, HOUR, inWindow } from "./time.ts";

export class RmmError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Secrets {
  /** A new random secret for a device. */
  make(): string;
  /** One-way hash. Only the hash is stored. */
  hash(secret: string): string;
}

export interface RingState {
  ring: Ring;
  affected: number;
  installed: number;
  failed: number;
  pending: number;
  open: boolean;
  reason: string;
}

export type DeviceStatus = "online" | "offline";

export interface HistoryPoint {
  t: number;
  fleet: number;
  clients: Record<string, number>;
  openAlerts: number;
}

let counter = 0;
const defaultSecrets: Secrets = {
  make: () => `s${++counter}-${Math.random().toString(36).slice(2)}`,
  hash: (s) => s,
};

export class Rmm {
  clients: Client[];
  sites: Site[];
  policy: Policy;
  devices = new Map<string, Device>();
  jobs: Job[] = [];
  alerts: Alert[] = [];
  approvals = new Map<string, Approval>();
  catalog = new Map<string, PatchInfo>();
  feed: FeedEvent[] = [];
  history: HistoryPoint[] = [];
  /** Goes up on every change. The dashboard uses it to skip work. */
  version = 0;
  private secrets: Secrets;
  private seq = 0;
  private openedRings = new Set<string>();

  constructor(opts: { clients: Client[]; sites: Site[]; policy?: Policy; secrets?: Secrets }) {
    this.clients = opts.clients;
    this.sites = opts.sites;
    this.policy = opts.policy ?? defaultPolicy();
    this.secrets = opts.secrets ?? defaultSecrets;
  }

  private id(prefix: string): string {
    return `${prefix}${(++this.seq).toString(36)}`;
  }

  private event(at: number, kind: FeedEvent["kind"], text: string): void {
    this.feed.push({ at, kind, text });
    if (this.feed.length > 300) this.feed.splice(0, this.feed.length - 300);
  }

  site(id: string): Site {
    const s = this.sites.find((x) => x.id === id);
    if (!s) throw new RmmError(404, `Unknown site ${id}`);
    return s;
  }

  clientOf(d: Device): Client {
    const site = this.site(d.siteId);
    return this.clients.find((c) => c.id === site.clientId)!;
  }

  // ---------- Agent side ----------

  /** An agent joins a site with that site's token. Returns the device id and its secret, once. */
  enroll(token: string, inventory: Inventory, now: number, opts: { ring?: Ring; id?: string } = {}): { deviceId: string; secret: string } {
    const site = this.sites.find((s) => s.token === token);
    if (!site || !token) throw new RmmError(401, "Unknown enrollment token");
    checkInventory(inventory);
    const secret = this.secrets.make();
    const ring: Ring = opts.ring ?? (inventory.role === "server" ? "servers" : "broad");
    const device: Device = {
      id: opts.id ?? this.id("d"),
      siteId: site.id,
      secretHash: this.secrets.hash(secret),
      inventory,
      ring,
      enrolledAt: now,
      lastSeen: now,
      intervalMs: this.policy.checkInSec * 1000,
      cpuHistory: [],
      installed: {},
      failures: {},
    };
    this.devices.set(device.id, device);
    this.event(now, "enroll", `${inventory.hostname} joined ${this.clientOf(device).name} · ${site.name}`);
    this.version++;
    return { deviceId: device.id, secret };
  }

  /** Throws 401 if the device id or secret is wrong. */
  authenticate(deviceId: string, secret: string): Device {
    const d = this.devices.get(deviceId);
    if (!d || !safeEqual(d.secretHash, this.secrets.hash(secret))) throw new RmmError(401, "Bad device credentials");
    return d;
  }

  /**
   * An agent reports in. It sends inventory, metrics, missing patches and results of earlier jobs.
   * It gets back the jobs queued for it and the services to watch.
   */
  checkIn(deviceId: string, secret: string, report: Report, now: number, intervalMs?: number): { jobs: AgentJob[]; watch: string[] } {
    const d = this.authenticate(deviceId, secret);
    checkReport(report);
    d.lastSeen = now;
    d.intervalMs = Math.max(intervalMs ?? 0, this.policy.checkInSec * 1000);
    d.report = report;
    d.cpuHistory.push(report.metrics.cpuPct);
    if (d.cpuHistory.length > 12) d.cpuHistory.shift();
    if (report.pendingReboot) d.pendingRebootSince ??= now;
    else d.pendingRebootSince = undefined;

    for (const p of report.missing) this.learnPatch(p, now);
    for (const r of report.results) this.applyResult(d, r, now);

    const jobs: AgentJob[] = [];
    for (const j of this.jobs) {
      if (j.deviceId === d.id && j.status === "queued") {
        j.status = "sent";
        j.sentAt = now;
        jobs.push({ id: j.id, spec: j.spec });
      }
    }
    this.monitorDevice(d, now);
    this.version++;
    return { jobs, watch: this.watchList(d) };
  }

  watchList(d: Device): string[] {
    return this.policy.services[d.inventory.os.family][d.inventory.role];
  }

  private learnPatch(p: PatchRef, now: number): void {
    if (this.catalog.has(p.id)) return;
    const info: PatchInfo = { ...p, releasedAt: p.releasedAt || now, firstSeen: now };
    this.catalog.set(p.id, info);
    this.event(now, "release", `New ${p.severity} patch: ${p.title}`);
    if (this.policy.autoApprove.includes(p.severity)) {
      this.approvals.set(p.id, { state: "approved", at: now, by: `policy (auto: ${p.severity})` });
      this.event(now, "approval", `Auto-approved ${p.title}`);
    }
  }

  private applyResult(d: Device, r: JobResult, now: number): void {
    const job = this.jobs.find((j) => j.id === r.jobId && j.deviceId === d.id);
    if (!job || job.status !== "sent") return;
    job.status = r.ok ? "done" : "failed";
    job.finishedAt = now;
    job.output = String(r.output).slice(0, 8000);
    for (const id of r.installed ?? []) {
      d.installed[id] = now;
      delete d.failures[id];
    }
    for (const f of r.failed ?? []) {
      const prev = d.failures[f.id];
      d.failures[f.id] = { count: (prev?.count ?? 0) + 1, error: String(f.error).slice(0, 300), at: now };
    }
    if (!r.ok) this.event(now, "job", `${label(job.spec)} failed on ${d.inventory.hostname}`);
  }

  // ---------- Technician side ----------

  approve(patchId: string, state: "approved" | "declined", by: string, now: number): void {
    const p = this.catalog.get(patchId);
    if (!p) throw new RmmError(404, `Unknown patch ${patchId}`);
    this.approvals.set(patchId, { state, at: now, by });
    this.event(now, "approval", `${by} ${state} ${p.title}`);
    this.version++;
  }

  ack(alertId: string, by: string, now: number): void {
    const a = this.alerts.find((x) => x.id === alertId);
    if (!a) throw new RmmError(404, "Unknown alert");
    if (a.state === "open") {
      a.state = "acked";
      a.ackedBy = by;
      a.lastSeenAt = now;
      this.version++;
    }
  }

  queueJob(deviceId: string, spec: JobSpec, by: string, now: number): Job {
    const d = this.devices.get(deviceId);
    if (!d) throw new RmmError(404, "Unknown device");
    if (spec.kind === "script" && !(spec.script in SCRIPTS)) throw new RmmError(400, `Script not allowed: ${spec.script}`);
    if (spec.kind === "install" && !spec.patchIds.length) throw new RmmError(400, "No patches to install");
    const job: Job = { id: this.id("j"), deviceId, spec, status: "queued", by, createdAt: now };
    this.jobs.push(job);
    if (this.jobs.length > 2000) this.jobs.splice(0, this.jobs.length - 2000);
    if (by !== "policy") this.event(now, "job", `${by} queued ${label(spec)} on ${d.inventory.hostname}`);
    this.version++;
    return job;
  }

  /** Install every approved, released patch on one device now, ignoring rings and windows. */
  installNow(deviceId: string, by: string, now: number): Job {
    const d = this.devices.get(deviceId);
    if (!d) throw new RmmError(404, "Unknown device");
    const ids = (d.report?.missing ?? []).filter((p) => this.approvals.get(p.id)?.state === "approved").map((p) => p.id);
    return this.queueJob(deviceId, { kind: "install", patchIds: ids, reboot: d.inventory.role === "server" ? "auto" : "prompt" }, by, now);
  }

  // ---------- Periodic work ----------

  status(d: Device, now: number): DeviceStatus {
    return now - d.lastSeen > d.intervalMs * this.policy.offlineAfterMissed ? "offline" : "online";
  }

  /**
   * Run monitors, time out lost jobs and schedule patch installs. Call it every minute or so.
   * New jobs go out at each device's next check-in.
   */
  evaluate(now: number): void {
    for (const j of this.jobs) {
      if (j.status !== "sent") continue;
      const d = this.devices.get(j.deviceId);
      if (now - (j.sentAt ?? now) > Math.max(HOUR, 3 * (d?.intervalMs ?? 0))) {
        j.status = "failed";
        j.finishedAt = now;
        j.output = "No result from the agent.";
      }
    }
    for (const d of this.devices.values()) this.monitorDevice(d, now);

    const rings = new Map<string, Record<Ring, RingState>>();
    for (const id of this.catalog.keys()) {
      const st = this.rollout(id, now);
      rings.set(id, st);
      for (const r of RINGS) {
        const key = `${id}:${r}`;
        if (st[r].open && st[r].affected > 0 && !this.openedRings.has(key)) {
          this.openedRings.add(key);
          if (r !== "pilot") this.event(now, "ring", `${cap(r)} ring started: ${this.catalog.get(id)!.title}`);
        }
      }
    }
    for (const d of this.devices.values()) this.schedule(d, rings, now);

    const last = this.history[this.history.length - 1];
    if (!last || Math.floor(now / HOUR) > Math.floor(last.t / HOUR)) {
      const s = this.compliance(now);
      this.history.push({ t: now, fleet: s.fleet, clients: s.clients, openAlerts: this.alerts.filter((a) => a.state !== "resolved").length });
      if (this.history.length > 24 * 30) this.history.shift();
    }
    this.version++;
  }

  private schedule(d: Device, rings: Map<string, Record<Ring, RingState>>, now: number): void {
    if (this.status(d, now) === "offline" || !d.report) return;
    const busy = this.jobs.some((j) => j.deviceId === d.id && (j.status === "queued" || j.status === "sent"));
    if (busy) return;
    if (!inWindow(now, this.site(d.siteId).timeZone, this.policy.rings[d.ring].windows)) return;
    const ids = d.report.missing
      .filter((p) => rings.get(p.id)?.[d.ring].open)
      .filter((p) => {
        const f = d.failures[p.id];
        return !f || (f.count < this.policy.maxInstallAttempts && now - f.at >= this.policy.retryAfterHours * HOUR);
      })
      .map((p) => p.id);
    if (ids.length) {
      this.queueJob(d.id, { kind: "install", patchIds: ids, reboot: d.inventory.role === "server" ? "auto" : "prompt" }, "policy", now);
    }
  }

  /** Where a patch stands in each ring, and whether that ring may install it now. */
  rollout(patchId: string, now: number): Record<Ring, RingState> {
    const out = {} as Record<Ring, RingState>;
    for (const r of RINGS) out[r] = { ring: r, affected: 0, installed: 0, failed: 0, pending: 0, open: false, reason: "" };
    for (const d of this.devices.values()) {
      const s = out[d.ring];
      const installed = patchId in d.installed;
      const fail = d.failures[patchId];
      const missing = d.report?.missing.some((p) => p.id === patchId) ?? false;
      if (!installed && !fail && !missing) continue;
      s.affected++;
      if (installed && !missing) s.installed++;
      else if (fail) s.failed++;
      else s.pending++;
    }
    const approval = this.approvals.get(patchId);
    for (const r of RINGS) {
      const s = out[r];
      const rule = this.policy.rings[r];
      if (!approval) {
        s.reason = "Waiting for approval";
        continue;
      }
      if (approval.state === "declined") {
        s.reason = "Declined";
        continue;
      }
      const opensAt = approval.at + rule.deferDays * DAY;
      if (now < opensAt) {
        s.reason = `Deferred ${rule.deferDays} days after approval`;
        continue;
      }
      let affected = 0, installed = 0, failed = 0;
      for (const prev of rule.after) {
        affected += out[prev].affected;
        installed += out[prev].installed;
        failed += out[prev].failed;
      }
      const done = installed + failed;
      if (affected > 0 && done / affected < rule.minDone) {
        s.reason = `Waiting: earlier rings ${pct(done / affected)} done (needs ${pct(rule.minDone)})`;
        continue;
      }
      if (done > 0 && installed / done < rule.minSuccess) {
        s.reason = `Blocked: earlier rings ${pct(installed / done)} success (needs ${pct(rule.minSuccess)})`;
        continue;
      }
      s.open = true;
      s.reason =
        s.affected === 0 ? "No devices need it"
        : s.pending > 0 ? "Installing in maintenance windows"
        : s.failed > 0 ? `Done · ${s.failed} failed`
        : "Complete";
    }
    return out;
  }

  // ---------- Monitors ----------

  private monitorDevice(d: Device, now: number): void {
    const found: { monitor: MonitorKind; detail: string; severity: "critical" | "warning"; message: string }[] = [];
    const server = d.inventory.role === "server";
    if (this.status(d, now) === "offline") {
      if (this.policy.offlineAlertRoles.includes(d.inventory.role)) found.push({ monitor: "offline", detail: "", severity: server ? "critical" : "warning", message: "Agent has not checked in" });
      // Other data is stale. Keep those alerts as they are.
      this.sync(d, found, now, ["offline"]);
      return;
    }
    const r = d.report;
    if (r) {
      const pol = this.policy;
      for (const disk of r.metrics.disks) {
        const free = disk.sizeGb > 0 ? (disk.freeGb / disk.sizeGb) * 100 : 100;
        if (free < pol.disk.warnFreePct) {
          found.push({
            monitor: "disk", detail: disk.mount, severity: free < pol.disk.critFreePct ? "critical" : "warning",
            message: `${disk.mount} has ${free.toFixed(1)}% free (${disk.freeGb.toFixed(1)} of ${disk.sizeGb} GB)`,
          });
        }
      }
      const h = d.cpuHistory.slice(-pol.cpu.samples);
      if (h.length === pol.cpu.samples && h.every((c) => c >= pol.cpu.pct)) {
        found.push({ monitor: "cpu", detail: "", severity: "warning", message: `CPU at ${Math.round(h[h.length - 1])}% for ${pol.cpu.samples} check-ins` });
      }
      const watch = this.watchList(d);
      for (const s of r.services) {
        if (watch.includes(s.name) && !s.running) {
          found.push({ monitor: "service", detail: s.name, severity: server ? "critical" : "warning", message: `Service ${s.name} is stopped` });
        }
      }
      const late = r.missing.filter((p) => now - (this.catalog.get(p.id)?.releasedAt ?? now) > pol.slaDays[p.severity] * DAY);
      if (late.length) {
        const worst = late.some((p) => p.severity === "critical");
        found.push({
          monitor: "patch-sla", detail: "", severity: worst ? "critical" : "warning",
          message: `${late.length} patch${late.length > 1 ? "es" : ""} past SLA: ${late.map((p) => p.title).join(", ")}`,
        });
      }
      if (d.pendingRebootSince && now - d.pendingRebootSince > pol.rebootGraceDays * DAY) {
        found.push({ monitor: "reboot", detail: "", severity: "warning", message: `Reboot pending for ${Math.floor((now - d.pendingRebootSince) / DAY)} days` });
      }
      const stuck = Object.entries(d.failures).filter(([id, f]) => f.count >= pol.maxInstallAttempts && r.missing.some((p) => p.id === id));
      if (stuck.length) {
        found.push({
          monitor: "patch-failed", detail: "", severity: "warning",
          message: `Install failed ${pol.maxInstallAttempts} times: ${stuck.map(([id, f]) => `${this.catalog.get(id)?.title ?? id} (${f.error})`).join("; ")}`,
        });
      }
    }
    this.sync(d, found, now, ["offline", "disk", "cpu", "service", "patch-sla", "reboot", "patch-failed"]);
  }

  /** Open new alerts, refresh existing ones, and resolve the ones whose condition cleared. */
  private sync(d: Device, found: { monitor: MonitorKind; detail: string; severity: "critical" | "warning"; message: string }[], now: number, checked: MonitorKind[]): void {
    const keys = new Set<string>();
    for (const f of found) {
      const key = `${d.id}|${f.monitor}|${f.detail}`;
      keys.add(key);
      const a = this.alerts.find((x) => x.key === key && x.state !== "resolved");
      if (a) {
        a.lastSeenAt = now;
        a.message = f.message;
        if (f.severity === "critical" && a.severity !== "critical") {
          a.severity = "critical";
          if (a.state === "acked") a.state = "open";
        }
        continue;
      }
      this.alerts.push({ id: this.id("a"), key, deviceId: d.id, monitor: f.monitor, severity: f.severity, message: f.message, openedAt: now, lastSeenAt: now, state: "open" });
      if (f.severity === "critical") this.event(now, "alert", `${d.inventory.hostname}: ${f.message}`);
    }
    for (const a of this.alerts) {
      if (a.deviceId === d.id && a.state !== "resolved" && checked.includes(a.monitor) && !keys.has(a.key)) {
        a.state = "resolved";
        a.resolvedAt = now;
      }
    }
    if (this.alerts.length > 3000) {
      const keep = this.alerts.filter((a) => a.state !== "resolved");
      const resolved = this.alerts.filter((a) => a.state === "resolved").slice(-1000);
      this.alerts = [...resolved, ...keep];
    }
  }

  // ---------- Reports ----------

  /** A device is compliant when no missing patch is past its SLA and no install is stuck. */
  isCompliant(d: Device, now: number): boolean {
    const r = d.report;
    if (!r) return false;
    return !r.missing.some((p) => {
      const info = this.catalog.get(p.id);
      const late = now - (info?.releasedAt ?? now) > this.policy.slaDays[p.severity] * DAY;
      const stuck = (d.failures[p.id]?.count ?? 0) >= this.policy.maxInstallAttempts;
      return late || stuck;
    });
  }

  /** Share of devices with no missing approved patch, for the fleet and per client. */
  compliance(now: number): { fleet: number; clients: Record<string, number> } {
    const per: Record<string, [number, number]> = {};
    let ok = 0, all = 0;
    for (const d of this.devices.values()) {
      const c = this.clientOf(d).id;
      per[c] ??= [0, 0];
      const good = this.isCompliant(d, now) && !(d.report?.missing ?? []).some((p) => this.approvals.get(p.id)?.state === "approved" && this.isSevere(p.severity));
      per[c][1]++;
      all++;
      if (good) {
        per[c][0]++;
        ok++;
      }
    }
    const clients: Record<string, number> = {};
    for (const [k, [a, b]] of Object.entries(per)) clients[k] = b ? a / b : 1;
    return { fleet: all ? ok / all : 1, clients };
  }

  private isSevere(s: Severity): boolean {
    return s === "critical" || s === "important";
  }
}

export function label(spec: JobSpec): string {
  if (spec.kind === "install") return `install ${spec.patchIds.length} patch${spec.patchIds.length > 1 ? "es" : ""}`;
  if (spec.kind === "script") return `script ${spec.script}`;
  return "reboot";
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const SEV = new Set(["critical", "important", "moderate", "low"]);

function checkInventory(v: Inventory): void {
  const ok =
    v && typeof v.hostname === "string" && v.hostname.length > 0 && v.hostname.length <= 128 &&
    v.os && ["windows", "linux", "macos"].includes(v.os.family) && typeof v.os.name === "string" &&
    ["workstation", "server"].includes(v.role) && typeof v.agentVersion === "string";
  if (!ok) throw new RmmError(400, "Bad inventory");
}

function checkReport(r: Report): void {
  const ok =
    r && r.metrics && typeof r.metrics.cpuPct === "number" && Array.isArray(r.metrics.disks) &&
    Array.isArray(r.services) && Array.isArray(r.missing) && Array.isArray(r.results) &&
    r.missing.length <= 500 && r.missing.every((p) => typeof p.id === "string" && p.id.length <= 200 && SEV.has(p.severity));
  if (!ok) throw new RmmError(400, "Bad report");
}

