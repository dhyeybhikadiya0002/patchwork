// A simulated MSP fleet: 5 fictional client companies, about 170 devices.
// Each simulated device behaves like an agent: it checks in, reports, and runs the jobs it gets.
// It talks to the same Rmm methods the HTTP server uses for real agents.

import type { Client, Disk, Inventory, JobResult, JobSpec, OsFamily, PatchRef, Report, Ring, Role, Severity, Site } from "./model.ts";
import type { Rmm } from "./rmm.ts";
import { DAY, HOUR, localTime, MIN } from "./time.ts";

type OsKey = "win11" | "win10" | "ws2022" | "ws2019" | "ubuntu" | "macos";

const OS: Record<OsKey, { family: OsFamily; name: string; version: string }> = {
  win11: { family: "windows", name: "Windows 11 Pro", version: "24H2" },
  win10: { family: "windows", name: "Windows 10 Pro", version: "22H2" },
  ws2022: { family: "windows", name: "Windows Server 2022", version: "21H2" },
  ws2019: { family: "windows", name: "Windows Server 2019", version: "1809" },
  ubuntu: { family: "linux", name: "Ubuntu", version: "24.04 LTS" },
  macos: { family: "macos", name: "macOS", version: "15.7.2" },
};

interface CatalogPatch extends PatchRef {
  batch: "nov" | "dec";
  applies: (os: OsKey, role: Role) => boolean;
  /** Share of devices where this patch always fails. */
  failRate?: number;
  error?: string;
}

const NOV = Date.UTC(2026, 10, 10, 18);
/** Patch Tuesday, Dec 8 2026, 13:00 in Ottawa. */
export const DEC_RELEASE = Date.UTC(2026, 11, 8, 18);
/** The demo starts on Patch Tuesday morning. */
export const DEMO_START = Date.UTC(2026, 11, 8, 16);
const ENROLLED = Date.UTC(2026, 10, 2, 14);
const WARMUP = Date.UTC(2026, 11, 7, 5);

const win = (os: OsKey) => os === "win11" || os === "win10" || os === "ws2022" || os === "ws2019";
const patch = (p: Omit<CatalogPatch, "releasedAt"> & { releasedAt?: number }): CatalogPatch => ({ releasedAt: p.batch === "nov" ? NOV : DEC_RELEASE, ...p });

export const CATALOG: CatalogPatch[] = [
  patch({ batch: "nov", id: "WIN11-2026-11", title: "2026-11 cumulative update for Windows 11", severity: "critical", requiresReboot: true, applies: (o) => o === "win11" }),
  patch({ batch: "nov", id: "WIN10-2026-11", title: "2026-11 cumulative update for Windows 10", severity: "critical", requiresReboot: true, applies: (o) => o === "win10" }),
  patch({ batch: "nov", id: "WS2022-2026-11", title: "2026-11 cumulative update for Server 2022", severity: "critical", requiresReboot: true, applies: (o) => o === "ws2022" }),
  patch({ batch: "nov", id: "WS2019-2026-11", title: "2026-11 cumulative update for Server 2019", severity: "critical", requiresReboot: true, applies: (o) => o === "ws2019" }),
  patch({ batch: "nov", id: "UBU-KERNEL-2026-11", title: "Linux kernel security update (Nov)", severity: "important", requiresReboot: true, applies: (o) => o === "ubuntu" }),
  patch({ batch: "dec", id: "WIN11-2026-12", title: "2026-12 cumulative update for Windows 11", severity: "critical", requiresReboot: true, applies: (o) => o === "win11" }),
  patch({ batch: "dec", id: "WIN10-2026-12", title: "2026-12 cumulative update for Windows 10", severity: "critical", requiresReboot: true, applies: (o) => o === "win10" }),
  patch({ batch: "dec", id: "WS2022-2026-12", title: "2026-12 cumulative update for Server 2022", severity: "critical", requiresReboot: true, applies: (o) => o === "ws2022" }),
  patch({ batch: "dec", id: "WS2019-2026-12", title: "2026-12 cumulative update for Server 2019", severity: "critical", requiresReboot: true, applies: (o) => o === "ws2019" }),
  patch({ batch: "dec", id: "DOTNET-8.0.23", title: ".NET 8 runtime security update", severity: "important", requiresReboot: false, applies: (o) => win(o) }),
  patch({ batch: "dec", id: "BROWSER-2026-12", title: "Web browser security update", severity: "important", requiresReboot: false, applies: (_o, r) => r === "workstation" }),
  patch({
    batch: "dec", id: "PRN-DRV-6.4", title: "Printer driver 6.4 (vendor update)", severity: "moderate", requiresReboot: false,
    applies: (o, r) => win(o) && r === "workstation", failRate: 0.45, error: "0x80070643 driver package rejected",
  }),
  patch({ batch: "dec", id: "UBU-OPENSSL-2026-12", title: "OpenSSL security update", severity: "important", requiresReboot: false, applies: (o) => o === "ubuntu" }),
  patch({ batch: "dec", id: "UBU-KERNEL-2026-12", title: "Linux kernel security update (Dec)", severity: "important", requiresReboot: true, applies: (o) => o === "ubuntu" }),
  patch({ batch: "dec", id: "MAC-15.7.3", title: "macOS 15.7.3 security update", severity: "important", requiresReboot: true, applies: (o) => o === "macos" }),
];

