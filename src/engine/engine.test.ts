import { createDemo, Fleet } from "./fleet.ts";
import type { Inventory, PatchRef, Report } from "./model.ts";
import { Rmm, RmmError } from "./rmm.ts";
import { DAY, HOUR, inWindow, MIN } from "./time.ts";

// Sunday Dec 13 2026, 07:30 UTC = 02:30 in Ottawa.
const SUN_0230 = Date.UTC(2026, 11, 13, 7, 30);
// Tuesday Dec 8 2026, 01:00 UTC = Monday 20:00 in Ottawa.
const MON_2000 = Date.UTC(2026, 11, 8, 1, 0);

const inv = (hostname: string, role: "workstation" | "server" = "workstation"): Inventory => ({
  hostname, os: { family: "windows", name: "Windows 11 Pro", version: "24H2" }, role, cpuCores: 8, memGb: 16, agentVersion: "test",
});
const patch = (id: string, severity: PatchRef["severity"] = "critical", releasedAt = MON_2000 - HOUR): PatchRef => ({ id, title: id, severity, requiresReboot: false, releasedAt });
const report = (missing: PatchRef[] = [], extra: Partial<Report> = {}): Report => ({
  metrics: { cpuPct: 10, memPct: 40, uptimeSec: 1000, disks: [{ mount: "C:", sizeGb: 100, freeGb: 50 }] },
  services: [{ name: "wuauserv", running: true }, { name: "Spooler", running: true }],
  missing, pendingReboot: false, results: [], ...extra,
});

function setup() {
  const rmm = new Rmm({
    clients: [{ id: "c", name: "Client" }],
    sites: [{ id: "s", clientId: "c", name: "Office", timeZone: "America/Toronto", token: "tok" }],
  });
  return rmm;
}

describe("maintenance windows", () => {
  it("uses the site's local time", () => {
    const sunday = [{ days: [0], start: 2, hours: 3 }];
    expect(inWindow(SUN_0230, "America/Toronto", sunday)).toBe(true);
    expect(inWindow(SUN_0230 + 3 * HOUR, "America/Toronto", sunday)).toBe(false);
    // Halifax is one hour ahead: 03:30 there, still inside.
    expect(inWindow(SUN_0230, "America/Halifax", sunday)).toBe(true);
    expect(inWindow(SUN_0230 + 2 * HOUR, "America/Halifax", sunday)).toBe(false);
  });

  it("handles a window that runs past midnight", () => {
    const late = [{ days: [6], start: 22, hours: 6 }]; // Saturday 22:00 to Sunday 04:00
    expect(inWindow(SUN_0230, "America/Toronto", late)).toBe(true);
    expect(inWindow(SUN_0230 + 2 * HOUR, "America/Toronto", late)).toBe(false);
  });
});

describe("enrollment and check-in", () => {
  it("rejects a wrong token and a wrong secret", () => {
    const rmm = setup();
    expect(() => rmm.enroll("nope", inv("A"), MON_2000)).toThrow(RmmError);
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    expect(() => rmm.checkIn(deviceId, secret + "x", report(), MON_2000)).toThrow(/credentials/);
    expect(rmm.checkIn(deviceId, secret, report(), MON_2000).watch).toEqual(["wuauserv", "Spooler"]);
  });

  it("rejects a malformed report", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    expect(() => rmm.checkIn(deviceId, secret, { metrics: {} } as unknown as Report, MON_2000)).toThrow(/Bad report/);
  });

  it("auto-approves critical patches only", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    rmm.checkIn(deviceId, secret, report([patch("CRIT"), patch("IMP", "important")]), MON_2000);
    expect(rmm.approvals.get("CRIT")?.state).toBe("approved");
    expect(rmm.approvals.has("IMP")).toBe(false);
  });
});

