// Patchwork dashboard. Renders a Snapshot; every button calls the Api.

import type { Ring, Severity } from "../engine/model.ts";
import { SCRIPTS } from "../engine/policy.ts";
import type { AlertView, DeviceView, JobView, PatchView, Snapshot } from "../engine/snapshot.ts";
import { ago, DAY } from "../engine/time.ts";
import { connect, type Api } from "./api.ts";
import "./style.css";

type View = "overview" | "devices" | "alerts" | "patches" | "activity";

const ui = {
  view: "overview" as View,
  client: "all",
  status: "all",
  search: "",
  device: null as string | null,
  alertTab: "open" as "open" | "acked" | "resolved",
  script: "disk-usage",
  openJobs: new Set<string>(),
  toast: "",
};

let api: Api;
let snap: Snapshot;
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const fmtTime = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric" });
const pct = (x: number) => `${Math.round(x * 100)}%`;

const SPEEDS: [number, string][] = [
  [0, "Pause"],
  [60, "1 min/s"],
  [600, "10 min/s"],
  [3600, "1 h/s"],
  [21600, "6 h/s"],
];

const SEV_LABEL: Record<Severity, string> = { critical: "Critical", important: "Important", moderate: "Moderate", low: "Low" };

// ---------- shell ----------

function shell(): void {
  document.body.innerHTML = `
  <header class="top">
    <div class="brand"><span class="mark" aria-hidden="true"></span><div><b>Patchwork</b><small>RMM for managed service providers</small></div></div>
    <div class="clock"><span id="mode" class="chip"></span><span id="now"></span></div>
    <div class="speed" id="speed" role="group" aria-label="Simulation speed"></div>
    <button id="release" class="btn primary"></button>
  </header>
  <nav class="tabs" id="tabs"></nav>
  <main id="main"></main>
  <aside id="drawer" class="drawer" hidden></aside>
  <div id="toast" class="toast" hidden></div>
  <footer class="foot">Unofficial portfolio project by Dhyey Bhikadiya. Not affiliated with any RMM vendor. All companies and devices are fictional.</footer>`;

  $("#speed").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-speed]");
    if (b) void api.setSpeed(Number(b.dataset.speed));
  });
  $("#release").addEventListener("click", () => void api.release());
  $("#tabs").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-view]");
    if (b) go(b.dataset.view as View);
  });
  document.addEventListener("click", onClick);
  document.addEventListener("input", onInput);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && ui.device) closeDrawer();
  });
}

function go(view: View, opts: Partial<typeof ui> = {}): void {
  Object.assign(ui, opts);
  ui.view = view;
  render();
  $("#main").scrollTop = 0;
}

function closeDrawer(): void {
  ui.device = null;
  renderDrawer();
}

async function run(p: Promise<void>, ok: string): Promise<void> {
  try {
    await p;
    toast(ok);
  } catch (e) {
    toast(`Error: ${(e as Error).message}`);
  }
}

function toast(text: string): void {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout((toast as unknown as { t: number }).t);
  (toast as unknown as { t: number }).t = window.setTimeout(() => (t.hidden = true), 2600);
}

function onClick(e: MouseEvent): void {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!el) return;
  const a = el.dataset;
  switch (a.act) {
    case "device":
      ui.device = a.id!;
      renderDrawer();
      break;
    case "close":
      closeDrawer();
      break;
    case "client":
      go("devices", { client: a.id!, status: "all", search: "" });
      break;
    case "attention":
      go("devices", { client: "all", status: "attention", search: "" });
      break;
    case "approve":
      void run(api.approve(a.id!, "approved"), "Approved. Rings follow the policy.");
      break;
    case "decline":
      void run(api.approve(a.id!, "declined"), "Declined. No device will install it.");
      break;
    case "approve-all": {
      const ids = snap.patches.filter((p) => !p.approval && (p.severity === "important" || p.severity === "moderate")).map((p) => p.id);
      void run(Promise.all(ids.map((id) => api.approve(id, "approved"))).then(() => undefined), `Approved ${ids.length} patches.`);
      break;
    }
    case "ack":
      void run(api.ack(a.id!), "Acknowledged.");
      break;
    case "alert-tab":
      ui.alertTab = a.id as typeof ui.alertTab;
      render();
      break;
    case "run-script":
      void run(api.job(ui.device!, { kind: "script", script: ui.script }), `Queued ${ui.script}. It runs at the next check-in.`);
      break;
    case "install-now":
      void run(api.installNow(ui.device!), "Install queued for the next check-in.");
      break;
    case "reboot":
      void run(api.job(ui.device!, { kind: "reboot" }), "Reboot queued for the next check-in.");
      break;
  }
}