interface Group {
  prefix: string;
  count: number;
  os: OsKey | OsKey[];
  role: Role;
  pos?: boolean;
}

interface SiteSpec {
  id: string;
  name: string;
  timeZone: string;
  groups: Group[];
}

const ws = (prefix: string, count: number, os: OsKey | OsKey[] = "win11", pos = false): Group => ({ prefix, count, os, role: "workstation", pos });
const srv = (prefix: string, os: OsKey): Group => ({ prefix, count: 1, os, role: "server" });

const SPEC: { client: Client; sites: SiteSpec[] }[] = [
  {
    client: { id: "rdg", name: "Rideau Dental Group" },
    sites: [
      { id: "rdg-wb", name: "Westboro clinic", timeZone: "America/Toronto", groups: [ws("RDG-WB-WS", 22), srv("RDG-WB-SRV01", "ws2022")] },
      { id: "rdg-or", name: "Orléans clinic", timeZone: "America/Toronto", groups: [ws("RDG-OR-WS", 14, ["win11", "win11", "win11", "win10"]), srv("RDG-OR-SRV01", "ws2019")] },
    ],
  },
  {
    client: { id: "byt", name: "Bytown Legal LLP" },
    sites: [
      {
        id: "byt-dt", name: "Downtown office", timeZone: "America/Toronto",
        groups: [ws("BYT-DT-WS", 52), ws("BYT-DT-MAC", 6, "macos"), srv("BYT-FS01", "ws2022"), srv("BYT-DC01", "ws2022"), srv("BYT-APP01", "ubuntu")],
      },
      { id: "byt-hx", name: "Halifax office", timeZone: "America/Halifax", groups: [ws("BYT-HX-WS", 12), srv("BYT-HX-SRV01", "ws2019")] },
    ],
  },
  {
    client: { id: "cvm", name: "Carp Valley Machining" },
    sites: [
      {
        id: "cvm-pl", name: "Plant", timeZone: "America/Toronto",
        groups: [ws("CVM-OFF-WS", 10), ws("CVM-CAD-", 6), ws("CVM-FLR-", 8, "win10"), srv("CVM-SRV01", "ws2019"), srv("CVM-NAS02", "ubuntu"), srv("CVM-GW01", "ubuntu")],
      },
    ],
  },
  {
    client: { id: "ghv", name: "Gatineau Hills Veterinary" },
    sites: [
      { id: "ghv-ch", name: "Chelsea clinic", timeZone: "America/Toronto", groups: [ws("GHV-CH-WS", 9), srv("GHV-CH-SRV01", "ws2022")] },
      { id: "ghv-wk", name: "Wakefield clinic", timeZone: "America/Toronto", groups: [ws("GHV-WK-WS", 6)] },
    ],
  },
  {
    client: { id: "glb", name: "Glebe Coffee Co." },
    sites: [
      { id: "glb-gl", name: "Glebe café + office", timeZone: "America/Toronto", groups: [ws("GLB-GL-POS", 3, "win11", true), ws("GLB-OFF-", 2, ["win11", "macos"])] },
      { id: "glb-hb", name: "Hintonburg café", timeZone: "America/Toronto", groups: [ws("GLB-HB-POS", 3, "win11", true)] },
      { id: "glb-bw", name: "ByWard café", timeZone: "America/Toronto", groups: [ws("GLB-BW-POS", 3, "win11", true)] },
      { id: "glb-wb", name: "Wellington West café", timeZone: "America/Toronto", groups: [ws("GLB-WW-POS", 2, "win11", true)] },
    ],
  },
];

/** Stable pseudo-random number in [0, 1) from a string. */
export function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

