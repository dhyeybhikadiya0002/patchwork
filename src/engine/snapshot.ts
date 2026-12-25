// A plain-JSON view of the RMM for the dashboard. The server sends it; the browser simulation builds it directly.

import type { Alert, Disk, FeedEvent, Job, PatchInfo, Ring, Severity, Site } from "./model.ts";
import { RINGS } from "./model.ts";
import type { HistoryPoint, RingState, Rmm } from "./rmm.ts";
import { DAY, describeWindows } from "./time.ts";

export interface DeviceView {
  id: string;
  hostname: string;
  clientId: string;
  clientName: string;
  siteId: string;
  siteName: string;
  os: string;
  family: string;
  role: string;
  ring: Ring;
  status: "online" | "offline";
  lastSeen: number;
  enrolledAt: number;
  cpu: number;
  mem: number;
  cpuHistory: number[];
  cpuCores: number;
  memGb: number;
  uptimeSec: number;
  disks: Disk[];
  services: { name: string; running: boolean; watched: boolean }[];
  missing: { id: string; title: string; severity: Severity; approval: "approved" | "declined" | "pending"; late: boolean; failures: number; error?: string }[];
  pendingReboot: boolean;
  pendingRebootSince?: number;
  alerts: number;
  worst: "critical" | "warning" | null;
  compliant: boolean;
  agentVersion: string;
  simulated: boolean;
  jobs: JobView[];
}

export interface JobView extends Job {
  hostname: string;
  label: string;
}

export interface AlertView extends Alert {
  hostname: string;
  clientName: string;
}

export interface PatchView extends PatchInfo {
  approval: { state: "approved" | "declined"; at: number; by: string } | null;
  rings: Record<Ring, RingState>;
  missing: number;
}

export interface Snapshot {
  now: number;
  version: number;
  mode: "server" | "local";
  speed: number;
  released: boolean;
  clients: { id: string; name: string; devices: number; online: number; compliance: number; critical: number; warning: number }[];
  sites: Site[];
  devices: DeviceView[];
  alerts: AlertView[];
  patches: PatchView[];
  jobs: JobView[];
  feed: FeedEvent[];
  history: HistoryPoint[];
  fleet: { devices: number; online: number; compliance: number; critical: number; warning: number };
  rules: { ring: Ring; windows: string; deferDays: number; gate: string }[];
}