function onInput(e: Event): void {
  const el = e.target as HTMLInputElement;
  if (el.id === "f-client") ui.client = el.value;
  else if (el.id === "f-status") ui.status = el.value;
  else if (el.id === "f-search") ui.search = el.value;
  else if (el.id === "script") {
    ui.script = el.value;
    return;
  } else return;
  renderMain();
  const again = document.getElementById(el.id) as HTMLInputElement | null;
  if (again && el.id === "f-search") {
    again.focus();
    again.setSelectionRange(again.value.length, again.value.length);
  }
}

// Remember which job outputs are open across re-renders.
document.addEventListener(
  "toggle",
  (e) => {
    const d = e.target as HTMLDetailsElement;
    if (!d.dataset?.job) return;
    if (d.open) ui.openJobs.add(d.dataset.job);
    else ui.openJobs.delete(d.dataset.job);
  },
  true,
);

// ---------- render ----------

function render(): void {
  renderTop();
  renderMain();
  renderDrawer();
}

function renderTop(): void {
  $("#mode").textContent = snap.mode === "server" ? "Server · live agents" : "Browser simulation";
  $("#mode").className = `chip ${snap.mode}`;
  $("#now").textContent = `${fmtTime.format(snap.now)} Ottawa`;
  $("#speed").innerHTML = SPEEDS.map(([v, l]) => `<button data-speed="${v}" class="${snap.speed === v ? "on" : ""}" aria-pressed="${snap.speed === v}">${l}</button>`).join("");
  const rel = $<HTMLButtonElement>("#release");
  rel.disabled = snap.released;
  rel.textContent = snap.released ? "December patches released" : "Release December patches now";

  const openAlerts = snap.alerts.filter((a) => a.state === "open").length;
  const pending = snap.patches.filter((p) => !p.approval).length;
  const tabs: [View, string, string][] = [
    ["overview", "Overview", ""],
    ["devices", "Devices", String(snap.fleet.devices)],
    ["alerts", "Alerts", openAlerts ? String(openAlerts) : ""],
    ["patches", "Patches", pending ? `${pending} to approve` : ""],
    ["activity", "Activity", ""],
  ];
  $("#tabs").innerHTML = tabs
    .map(([v, l, b]) => `<button data-view="${v}" class="${ui.view === v ? "on" : ""}">${l}${b ? `<span class="badge ${v === "patches" || v === "alerts" ? "hot" : ""}">${esc(b)}</span>` : ""}</button>`)
    .join("");
}

function renderMain(): void {
  const m = $("#main");
  m.innerHTML =
    ui.view === "overview" ? overview()
    : ui.view === "devices" ? devices()
    : ui.view === "alerts" ? alerts()
    : ui.view === "patches" ? patches()
    : activity();
  if (ui.view === "overview") hookChart();
}

// ---------- overview ----------