interface SimDevice {
  host: string;
  token: string;
  timeZone: string;
  osKey: OsKey;
  role: Role;
  ring: Ring;
  pos: boolean;
  id?: string;
  secret?: string;
  installed: Set<string>;
  disks: Disk[];
  /** GB per day lost on the first disk that is not the system disk, or the system disk. */
  drift: number;
  cpuBase: number;
  memBase: number;
  services: Record<string, boolean>;
  pendingReboot: boolean;
  bootAt: number;
  rebootAt?: number;
  leftOn: boolean;
  dead: boolean;
  flaky: boolean;
  hotCpu: boolean;
  neverReboots: boolean;
  results: JobResult[];
  nextCheckIn: number;
  lastStep: number;
}

export class Fleet {
  clients: Client[] = [];
  sites: Site[] = [];
  devices: SimDevice[] = [];
  /** When the December patches come out. The dashboard can move it earlier. */
  releaseAt = DEC_RELEASE;

  constructor() {
    for (const { client, sites } of SPEC) {
      this.clients.push(client);
      for (const s of sites) {
        const token = `${s.id}-${hash01(s.id).toString(36).slice(2, 10)}`;
        this.sites.push({ id: s.id, clientId: client.id, name: s.name, timeZone: s.timeZone, token });
        for (const g of s.groups) {
          for (let i = 1; i <= g.count; i++) {
            const host = g.count === 1 && g.role === "server" ? g.prefix : `${g.prefix}${String(i).padStart(2, "0")}`;
            const osKey = Array.isArray(g.os) ? g.os[(i - 1) % g.os.length] : g.os;
            this.devices.push(this.make(host, token, s.timeZone, osKey, g.role, !!g.pos, i));
          }
        }
      }
    }
  }

  private make(host: string, token: string, timeZone: string, osKey: OsKey, role: Role, pos: boolean, i: number): SimDevice {
    const r = (k: string) => hash01(host + k);
    const server = role === "server";
    const fam = OS[osKey].family;
    const disks: Disk[] =
      fam === "windows"
        ? server
          ? [{ mount: "C:", sizeGb: 120, freeGb: 40 + r("c") * 30 }, { mount: "D:", sizeGb: 2000, freeGb: 600 + r("d") * 600 }]
          : [{ mount: "C:", sizeGb: r("sz") < 0.5 ? 256 : 512, freeGb: 0 }]
        : [{ mount: "/", sizeGb: server ? 500 : 512, freeGb: 120 + r("r") * 200 }];
    if (!server && fam === "windows") disks[0].freeGb = disks[0].sizeGb * (0.18 + r("f") * 0.5);
    const services: Record<string, boolean> = {};
    for (const s of SERVICE_NAMES[fam][role]) services[s] = true;
    const d: SimDevice = {
      host, token, timeZone, osKey, role, pos,
      ring: server ? "servers" : i % 10 === 1 ? "pilot" : "broad",
      installed: new Set(CATALOG.filter((p) => p.batch === "nov").map((p) => p.id)),
      disks,
      drift: 0.05 + r("dr") * 0.3,
      cpuBase: 4 + r("cpu") * 25,
      memBase: 35 + r("mem") * 40,
      services,
      pendingReboot: false,
      bootAt: ENROLLED - r("boot") * 10 * DAY,
      leftOn: pos ? r("on") < 0.7 : r("on") < 0.55,
      dead: false,
      flaky: false,
      hotCpu: false,
      neverReboots: !server && r("nr") < 0.05,
      results: [],
      nextCheckIn: 0,
      lastStep: WARMUP,
    };
    // The stories the demo tells.
    if (host === "BYT-FS01") {
      d.disks[1] = { mount: "D:", sizeGb: 4000, freeGb: 4000 * 0.112 };
      d.drift = 4000 * 0.011; // about 1.1% of the disk per day
    }
    if (host === "CVM-NAS02") {
      d.dead = true;
      d.installed.delete("UBU-KERNEL-2026-11");
    }
    if (host === "GLB-HB-POS02") {
      d.flaky = true;
      d.installed.delete("WIN11-2026-11");
    }
    if (host === "CVM-CAD-03") d.hotCpu = true;
    if (host === "RDG-WB-WS07") d.services.Spooler = false;
    return d;
  }

  /** Enroll every simulated device with the RMM, the way an installer would. */
  enrollAll(rmm: Rmm): void {
    for (const d of this.devices) {
      const inv: Inventory = {
        hostname: d.host,
        os: OS[d.osKey],
        role: d.role,
        cpuCores: d.role === "server" ? 16 : d.host.includes("CAD") ? 12 : 8,
        memGb: d.role === "server" ? 64 : d.host.includes("CAD") ? 64 : 16,
        agentVersion: "1.4.2",
        simulated: true,
      };
      const r = rmm.enroll(d.token, inv, ENROLLED, { ring: d.ring, id: d.host.toLowerCase() });
      d.id = r.deviceId;
      d.secret = r.secret;
    }
  }

