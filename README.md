# Patchwork

A small RMM (remote monitoring and management) tool, built the way a managed service provider uses one.

- **Agent in Go:** one binary with no dependencies. It enrolls with a site token and reports inventory, metrics, services and missing patches. It runs only the jobs it knows.
- **Server in Node + TypeScript:** clients → sites → devices, monitors and alerts, and patch rings with approval, deferral, health gates and local maintenance windows.
- **Dashboard:** what a technician looks at every morning.

> Unofficial portfolio project by Dhyey Bhikadiya. Not affiliated with any RMM vendor.
> All client companies, devices and patches are fictional.

**Live demo (runs in your browser, no server):** https://dhyeybhikadiya0002.github.io/patchwork/

![Patchwork alerts view](docs/screenshot.png)

An 87-second demo video is in [docs/demo.mp4](docs/demo.mp4). It shows a full Patch Tuesday cycle, an alert fixed with a script, and the real Go agent.

## The demo story

The demo opens on Patch Tuesday morning (Dec 8, 2026). There are 5 fictional client companies with 168 simulated devices, from a dental group to a chain of cafés.

1. **Release the December patches.**
   - Critical patches are auto-approved.
   - Important and moderate ones wait for a technician.
2. **Speed up time** to 6 hours per second and watch the rings:
   - **Pilot** (about 1 in 10 workstations) installs on the first evening.
   - **Broad** waits 2 days. It also waits until pilot is at least 80% done with at least 95% success.
   - **Servers** wait 4 days, and then install only on Sunday 02:00–05:00.
3. **A bad patch gets stopped.** A vendor printer driver fails on about a third of the pilot machines. Broad stays blocked, so the other 128 workstations never get it.
4. **Alerts.**
   - A file server's D: drive fills up a little every day: a warning, then a critical alert.
   - The technician runs the allow-listed `clear-temp` script. The alert resolves by itself.
   - Other stories: a NAS that went offline, a CAD machine pegged at 97% CPU, a stopped print spooler, and a café till that cannot reach the update source.

## How it works

```
 patchwork-agent ──HTTPS: enroll(token) ─────────────► server
                 ──check-in(report + job results) ───►  ├─ Rmm core (src/engine/rmm.ts)
                 ◄── jobs + services to watch ────────  │    monitors · alerts · rings · jobs
                                                        └─ dashboard API ◄── browser
```

**Agents pull. The server never connects to them.**
- Each check-in carries metrics, services, missing patches and the results of the last jobs.
- The reply carries new jobs.
- So agents work behind NAT and firewalls. A job queued now runs at the device's next check-in.

**Credentials.**
- The site token is used once, to enroll. The server then returns a device id and a random secret.
- The server stores only a SHA-256 hash of the secret and compares in constant time.
- If the server forgets a device (for example after a restart), the agent enrolls again with its token.

**Patch rings.** For each patch and each ring, `rollout()` returns whether the ring may install it, and why not. A ring opens only when all four are true:
1. the patch is approved;
2. the ring's deferral has passed;
3. earlier rings are done enough (`minDone`);
4. earlier rings succeeded often enough (`minSuccess`).

The dashboard shows that reason, for example: "Blocked: earlier rings 70% success (needs 95%)".

**Maintenance windows use the site's time zone.** The Halifax office patches an hour before the Ottawa ones.

**Retries.**
- A failed install is retried after 12 hours.
- After 2 failures the device stops trying and raises an alert with the error.

**Monitors:**

| Monitor | Fires when |
| --- | --- |
| Disk | free space under 10% (warning) or 5% (critical) |
| CPU | 90% or more for 3 check-ins in a row |
| Service | a watched service stops |
| Offline | a server misses 3 check-ins. Laptops sleeping at night are normal, so workstations do not alert. |
| Patch SLA | a missing patch is older than its SLA (critical: 7 days, important: 14 days) |
| Reboot | a reboot has been pending for more than 3 days |
| Patch failed | an install failed twice |

Alerts are deduplicated by device and condition, and they resolve by themselves when the condition clears. If a condition gets worse, an acknowledged alert opens again.

**Scripts are allow-listed twice.**
- The server refuses names that are not on its list.
- The agent has its own list and refuses anything else.
- So a stolen dashboard session still cannot run arbitrary commands on client machines.

**The agent changes nothing by default.** Installs, reboots and `clear-temp` are dry runs unless the agent starts with `-allow-changes`.