function overview(): string {
  const f = snap.fleet;
  const pending = snap.patches.filter((p) => !p.approval).length;
  const kpi = (label: string, value: string, sub: string, cls = "", act = "") =>
    `<div class="kpi ${cls}" ${act}><span>${label}</span><b>${value}</b><small>${sub}</small></div>`;
  return `
  <section class="kpis">
    ${kpi("Devices online", `${f.online}<i>/${f.devices}</i>`, "laptops sleep at night; that is normal")}
    ${kpi("Fully patched", pct(f.compliance), "no approved critical or important patch missing")}
    ${kpi("Critical alerts", String(f.critical), f.critical ? "click to see devices" : "all clear", f.critical ? "crit click" : "", f.critical ? 'data-act="attention"' : "")}
    ${kpi("Warnings", String(f.warning), "open or acknowledged", f.warning ? "warn" : "")}
    ${kpi("Patches to approve", String(pending), pending ? "important and moderate need a person" : "critical ones are auto-approved", pending ? "warn click" : "", pending ? 'data-view-go="patches"' : "")}
  </section>
  <section class="grid2">
    <div class="card">
      <h2>Fully patched devices, whole fleet</h2>
      <div id="chart" class="chart">${chart()}</div>
    </div>
    <div class="card feed">
      <h2>Activity</h2>
      <ul>${snap.feed.slice(0, 12).map(feedItem).join("") || "<li class=muted>Nothing yet</li>"}</ul>
    </div>
  </section>
  <h2 class="section">Clients</h2>
  <section class="clients">
    ${snap.clients
      .filter((c) => c.devices > 0 || c.id === "lab")
      .map(
        (c) => `
      <button class="client" data-act="client" data-id="${c.id}">
        <div class="row"><b>${esc(c.name)}</b>${alertChips(c.critical, c.warning)}</div>
        <div class="meter" role="img" aria-label="${pct(c.compliance)} fully patched"><i style="width:${c.compliance * 100}%"></i></div>
        <div class="row muted"><span>${pct(c.compliance)} fully patched</span><span>${c.online}/${c.devices} online</span></div>
        ${c.id === "lab" ? labHint() : ""}
      </button>`,
      )
      .join("")}
  </section>`;
}

function labHint(): string {
  const site = snap.sites.find((s) => s.id === "lab");
  if (!site) return "";
  return `<code class="hint">patchwork-agent -server ${esc(location.origin)} -token ${esc(site.token)}</code>`;
}

function alertChips(crit: number, warn: number): string {
  return `<span class="chips">${crit ? `<span class="sev critical">▲ ${crit}</span>` : ""}${warn ? `<span class="sev warning">● ${warn}</span>` : ""}${!crit && !warn ? `<span class="sev ok">✓ OK</span>` : ""}</span>`;
}

function feedItem(e: Snapshot["feed"][number]): string {
  const icon = { enroll: "＋", release: "⬇", approval: "✓", ring: "➜", job: "⚙", alert: "▲" }[e.kind];
  return `<li class="ev ev-${e.kind}"><span class="ic" aria-hidden="true">${icon}</span><span>${esc(e.text)}</span><time>${fmtTime.format(e.at)}</time></li>`;
}

const CH = { w: 640, h: 220, l: 40, r: 12, t: 12, b: 26 };