export function snapshot(rmm: Rmm, now: number, extra: { mode: "server" | "local"; speed: number; released: boolean }): Snapshot {
  const open = rmm.alerts.filter((a) => a.state !== "resolved");
  const byDevice = new Map<string, Alert[]>();
  for (const a of open) byDevice.set(a.deviceId, [...(byDevice.get(a.deviceId) ?? []), a]);
  const jobsByDevice = new Map<string, Job[]>();
  for (let i = rmm.jobs.length - 1; i >= 0; i--) {
    const j = rmm.jobs[i];
    const list = jobsByDevice.get(j.deviceId) ?? [];
    if (list.length < 6) list.push(j);
    jobsByDevice.set(j.deviceId, list);
  }
  const host = (id: string) => rmm.devices.get(id)?.inventory.hostname ?? id;
  const jobView = (j: Job): JobView => ({ ...j, hostname: host(j.deviceId), label: jobLabel(j) });

  const devices: DeviceView[] = [];
  for (const d of rmm.devices.values()) {
    const site = rmm.site(d.siteId);
    const client = rmm.clientOf(d);
    const r = d.report;
    const watch = rmm.watchList(d);
    const alerts = byDevice.get(d.id) ?? [];
    devices.push({
      id: d.id,
      hostname: d.inventory.hostname,
      clientId: client.id,
      clientName: client.name,
      siteId: site.id,
      siteName: site.name,
      os: `${d.inventory.os.name} ${d.inventory.os.version}`.trim(),
      family: d.inventory.os.family,
      role: d.inventory.role,
      ring: d.ring,
      status: rmm.status(d, now),
      lastSeen: d.lastSeen,
      enrolledAt: d.enrolledAt,
      cpu: r?.metrics.cpuPct ?? 0,
      mem: r?.metrics.memPct ?? 0,
      cpuHistory: d.cpuHistory,
      cpuCores: d.inventory.cpuCores,
      memGb: d.inventory.memGb,
      uptimeSec: r?.metrics.uptimeSec ?? 0,
      disks: r?.metrics.disks ?? [],
      services: (r?.services ?? []).map((s) => ({ ...s, watched: watch.includes(s.name) })),
      missing: (r?.missing ?? []).map((p) => {
        const info = rmm.catalog.get(p.id);
        const f = d.failures[p.id];
        return {
          id: p.id, title: p.title, severity: p.severity,
          approval: rmm.approvals.get(p.id)?.state ?? "pending",
          late: now - (info?.releasedAt ?? now) > rmm.policy.slaDays[p.severity] * DAY,
          failures: f?.count ?? 0, error: f?.error,
        };
      }),
      pendingReboot: r?.pendingReboot ?? false,
      pendingRebootSince: d.pendingRebootSince,
      alerts: alerts.length,
      worst: alerts.some((a) => a.severity === "critical") ? "critical" : alerts.length ? "warning" : null,
      compliant: rmm.isCompliant(d, now),
      agentVersion: d.inventory.agentVersion,
      simulated: !!d.inventory.simulated,
      jobs: (jobsByDevice.get(d.id) ?? []).map(jobView),
    });
  }

  const comp = rmm.compliance(now);
  const clients = rmm.clients.map((c) => {
    const ds = devices.filter((d) => d.clientId === c.id);
    const ids = new Set(ds.map((d) => d.id));
    const al = open.filter((a) => ids.has(a.deviceId));
    return {
      id: c.id, name: c.name, devices: ds.length,
      online: ds.filter((d) => d.status === "online").length,
      compliance: comp.clients[c.id] ?? 1,
      critical: al.filter((a) => a.severity === "critical").length,
      warning: al.filter((a) => a.severity === "warning").length,
    };
  });

  const missingCount = new Map<string, number>();
  for (const d of devices) for (const p of d.missing) missingCount.set(p.id, (missingCount.get(p.id) ?? 0) + 1);
  const patches: PatchView[] = [...rmm.catalog.values()]
    .map((p) => ({ ...p, approval: rmm.approvals.get(p.id) ?? null, rings: rmm.rollout(p.id, now), missing: missingCount.get(p.id) ?? 0 }))
    .sort((a, b) => b.releasedAt - a.releasedAt || sevRank(a.severity) - sevRank(b.severity) || a.title.localeCompare(b.title));

  const resolved = rmm.alerts.filter((a) => a.state === "resolved").slice(-40);
  const alertView = (a: Alert): AlertView => {
    const d = rmm.devices.get(a.deviceId);
    return { ...a, hostname: host(a.deviceId), clientName: d ? rmm.clientOf(d).name : "" };
  };

  return {
    now,
    version: rmm.version,
    ...extra,
    clients,
    sites: rmm.sites,
    devices,
    alerts: [...open, ...resolved].map(alertView),
    patches,
    jobs: rmm.jobs.slice(-80).reverse().map(jobView),
    feed: rmm.feed.slice(-80).reverse(),
    history: rmm.history,
    fleet: {
      devices: devices.length,
      online: devices.filter((d) => d.status === "online").length,
      compliance: comp.fleet,
      critical: open.filter((a) => a.severity === "critical").length,
      warning: open.filter((a) => a.severity === "warning").length,
    },
    rules: RINGS.map((ring) => {
      const r = rmm.policy.rings[ring];
      return {
        ring,
        windows: describeWindows(r.windows),
        deferDays: r.deferDays,
        gate: r.after.length ? `${r.after.join(" + ")} ≥ ${Math.round(r.minDone * 100)}% done and ≥ ${Math.round(r.minSuccess * 100)}% success` : "Starts at approval",
      };
    }),
  };
}

function jobLabel(j: Job): string {
  const s = j.spec;
  if (s.kind === "install") return `Install ${s.patchIds.length} patch${s.patchIds.length > 1 ? "es" : ""}`;
  if (s.kind === "script") return `Script: ${s.script}`;
  return "Reboot";
}

const sevRank = (s: Severity) => ["critical", "important", "moderate", "low"].indexOf(s);