**One engine, two hosts.**
- The same `Rmm` class runs in the Node server and in the browser.
- The simulated fleet (`src/engine/fleet.ts`) calls the same `enroll` and `checkIn` methods as real agents.
- On GitHub Pages there is no server, so the dashboard runs the whole thing in the tab.

## Run it

You need Node.js 22.6 or newer, and Go 1.22 or newer for the agent.

```bash
npm install
npm run serve            # build the dashboard, start the server on http://localhost:8080
npm run agent            # build the agent into dist-agent/
```

The server prints an enrollment command. Run the agent on any Linux, Windows or macOS machine that can reach the server:

```bash
./dist-agent/patchwork-agent -server http://<server-ip>:8080 -token <token from the server log> -role server
```

It appears under **Lab (real agents)** next to the simulated fleet.

**Server settings** (environment variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | 8080 | Port |
| `SIM` | 1 | `0` = no simulated fleet, real agents only, real time |
| `SPEED` | 60 | Virtual seconds per real second. The dashboard can change it. |
| `AGENT_TOKEN` | random | Enrollment token for the Lab site |
| `ADMIN_TOKEN` | none | If set, dashboard API calls need the header `x-admin-token`. If not set, the dashboard API only answers this machine. |

**Agent flags:** `-server`, `-token`, `-role workstation|server`, `-state <file>`, `-once`, `-allow-changes`.

**Cross-compile:**

```bash
cd agent
GOOS=windows GOARCH=amd64 go build -o patchwork-agent.exe .
```

## What the real agent collects

| | Linux | Windows | macOS |
| --- | --- | --- | --- |
| Hostname, OS, CPU cores | ✓ | ✓ | ✓ |
| CPU %, memory, uptime | ✓ (`/proc`) | – | – |
| Disk | ✓ | ✓ (C:) | ✓ |
| Services | ✓ (systemd) | ✓ (`sc query`) | – |
| Missing patches | ✓ (apt) | – | – |
| Install patches | ✓ (`apt-get`, with `-allow-changes`) | – | – |

The `–` cells are honest gaps. See "What I would do next".

## Tests

25 tests: 20 in TypeScript (`npm test`) and 5 in Go (`cd agent && go test ./...`).

- **Windows:** a window in local time, including a window that runs past midnight, and a site in another time zone.
- **Rings:** pilot opens at once, broad waits for its deferral, waits for pilot progress, and blocks on a bad success rate. A declined patch is never scheduled.
- **Jobs:**
  - installs only inside a window, delivered at check-in, result recorded
  - retry after 12 hours, give up after 2 failures with an alert
  - a lost job times out
- **Security:**
  - wrong token, wrong secret, malformed report
  - script allow-list on both sides
  - the secret is stored hashed
  - the admin API is closed when `ADMIN_TOKEN` is set
- **Monitors:**
  - disk warning, then critical (an acknowledged alert opens again), then resolved
  - services
  - offline only for servers
  - patch SLA
- **Whole fleet:** two simulated weeks. More than 90% fully patched, the printer driver blocked at pilot, and the expected alerts open.
- **End to end:** the test builds the real Go agent, enrolls it with the server, queues `disk-usage`, and reads the agent's output back.
- **Go:** apt output parsing, patch-id validation (no shell injection), `/etc/os-release` and `/proc/meminfo` parsing, the allow-list, and dry run never installing.

## Project layout

```
agent/                  Go agent (main.go, collect.go, patches.go, jobs.go, scripts.go)
server/server.ts        HTTP server: agent API, dashboard API, static files
src/engine/rmm.ts       the core: enrollment, check-in, monitors, rings, jobs
src/engine/policy.ts    thresholds, rings, windows, script allow-list
src/engine/fleet.ts     the simulated MSP fleet and its stories
src/engine/snapshot.ts  the dashboard's view of the state
src/ui/                 dashboard (TypeScript, no framework)
```

## Limits

- **State is in memory.** A server restart forgets devices. Agents enroll again by themselves, but job history is lost.
- **Plain HTTP.** Put it behind a TLS proxy for anything real.
- **The dashboard has no user accounts.** Access is either local-only or one shared admin token.
- **One policy for all clients.** Real MSPs set rings and windows per client.
- **Patches come only from apt.** Windows Update and macOS updates are simulated.

## What I would do next

1. SQLite storage, and per-client policies.
2. Windows Update scanning in the agent (Windows Update Agent API), and CPU and memory on Windows and macOS.
3. Signed jobs: the agent checks a server signature before it runs anything.
4. Agent self-update in rings, like patches.
5. A per-client monthly patch report as PDF.

## License

MIT