function chart(): string {
  const pts = snap.history.slice(-24 * 14);
  if (pts.length < 2) return `<p class="muted">Collecting data…</p>`;
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const x = (t: number) => CH.l + ((t - t0) / Math.max(1, t1 - t0)) * (CH.w - CH.l - CH.r);
  const y = (v: number) => CH.t + (1 - v) * (CH.h - CH.t - CH.b);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.fleet).toFixed(1)}`).join("");
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((v) => `<line x1="${CH.l}" x2="${CH.w - CH.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${CH.l - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${v * 100}%</text>`)
    .join("");
  const days: string[] = [];
  const firstDay = Math.ceil((t0 + 5 * 3600e3) / DAY) * DAY - 5 * 3600e3;
  const step = t1 - t0 > 8 * DAY ? 2 * DAY : DAY;
  for (let t = firstDay; t <= t1; t += step) days.push(`<text x="${x(t)}" y="${CH.h - 8}" class="axis" text-anchor="middle">${fmtDay.format(t)}</text>`);
  const rel = snap.released ? pts.find((p, i) => i > 0 && p.fleet < pts[i - 1].fleet - 0.3) : undefined;
  const last = pts[pts.length - 1];
  return `<svg viewBox="0 0 ${CH.w} ${CH.h}" role="img" aria-label="Fully patched share over time, now ${pct(last.fleet)}">
    ${grid}${days.join("")}
    ${rel ? `<line x1="${x(rel.t)}" x2="${x(rel.t)}" y1="${CH.t}" y2="${CH.h - CH.b}" class="marker"/><text x="${x(rel.t) + 6}" y="${CH.t + 12}" class="axis">Patch Tuesday</text>` : ""}
    <path d="${line}" class="line"/>
    <circle cx="${x(last.t)}" cy="${y(last.fleet)}" r="4" class="dot"/>
    <text x="${x(last.t) - 8}" y="${y(last.fleet) < 40 ? y(last.fleet) + 20 : y(last.fleet) - 10}" class="val" text-anchor="end">${pct(last.fleet)}</text>
    <g id="hover" visibility="hidden"><line class="cross" y1="${CH.t}" y2="${CH.h - CH.b}"/><circle r="5" class="dot"/></g>
    <rect x="${CH.l}" y="${CH.t}" width="${CH.w - CH.l - CH.r}" height="${CH.h - CH.t - CH.b}" fill="transparent" id="hit"/>
  </svg><div id="tip" class="tip" hidden></div>
  <details class="table"><summary>Table view</summary><table><tr><th>Time</th><th>Fully patched</th><th>Open alerts</th></tr>${pts
    .filter((_, i) => i % 6 === 0)
    .map((p) => `<tr><td>${fmtTime.format(p.t)}</td><td>${pct(p.fleet)}</td><td>${p.openAlerts}</td></tr>`)
    .join("")}</table></details>`;
}

function hookChart(): void {
  const svg = document.querySelector<SVGSVGElement>("#chart svg");
  const hit = document.getElementById("hit");
  if (!svg || !hit) return;
  const pts = snap.history.slice(-24 * 14);
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const tip = $("#tip");
  const g = document.getElementById("hover")!;
  hit.addEventListener("mousemove", (e) => {
    const box = svg.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * CH.w;
    const t = t0 + ((sx - CH.l) / (CH.w - CH.l - CH.r)) * (t1 - t0);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    const px = CH.l + ((best.t - t0) / Math.max(1, t1 - t0)) * (CH.w - CH.l - CH.r);
    const py = CH.t + (1 - best.fleet) * (CH.h - CH.t - CH.b);
    g.setAttribute("visibility", "visible");
    g.querySelector("line")!.setAttribute("x1", String(px));
    g.querySelector("line")!.setAttribute("x2", String(px));
    g.querySelector("circle")!.setAttribute("cx", String(px));
    g.querySelector("circle")!.setAttribute("cy", String(py));
    tip.hidden = false;
    tip.innerHTML = `<b>${pct(best.fleet)}</b> fully patched<br>${best.openAlerts} open alerts<br><small>${fmtTime.format(best.t)}</small>`;
    tip.style.left = `${(px / CH.w) * box.width}px`;
    tip.style.top = `${(py / CH.h) * box.height}px`;
  });
  hit.addEventListener("mouseleave", () => {
    g.setAttribute("visibility", "hidden");
    tip.hidden = true;
  });
}

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-view-go]");
  if (el) go(el.dataset.viewGo as View);
});

// ---------- devices ----------

function filtered(): DeviceView[] {
  const q = ui.search.trim().toLowerCase();
  return snap.devices
    .filter((d) => ui.client === "all" || d.clientId === ui.client)
    .filter((d) =>
      ui.status === "all" ? true
      : ui.status === "attention" ? d.worst !== null
      : ui.status === "reboot" ? d.pendingReboot
      : ui.status === "missing" ? d.missing.some((p) => p.approval === "approved")
      : d.status === ui.status,
    )
    .filter((d) => !q || `${d.hostname} ${d.os} ${d.siteName} ${d.clientName}`.toLowerCase().includes(q))
    .sort((a, b) => rank(b) - rank(a) || a.hostname.localeCompare(b.hostname));
}

const rank = (d: DeviceView) => (d.worst === "critical" ? 3 : d.worst === "warning" ? 2 : 0) + (d.simulated ? 0 : 5);