describe("patch rings", () => {
  function fleet(pilot: number, broad: number) {
    const rmm = setup();
    const devs: { id: string; secret: string }[] = [];
    for (let i = 0; i < pilot + broad; i++) {
      const r = rmm.enroll("tok", inv(`D${i}`), MON_2000, { ring: i < pilot ? "pilot" : "broad" });
      devs.push({ id: r.deviceId, secret: r.secret });
    }
    const p = patch("P1");
    for (const d of devs) rmm.checkIn(d.id, d.secret, report([p]), MON_2000);
    return { rmm, devs, p };
  }

  it("opens pilot at once and holds broad for its deferral", () => {
    const { rmm } = fleet(2, 4);
    const r = rmm.rollout("P1", MON_2000);
    expect(r.pilot.open).toBe(true);
    expect(r.broad.open).toBe(false);
    expect(r.broad.reason).toMatch(/Deferred 2 days/);
  });

  it("waits for pilot progress, then blocks on a bad success rate", () => {
    const { rmm, devs } = fleet(4, 4);
    const later = MON_2000 + 3 * DAY;
    expect(rmm.rollout("P1", later).broad.reason).toMatch(/0% done/);
    // Two pilots install, two fail.
    devs.slice(0, 4).forEach((d, i) => {
      rmm.devices.get(d.id)!.installed["P1"] = later;
      if (i >= 2) {
        delete rmm.devices.get(d.id)!.installed["P1"];
        rmm.devices.get(d.id)!.failures["P1"] = { count: 1, error: "x", at: later };
      }
      if (i < 2) rmm.devices.get(d.id)!.report = report([]);
    });
    const r = rmm.rollout("P1", later);
    expect(r.pilot).toMatchObject({ installed: 2, failed: 2, pending: 0 });
    expect(r.broad.open).toBe(false);
    expect(r.broad.reason).toMatch(/50% success/);
  });

  it("does not schedule a declined patch", () => {
    const { rmm } = fleet(1, 0);
    rmm.approve("P1", "declined", "tech", MON_2000);
    rmm.evaluate(MON_2000);
    expect(rmm.jobs).toHaveLength(0);
    expect(rmm.rollout("P1", MON_2000).pilot.reason).toBe("Declined");
  });
});

describe("jobs", () => {
  it("installs only inside the window, delivers at check-in, records the result", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000, { ring: "pilot" });
    const noon = MON_2000 - 6 * HOUR - 30 * MIN; // Monday 13:30 local: no window
    rmm.checkIn(deviceId, secret, report([patch("P1", "critical", noon - HOUR)]), noon);
    rmm.evaluate(noon);
    expect(rmm.jobs).toHaveLength(0);

    rmm.checkIn(deviceId, secret, report([patch("P1")]), MON_2000);
    rmm.evaluate(MON_2000);
    expect(rmm.jobs).toHaveLength(1);
    expect(rmm.jobs[0]).toMatchObject({ status: "queued", by: "policy" });

    const got = rmm.checkIn(deviceId, secret, report([patch("P1")]), MON_2000 + 5 * MIN);
    expect(got.jobs[0].spec).toEqual({ kind: "install", patchIds: ["P1"], reboot: "prompt" });
    rmm.checkIn(deviceId, secret, report([], { results: [{ jobId: got.jobs[0].id, ok: true, output: "OK", installed: ["P1"] }] }), MON_2000 + 10 * MIN);
    expect(rmm.jobs[0].status).toBe("done");
    expect(rmm.rollout("P1", MON_2000 + 10 * MIN).pilot).toMatchObject({ installed: 1, pending: 0, reason: "Complete" });
  });

  it("retries a failed install after 12 hours, then alerts", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000, { ring: "pilot" });
    const p = patch("P1");
    let t = MON_2000;
    const fail = () => {
      rmm.checkIn(deviceId, secret, report([p]), t);
      rmm.evaluate(t);
      const job = rmm.checkIn(deviceId, secret, report([p]), t + MIN).jobs[0];
      rmm.checkIn(deviceId, secret, report([p], { results: [{ jobId: job.id, ok: false, output: "", failed: [{ id: "P1", error: "boom" }] }] }), t + 2 * MIN);
    };
    fail();
    rmm.evaluate(t + 30 * MIN);
    expect(rmm.jobs).toHaveLength(1); // too soon to retry
    t += DAY;
    fail();
    expect(rmm.devices.get(deviceId)!.failures.P1.count).toBe(2);
    const alert = rmm.alerts.find((a) => a.monitor === "patch-failed");
    expect(alert?.message).toMatch(/boom/);
    t += DAY;
    rmm.checkIn(deviceId, secret, report([p]), t);
    rmm.evaluate(t);
    expect(rmm.jobs).toHaveLength(2); // gave up
  });

  it("refuses scripts that are not on the allow-list", () => {
    const rmm = setup();
    const { deviceId } = rmm.enroll("tok", inv("A"), MON_2000);
    expect(() => rmm.queueJob(deviceId, { kind: "script", script: "rm -rf /" }, "tech", MON_2000)).toThrow(/not allowed/);
    expect(rmm.queueJob(deviceId, { kind: "script", script: "disk-usage" }, "tech", MON_2000).status).toBe("queued");
  });

  it("fails a job whose result never comes back", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    rmm.queueJob(deviceId, { kind: "script", script: "disk-usage" }, "tech", MON_2000);
    rmm.checkIn(deviceId, secret, report(), MON_2000);
    rmm.evaluate(MON_2000 + 2 * HOUR);
    expect(rmm.jobs[0]).toMatchObject({ status: "failed", output: "No result from the agent." });
  });
});

