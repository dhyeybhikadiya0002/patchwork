import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server.ts";
import type { Snapshot } from "../src/engine/snapshot.ts";

const hasGo = (() => {
  try {
    execFileSync("go", ["version"]);
    return true;
  } catch {
    return false;
  }
})();

const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("server", () => {
  it("rejects bad tokens and bad device credentials", async () => {
    const s = await start({ port: 0, sim: false, agentToken: "good", tickMs: 100 });
    const base = `http://127.0.0.1:${s.port}`;
    try {
      const inv = { hostname: "x", os: { family: "linux", name: "Ubuntu", version: "24.04" }, role: "server", cpuCores: 2, memGb: 4, agentVersion: "t" };
      expect((await post(base, "/api/agent/enroll", { token: "bad", inventory: inv })).status).toBe(401);
      const ok = await (await post(base, "/api/agent/enroll", { token: "good", inventory: inv })).json();
      expect(ok.deviceId).toBeTruthy();
      const r = await post(base, "/api/agent/checkin", {}, { authorization: `Bearer ${ok.deviceId}:wrong` });
      expect(r.status).toBe(401);
      expect((await post(base, "/api/agent/checkin", {}, {})).status).toBe(401);
      // The secret is stored hashed.
      expect(s.rmm.devices.get(ok.deviceId)!.secretHash).not.toBe(ok.secret);
      expect((await post(base, "/api/jobs", { deviceId: ok.deviceId, spec: { kind: "script", script: "bash -c id" } })).status).toBe(400);
    } finally {
      await s.close();
    }
  });

  it("keeps the dashboard API closed when an admin token is set", async () => {
    const s = await start({ port: 0, sim: false, adminToken: "letmein", tickMs: 100 });
    const base = `http://127.0.0.1:${s.port}`;
    try {
      expect((await fetch(base + "/api/state")).status).toBe(403);
      expect((await fetch(base + "/api/state", { headers: { "x-admin-token": "letmein" } })).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it("serves the simulated fleet", async () => {
    const s = await start({ port: 0, tickMs: 100 });
    try {
      const snap: Snapshot = await (await fetch(`http://127.0.0.1:${s.port}/api/state`)).json();
      expect(snap.mode).toBe("server");
      expect(snap.devices.length).toBeGreaterThan(150);
      expect(snap.clients.map((c) => c.name)).toContain("Lab (real agents)");
      const again = await fetch(`http://127.0.0.1:${s.port}/api/state?v=${s.rmm.version}`);
      expect([200, 204]).toContain(again.status);
    } finally {
      await s.close();
    }
  });

  it.skipIf(!hasGo)("enrolls the real Go agent and runs a script on it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-agent-"));
    const bin = join(dir, "patchwork-agent");
    execFileSync("go", ["build", "-o", bin, "."], { cwd: new URL("../agent/", import.meta.url).pathname });
    const s = await start({ port: 0, sim: false, agentToken: "lab-token", tickMs: 100 });
    const base = `http://127.0.0.1:${s.port}`;
    const agent = () =>
      new Promise<void>((resolve, reject) => {
        // Async, so the server in this same process can answer.
        import("node:child_process").then(({ execFile }) =>
          execFile(bin, ["-server", base, "-token", "lab-token", "-state", join(dir, "state.json"), "-role", "server", "-once"], (err) => (err ? reject(err) : resolve())),
        );
      });
    try {
      await agent();
      let snap: Snapshot = await (await fetch(base + "/api/state")).json();
      const dev = snap.devices.find((d) => !d.simulated)!;
      expect(dev).toBeTruthy();
      expect(dev.clientName).toBe("Lab (real agents)");
      expect(dev.cpuCores).toBeGreaterThan(0);
      expect(dev.disks.length).toBeGreaterThan(0);

      expect((await post(base, "/api/jobs", { deviceId: dev.id, spec: { kind: "script", script: "disk-usage" } })).status).toBe(200);
      await agent(); // picks up the job, runs it, reports back
      snap = await (await fetch(base + "/api/state")).json();
      const job = snap.devices.find((d) => d.id === dev.id)!.jobs[0];
      expect(job.status).toBe("done");
      expect(job.output).toMatch(/GB free/);
    } finally {
      await s.close();
    }
  });
});