function devices(): string {
  const list = filtered();
  const opt = (v: string, l: string, cur: string) => `<option value="${v}" ${v === cur ? "selected" : ""}>${esc(l)}</option>`;
  return `
  <div class="filters">
    <select id="f-client" aria-label="Client">${opt("all", "All clients", ui.client)}${snap.clients.map((c) => opt(c.id, c.name, ui.client)).join("")}</select>
    <select id="f-status" aria-label="Status">${[["all", "Any status"], ["attention", "Needs attention"], ["online", "Online"], ["offline", "Offline"], ["missing", "Missing approved patches"], ["reboot", "Reboot pending"]].map(([v, l]) => opt(v, l, ui.status)).join("")}</select>
    <input id="f-search" type="search" placeholder="Search host, OS, site…" value="${esc(ui.search)}" aria-label="Search">
    <span class="muted">${list.length} devices</span>
  </div>
  <div class="card flush"><table class="devices">
    <thead><tr><th></th><th>Device</th><th>Client · site</th><th>OS</th><th>Ring</th><th class="num">CPU</th><th class="num">Disk free</th><th>Missing</th><th>Alerts</th><th class="num">Last seen</th></tr></thead>
    <tbody>${list.slice(0, 250).map(deviceRow).join("")}</tbody>
  </table></div>`;
}

function deviceRow(d: DeviceView): string {
  const disk = worstDisk(d);
  const crit = d.missing.filter((p) => p.severity === "critical").length;
  const other = d.missing.length - crit;
  return `<tr data-act="device" data-id="${d.id}" class="${ui.device === d.id ? "sel" : ""}">
    <td><span class="dot ${d.status}" title="${d.status}"></span></td>
    <td><b>${esc(d.hostname)}</b>${d.simulated ? "" : ` <span class="tag live">live agent</span>`}${d.pendingReboot ? ` <span class="tag" title="Reboot pending">↻ reboot</span>` : ""}</td>
    <td class="muted">${esc(d.clientName)} · ${esc(d.siteName)}</td>
    <td>${esc(d.os)}</td>
    <td><span class="ring ${d.ring}">${d.ring}</span></td>
    <td class="num ${d.cpu >= 90 ? "bad" : ""}">${Math.round(d.cpu)}%</td>
    <td class="num ${disk && disk.pct < 10 ? "bad" : ""}">${disk ? `${disk.pct.toFixed(1)}%` : "–"}</td>
    <td>${crit ? `<span class="sev critical">${crit} critical</span> ` : ""}${other ? `<span class="muted">${other} other</span>` : ""}${!d.missing.length ? `<span class="muted">none</span>` : ""}</td>
    <td>${d.worst ? `<span class="sev ${d.worst}">${d.worst === "critical" ? "▲" : "●"} ${d.alerts}</span>` : ""}</td>
    <td class="num muted">${d.status === "online" ? "now" : ago(snap.now - d.lastSeen) + " ago"}</td>
  </tr>`;
}

function worstDisk(d: DeviceView): { mount: string; pct: number } | null {
  let w: { mount: string; pct: number } | null = null;
  for (const x of d.disks) {
    const p = x.sizeGb ? (x.freeGb / x.sizeGb) * 100 : 100;
    if (!w || p < w.pct) w = { mount: x.mount, pct: p };
  }
  return w;
}

// ---------- device drawer ----------