  releaseNow(now: number): void {
    if (now < this.releaseAt) this.releaseAt = now;
  }

  released(now: number): boolean {
    return now >= this.releaseAt;
  }

  private releaseTime(p: CatalogPatch): number {
    return p.batch === "dec" ? this.releaseAt : p.releasedAt;
  }

  online(d: SimDevice, t: number): boolean {
    if (d.dead) return false;
    if (d.role === "server") return true;
    const l = localTime(t, d.timeZone);
    const slot = Math.floor(t / HOUR);
    const roll = hash01(`${d.host}@${slot}`);
    if (d.pos) return (l.hour >= 6 && l.hour < 21) || (d.leftOn && roll < 0.95);
    const workday = l.day >= 1 && l.day <= 5 && l.hour >= 7 && l.hour < 18;
    if (workday) return roll < 0.95;
    return d.leftOn ? roll < 0.93 : roll < 0.04;
  }

  missing(d: SimDevice, now: number): PatchRef[] {
    return CATALOG.filter((p) => now >= this.releaseTime(p) && p.applies(d.osKey, d.role) && !d.installed.has(p.id)).map((p) => ({
      id: p.id, title: p.title, severity: p.severity as Severity, requiresReboot: p.requiresReboot, releasedAt: this.releaseTime(p),
    }));
  }

  /** Advance the fleet to `now`: devices that are online and due check in. */
  step(rmm: Rmm, now: number, tickMs: number): void {
    const interval = Math.max(rmm.policy.checkInSec * 1000, tickMs);
    for (const d of this.devices) {
      if (!d.id || !d.secret) continue;
      this.drift(d, now);
      if (!this.online(d, now) || now < d.nextCheckIn) continue;
      const resp = rmm.checkIn(d.id, d.secret, this.report(d, now), now, interval);
      d.results = resp.jobs.map((j) => this.run(d, j.id, j.spec, now));
      d.nextCheckIn = now + interval * (0.85 + hash01(d.host + now) * 0.3);
    }
  }

  /** The dead NAS checked in last on Dec 5, then went quiet. */
  lastWords(rmm: Rmm): void {
    for (const d of this.devices) {
      if (d.dead && d.id && d.secret) rmm.checkIn(d.id, d.secret, this.report(d, Date.UTC(2026, 11, 5, 13)), Date.UTC(2026, 11, 5, 13));
    }
  }

  private drift(d: SimDevice, now: number): void {
    const days = Math.max(0, now - d.lastStep) / DAY;
    d.lastStep = now;
    const disk = d.disks[d.disks.length - 1];
    disk.freeGb = Math.max(0.5, disk.freeGb - d.drift * days);
    if (d.pendingReboot && d.rebootAt && now >= d.rebootAt) this.reboot(d, now);
  }

  private report(d: SimDevice, now: number): Report {
    const noise = hash01(`${d.host}#${Math.floor(now / (5 * MIN))}`);
    const spike = noise > 0.97 ? 40 : 0;
    const cpu = d.hotCpu ? 93 + noise * 6 : Math.min(100, d.cpuBase + noise * 12 + spike);
    return {
      metrics: {
        cpuPct: Math.round(cpu),
        memPct: Math.round(d.memBase + noise * 10),
        uptimeSec: Math.floor((now - d.bootAt) / 1000),
        disks: d.disks.map((x) => ({ ...x, freeGb: Math.round(x.freeGb * 10) / 10 })),
      },
      services: Object.entries(d.services).map(([name, running]) => ({ name, running })),
      missing: this.missing(d, now),
      pendingReboot: d.pendingReboot,
      results: d.results,
    };
  }

  private reboot(d: SimDevice, now: number): void {
    d.pendingReboot = false;
    d.rebootAt = undefined;
    d.bootAt = now;
  }