describe("monitors", () => {
  it("raises, escalates and resolves a disk alert", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    const disk = (freeGb: number) => report([], { metrics: { cpuPct: 10, memPct: 40, uptimeSec: 1, disks: [{ mount: "C:", sizeGb: 100, freeGb }] } });
    rmm.checkIn(deviceId, secret, disk(8), MON_2000);
    const a = rmm.alerts[0];
    expect(a).toMatchObject({ monitor: "disk", severity: "warning", state: "open" });
    rmm.ack(a.id, "tech", MON_2000);
    rmm.checkIn(deviceId, secret, disk(3), MON_2000 + MIN);
    expect(rmm.alerts).toHaveLength(1);
    expect(a).toMatchObject({ severity: "critical", state: "open" }); // escalation re-opens an acked alert
    rmm.checkIn(deviceId, secret, disk(40), MON_2000 + 2 * MIN);
    expect(a.state).toBe("resolved");
  });

  it("alerts on stopped services and on servers going offline, not laptops", () => {
    const rmm = setup();
    const ws = rmm.enroll("tok", inv("LAPTOP"), MON_2000);
    const srv = rmm.enroll("tok", inv("SRV", "server"), MON_2000);
    rmm.checkIn(ws.deviceId, ws.secret, report([], { services: [{ name: "Spooler", running: false }] }), MON_2000);
    rmm.checkIn(srv.deviceId, srv.secret, report(), MON_2000);
    expect(rmm.alerts.map((a) => a.monitor)).toEqual(["service"]);
    rmm.evaluate(MON_2000 + HOUR);
    const offline = rmm.alerts.filter((a) => a.monitor === "offline");
    expect(offline.map((a) => a.deviceId)).toEqual([srv.deviceId]);
    expect(offline[0].severity).toBe("critical");
    // The laptop's service alert stays open while it is offline: its data is stale, not fixed.
    expect(rmm.alerts.find((a) => a.monitor === "service")?.state).toBe("open");
  });

  it("flags patches past their SLA", () => {
    const rmm = setup();
    const { deviceId, secret } = rmm.enroll("tok", inv("A"), MON_2000);
    rmm.checkIn(deviceId, secret, report([patch("OLD", "critical", MON_2000 - 8 * DAY)]), MON_2000);
    expect(rmm.alerts[0]).toMatchObject({ monitor: "patch-sla", severity: "critical" });
    expect(rmm.isCompliant(rmm.devices.get(deviceId)!, MON_2000)).toBe(false);
  });
});

describe("simulated fleet", () => {
  it("tells the demo's stories over two weeks", () => {
    const { rmm, fleet, now: start } = createDemo((clients, sites) => new Rmm({ clients, sites }));
    expect(rmm.devices.size).toBe(new Fleet().devices.length);
    expect(rmm.devices.size).toBeGreaterThan(150);
    const open = (m: string, host: string) =>
      rmm.alerts.some((a) => a.monitor === m && a.state !== "resolved" && rmm.devices.get(a.deviceId)!.inventory.hostname === host);
    expect(open("offline", "CVM-NAS02")).toBe(true);
    expect(open("cpu", "CVM-CAD-03")).toBe(true);
    expect(open("service", "RDG-WB-WS07")).toBe(true);

    let now = start;
    for (let i = 0; i < 14 * 48; i++) {
      now += 30 * MIN;
      fleet.step(rmm, now, 30 * MIN);
      if (i === 4) for (const id of rmm.catalog.keys()) if (!rmm.approvals.has(id)) rmm.approve(id, "approved", "tech", now);
      rmm.evaluate(now);
    }
    expect(rmm.compliance(now).fleet).toBeGreaterThan(0.9);
    const win11 = rmm.rollout("WIN11-2026-12", now);
    expect(win11.pilot.reason).toBe("Complete");
    expect(win11.broad.installed / win11.broad.affected).toBeGreaterThan(0.95);
    expect(rmm.rollout("WS2022-2026-12", now).servers.reason).toBe("Complete");
    // The bad printer driver failed on pilot machines, so it never reached the broad ring.
    const prn = rmm.rollout("PRN-DRV-6.4", now);
    expect(prn.pilot.failed).toBeGreaterThan(0);
    expect(prn.broad).toMatchObject({ open: false, installed: 0 });
    expect(prn.broad.reason).toMatch(/Blocked/);
    expect(open("disk", "BYT-FS01")).toBe(true);
    expect(open("patch-failed", "GLB-HB-POS02")).toBe(true);
  });
});