function renderDrawer(): void {
  const el = $("#drawer");
  const d = ui.device ? snap.devices.find((x) => x.id === ui.device) : null;
  if (!d) {
    el.hidden = true;
    document.body.classList.remove("drawer-open");
    return;
  }
  el.hidden = false;
  document.body.classList.add("drawer-open");
  const keepScroll = el.scrollTop;
  const alertsFor = snap.alerts.filter((a) => a.deviceId === d.id && a.state !== "resolved");
  const up = d.uptimeSec >= 86400 ? `${Math.floor(d.uptimeSec / 86400)} days` : d.uptimeSec >= 3600 ? `${Math.floor(d.uptimeSec / 3600)} h` : `${Math.floor(d.uptimeSec / 60)} min`;
  el.innerHTML = `
  <div class="dhead">
    <div><h2>${esc(d.hostname)} ${d.simulated ? "" : `<span class="tag live">live agent</span>`}</h2>
    <p class="muted">${esc(d.clientName)} · ${esc(d.siteName)} · <span class="dot ${d.status}"></span> ${d.status}${d.status === "offline" ? `, last seen ${ago(snap.now - d.lastSeen)} ago` : ""}</p></div>
    <button class="btn ghost" data-act="close" aria-label="Close">✕</button>
  </div>
  <div class="facts">
    <div><span>OS</span><b>${esc(d.os)}</b></div>
    <div><span>Role · ring</span><b>${d.role} · ${d.ring} ring</b></div>
    <div><span>Hardware</span><b>${d.cpuCores} cores · ${d.memGb} GB</b></div>
    <div><span>Uptime</span><b>${up}</b></div>
    <div><span>Agent</span><b>${esc(d.agentVersion)}</b></div>
    <div><span>Enrolled</span><b>${fmtDay.format(d.enrolledAt)}</b></div>
  </div>
  <div class="actions">
    <select id="script" aria-label="Script">${Object.entries(SCRIPTS).map(([k, v]) => `<option value="${k}" ${k === ui.script ? "selected" : ""}>${k} — ${esc(v)}</option>`).join("")}</select>
    <button class="btn" data-act="run-script">Run script</button>
    <button class="btn" data-act="install-now" ${d.missing.some((p) => p.approval === "approved") ? "" : "disabled"}>Install approved patches now</button>
    <button class="btn" data-act="reboot">Reboot</button>
  </div>
  ${alertsFor.length ? `<h3>Alerts</h3><ul class="alist">${alertsFor.map((a) => `<li><span class="sev ${a.severity}">${a.severity === "critical" ? "▲" : "●"} ${a.monitor}</span> ${esc(a.message)} ${a.state === "open" ? `<button class="btn small" data-act="ack" data-id="${a.id}">Ack</button>` : `<span class="muted">acked</span>`}</li>`).join("")}</ul>` : ""}
  <h3>Health</h3>
  <div class="health">
    <div><span>CPU</span><b class="${d.cpu >= 90 ? "bad" : ""}">${Math.round(d.cpu)}%</b>${spark(d.cpuHistory)}</div>
    <div><span>Memory</span><b>${Math.round(d.mem)}%</b></div>
  </div>
  ${d.disks
    .map((x) => {
      const p = x.sizeGb ? (x.freeGb / x.sizeGb) * 100 : 100;
      return `<div class="disk"><span>${esc(x.mount)}</span><div class="meter ${p < 5 ? "crit" : p < 10 ? "warn" : ""}"><i style="width:${100 - p}%"></i></div><small>${x.freeGb.toFixed(1)} GB free of ${x.sizeGb} GB (${p.toFixed(1)}%)</small></div>`;
    })
    .join("")}
  ${d.services.length ? `<h3>Services</h3><div class="svcs">${d.services.map((s) => `<span class="svc ${s.running ? "ok" : "down"}">${s.running ? "✓" : "✕"} ${esc(s.name)}${s.watched ? "" : " (not watched)"}</span>`).join("")}</div>` : ""}
  <h3>Missing patches (${d.missing.length})${d.pendingReboot ? ` <span class="tag">↻ reboot pending${d.pendingRebootSince ? ` ${ago(snap.now - d.pendingRebootSince)}` : ""}</span>` : ""}</h3>
  ${d.missing.length
    ? `<ul class="plist">${d.missing.map((p) => `<li><span class="sevtxt ${p.severity}">${SEV_LABEL[p.severity]}</span> ${esc(p.title)} <span class="muted">· ${p.approval}${p.late ? " · <b class=bad>past SLA</b>" : ""}${p.failures ? ` · failed ${p.failures}×: ${esc(p.error ?? "")}` : ""}</span></li>`).join("")}</ul>`
    : `<p class="muted">Up to date.</p>`}
  <h3>Recent jobs</h3>
  ${d.jobs.length ? d.jobs.map(jobItem).join("") : `<p class="muted">No jobs yet.</p>`}`;
  el.scrollTop = keepScroll;
}