  private run(d: SimDevice, jobId: string, spec: JobSpec, now: number): JobResult {
    if (spec.kind === "reboot") {
      this.reboot(d, now);
      return { jobId, ok: true, output: "Restarting now." };
    }
    if (spec.kind === "script") return { jobId, ...this.script(d, spec.script, now) };
    const installed: string[] = [];
    const failed: { id: string; error: string }[] = [];
    const lines: string[] = [];
    for (const id of spec.patchIds) {
      const p = CATALOG.find((x) => x.id === id);
      if (!p || d.installed.has(id) || !p.applies(d.osKey, d.role)) continue;
      let error = "";
      if (d.flaky) error = "0x8024402C cannot reach update source";
      else if (p.failRate && hash01(d.host + id) < p.failRate) error = p.error ?? "install failed";
      else if (hash01(`${d.host}${id}${now}`) < 0.01) error = "0x80240022 install failed, will retry";
      if (error) {
        failed.push({ id, error });
        lines.push(`FAILED  ${p.title}: ${error}`);
      } else {
        installed.push(id);
        d.installed.add(id);
        if (p.requiresReboot) d.pendingReboot = true;
        lines.push(`OK      ${p.title}`);
      }
    }
    if (d.pendingReboot) {
      if (spec.reboot === "auto") {
        this.reboot(d, now);
        lines.push("Rebooted to finish the install.");
      } else {
        d.rebootAt = d.neverReboots ? undefined : now + (2 + hash01(d.host + "rb" + now) * 30) * HOUR;
        lines.push("Asked the user to restart.");
      }
    }
    return { jobId, ok: failed.length === 0, output: lines.join("\n") || "Nothing to install.", installed, failed };
  }

  private script(d: SimDevice, name: string, now: number): { ok: boolean; output: string } {
    const os = OS[d.osKey];
    switch (name) {
      case "system-info":
        return { ok: true, output: `Host: ${d.host}\nOS: ${os.name} ${os.version}\nUptime: ${((now - d.bootAt) / DAY).toFixed(1)} days\nAgent: 1.4.2` };
      case "disk-usage":
        return { ok: true, output: d.disks.map((x) => `${x.mount.padEnd(4)} ${x.freeGb.toFixed(1).padStart(8)} GB free of ${x.sizeGb} GB (${((x.freeGb / x.sizeGb) * 100).toFixed(1)}%)`).join("\n") };
      case "top-processes":
        return {
          ok: true,
          output: (d.hotCpu ? "cadrender.exe      71.2%\n" : "") + "MsMpEng.exe         6.1%\nexplorer.exe        2.4%\nsvchost.exe         1.9%\nagent               0.3%",
        };
      case "network-info":
        return { ok: true, output: `eth0  10.${Math.floor(hash01(d.token) * 200)}.${Math.floor(hash01(d.host) * 250)}.${10 + Math.floor(hash01(d.host + "ip") * 200)}/24  up 1 Gb/s` };
      case "clear-temp": {
        const disk = d.disks[d.disks.length - 1];
        const freed = Math.min(disk.sizeGb * 0.1, disk.sizeGb - disk.freeGb);
        disk.freeGb += freed;
        d.drift = Math.min(d.drift, disk.sizeGb * 0.001);
        return { ok: true, output: `Removed 18,422 temp files and old logs on ${disk.mount}\nFreed ${freed.toFixed(1)} GB` };
      }
    }
    return { ok: false, output: `Unknown script ${name}` };
  }
}

const SERVICE_NAMES: Record<OsFamily, Record<Role, string[]>> = {
  windows: { workstation: ["wuauserv", "Spooler"], server: ["LanmanServer", "W32Time", "wuauserv"] },
  linux: { workstation: ["cron"], server: ["ssh", "cron"] },
  macos: { workstation: [], server: [] },
};

/** Build the demo: seed the fleet, enroll it, and run it up to Patch Tuesday morning. */
export function createDemo(makeRmm: (clients: Client[], sites: Site[]) => Rmm): { rmm: Rmm; fleet: Fleet; now: number } {
  const fleet = new Fleet();
  const rmm = makeRmm(fleet.clients, fleet.sites);
  fleet.enrollAll(rmm);
  fleet.lastWords(rmm);
  let now = WARMUP;
  const step = 10 * MIN;
  fleet.step(rmm, now, step);
  for (const id of rmm.catalog.keys()) if (!rmm.approvals.has(id)) rmm.approve(id, "approved", "dhyey", NOV + DAY);
  while (now < DEMO_START) {
    fleet.step(rmm, now, step);
    rmm.evaluate(now);
    now += step;
  }
  // Drop the start-up noise: the first hours, before every device had reported.
  rmm.history = rmm.history.filter((h) => h.t >= WARMUP + 10 * HOUR);
  rmm.feed = [{ at: now, kind: "enroll", text: `Monitoring ${rmm.devices.size} devices for ${fleet.clients.length} clients` }];
  return { rmm, fleet, now };
}