function jobItem(j: JobView): string {
  const when = j.finishedAt ?? j.sentAt ?? j.createdAt;
  return `<details class="job ${j.status}" data-job="${j.id}" ${ui.openJobs.has(j.id) ? "open" : ""}>
    <summary><span class="jst ${j.status}">${j.status}</span> ${esc(j.label)} <span class="muted">by ${esc(j.by)} · ${fmtTime.format(when)}</span></summary>
    <pre>${esc(j.output ?? (j.status === "queued" ? "Waiting for the next check-in." : "Running on the device…"))}</pre>
  </details>`;
}

function spark(v: number[]): string {
  if (v.length < 2) return "";
  const w = 120, h = 28;
  const d = v.map((c, i) => `${i ? "L" : "M"}${((i / (v.length - 1)) * w).toFixed(1)},${(h - (c / 100) * h).toFixed(1)}`).join("");
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${d}"/></svg>`;
}

// ---------- alerts ----------

function alerts(): string {
  const tabs: ("open" | "acked" | "resolved")[] = ["open", "acked", "resolved"];
  const list = snap.alerts
    .filter((a) => a.state === ui.alertTab)
    .sort((a, b) => (a.severity === b.severity ? b.openedAt - a.openedAt : a.severity === "critical" ? -1 : 1));
  if (ui.alertTab === "resolved") list.sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
  return `
  <div class="filters">${tabs.map((t) => `<button class="btn ${ui.alertTab === t ? "on" : "ghost"}" data-act="alert-tab" data-id="${t}">${t[0].toUpperCase() + t.slice(1)} (${snap.alerts.filter((a) => a.state === t).length})</button>`).join("")}
  <span class="muted">Alerts resolve by themselves when the condition clears.</span></div>
  <div class="card flush"><table>
    <thead><tr><th>Severity</th><th>Device</th><th>Client</th><th>Monitor</th><th>Details</th><th class="num">${ui.alertTab === "resolved" ? "Resolved" : "Open for"}</th><th></th></tr></thead>
    <tbody>${list.map(alertRow).join("") || `<tr><td colspan="7" class="muted">Nothing here.</td></tr>`}</tbody>
  </table></div>`;
}

function alertRow(a: AlertView): string {
  return `<tr>
    <td><span class="sev ${a.severity}">${a.severity === "critical" ? "▲ Critical" : "● Warning"}</span></td>
    <td><a href="#" data-act="device" data-id="${a.deviceId}"><b>${esc(a.hostname)}</b></a></td>
    <td class="muted">${esc(a.clientName)}</td>
    <td>${a.monitor}</td>
    <td>${esc(a.message)}</td>
    <td class="num muted">${a.state === "resolved" ? `${ago(snap.now - (a.resolvedAt ?? snap.now))} ago` : ago(snap.now - a.openedAt)}</td>
    <td>${a.state === "open" ? `<button class="btn small" data-act="ack" data-id="${a.id}">Ack</button>` : a.ackedBy ? `<span class="muted">by ${esc(a.ackedBy)}</span>` : ""}</td>
  </tr>`;
}

// ---------- patches ----------

function patches(): string {
  const pending = snap.patches.filter((p) => !p.approval && (p.severity === "important" || p.severity === "moderate")).length;
  return `
  <section class="rules">
    ${snap.rules.map((r) => `<div class="card rule"><span class="ring ${r.ring}">${r.ring}</span><p><b>Window:</b> ${esc(r.windows)}</p><p><b>Starts:</b> ${r.deferDays ? `${r.deferDays} days after approval` : "at approval"}</p><p><b>Gate:</b> ${esc(r.gate)}</p></div>`).join("")}
  </section>
  <div class="filters"><span class="muted">Critical patches are auto-approved. Each ring installs only in its local maintenance window. A ring waits until earlier rings look healthy.</span>
  ${pending ? `<button class="btn primary" data-act="approve-all">Approve all ${pending} important + moderate</button>` : ""}</div>
  <div class="patches">${snap.patches.filter((p) => p.missing > 0 || p.releasedAt > snap.now - 30 * DAY).map(patchCard).join("") || `<p class="muted">No patches reported yet.</p>`}</div>`;
}

function patchCard(p: PatchView): string {
  const ap = p.approval;
  return `<div class="card patch">
    <div class="phead">
      <div><span class="sevtxt ${p.severity}">${SEV_LABEL[p.severity]}</span> <b>${esc(p.title)}</b>
      <p class="muted">${esc(p.id)} · released ${fmtDay.format(p.releasedAt)} · missing on ${p.missing} device${p.missing === 1 ? "" : "s"}${p.requiresReboot ? " · needs reboot" : ""}</p></div>
      <div class="pact">${
        ap
          ? `<span class="appr ${ap.state}">${ap.state === "approved" ? "✓ Approved" : "✕ Declined"}</span><small class="muted">by ${esc(ap.by)}</small>${ap.state === "approved" ? `<button class="btn small ghost" data-act="decline" data-id="${esc(p.id)}">Decline</button>` : `<button class="btn small ghost" data-act="approve" data-id="${esc(p.id)}">Approve</button>`}`
          : `<button class="btn small primary" data-act="approve" data-id="${esc(p.id)}">Approve</button><button class="btn small ghost" data-act="decline" data-id="${esc(p.id)}">Decline</button>`
      }</div>
    </div>
    <div class="rollout">${(["pilot", "broad", "servers"] as Ring[]).map((r) => ringBar(p, r)).join("")}</div>
  </div>`;
}

function ringBar(p: PatchView, r: Ring): string {
  const s = p.rings[r];
  if (s.affected === 0) return `<div class="rb empty"><span class="ring ${r}">${r}</span><small class="muted">no devices</small></div>`;
  const w = (n: number) => `${(n / s.affected) * 100}%`;
  const state = s.reason.startsWith("Blocked") ? "blocked" : s.open ? "open" : "closed";
  return `<div class="rb ${state}">
    <span class="ring ${r}">${r}</span>
    <div class="stack" role="img" aria-label="${s.installed} installed, ${s.failed} failed, ${s.pending} pending of ${s.affected}"><i class="ok" style="width:${w(s.installed)}"></i><i class="fail" style="width:${w(s.failed)}"></i></div>
    <small><b>${s.installed}/${s.affected}</b> installed${s.failed ? `, <b class="bad">${s.failed} failed</b>` : ""} · <span class="${state === "blocked" ? "bad" : "muted"}">${state === "blocked" ? "⛔ " : ""}${esc(s.reason)}</span></small>
  </div>`;
}

// ---------- activity ----------

function activity(): string {
  return `<section class="grid2">
    <div class="card feed"><h2>Events</h2><ul>${snap.feed.map(feedItem).join("")}</ul></div>
    <div class="card"><h2>Recent jobs</h2>${snap.jobs.slice(0, 40).map((j) => `<div class="jrow"><span class="jst ${j.status}">${j.status}</span> <a href="#" data-act="device" data-id="${j.deviceId}">${esc(j.hostname)}</a> ${esc(j.label)} <span class="muted">by ${esc(j.by)} · ${fmtTime.format(j.finishedAt ?? j.createdAt)}</span></div>`).join("")}</div>
  </section>`;
}

// ---------- start ----------

document.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest('a[href="#"]')) e.preventDefault();
});

(async () => {
  document.body.innerHTML = `<p class="loading">Starting the fleet…</p>`;
  await new Promise((r) => setTimeout(r, 30));
  api = await connect();
  shell();
  let pending = false;
  api.subscribe((s) => {
    snap = s;
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      // Do not redraw a field the user is typing in or a list they have open.
      const active = document.activeElement;
      if (active instanceof HTMLSelectElement || active instanceof HTMLInputElement) {
        renderTop();
        return;
      }
      render();
    });
  });
})();
