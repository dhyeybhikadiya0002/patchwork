// The MSP's policy: check-in rate, monitor thresholds, patch rings and maintenance windows.

import type { OsFamily, Ring, Role, Severity } from "./model.ts";
import type { Window } from "./time.ts";

export interface RingRule {
  /** Days after approval before this ring may start. */
  deferDays: number;
  /** Earlier rings that must look healthy first. */
  after: Ring[];
  /** Share of affected devices in earlier rings that finished (installed or failed). */
  minDone: number;
  /** Share of finished installs in earlier rings that succeeded. */
  minSuccess: number;
  windows: Window[];
}

export interface Policy {
  checkInSec: number;
  offlineAfterMissed: number;
  /** Offline alerts only for these roles. Laptops are off at night; that is normal. */
  offlineAlertRoles: Role[];
  disk: { warnFreePct: number; critFreePct: number };
  cpu: { pct: number; samples: number };
  services: Record<OsFamily, Record<Role, string[]>>;
  autoApprove: Severity[];
  slaDays: Record<Severity, number>;
  rebootGraceDays: number;
  maxInstallAttempts: number;
  retryAfterHours: number;
  rings: Record<Ring, RingRule>;
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
// Evenings, plus a lunch hour on weekdays for laptops that are off at night.
const WORKSTATION_WINDOWS: Window[] = [
  { days: EVERY_DAY, start: 20, hours: 4 },
  { days: [1, 2, 3, 4, 5], start: 12, hours: 1 },
];

export const defaultPolicy = (): Policy => ({
  checkInSec: 300,
  offlineAfterMissed: 3,
  offlineAlertRoles: ["server"],
  disk: { warnFreePct: 10, critFreePct: 5 },
  cpu: { pct: 90, samples: 3 },
  services: {
    windows: { workstation: ["wuauserv", "Spooler"], server: ["LanmanServer", "W32Time", "wuauserv"] },
    linux: { workstation: ["cron"], server: ["ssh", "cron"] },
    macos: { workstation: [], server: [] },
  },
  autoApprove: ["critical"],
  slaDays: { critical: 7, important: 14, moderate: 30, low: 60 },
  rebootGraceDays: 3,
  maxInstallAttempts: 2,
  retryAfterHours: 12,
  rings: {
    pilot: { deferDays: 0, after: [], minDone: 0, minSuccess: 0, windows: WORKSTATION_WINDOWS },
    broad: { deferDays: 2, after: ["pilot"], minDone: 0.8, minSuccess: 0.95, windows: WORKSTATION_WINDOWS },
    servers: { deferDays: 4, after: ["pilot", "broad"], minDone: 0.8, minSuccess: 0.95, windows: [{ days: [0], start: 2, hours: 3 }] },
  },
});

/**
 * Scripts a technician may run. The agent has its own copy of this list and refuses anything else.
 * So even a stolen admin session cannot run arbitrary code on client machines.
 */
export const SCRIPTS: Record<string, string> = {
  "system-info": "OS, CPU, memory and uptime",
  "disk-usage": "Free space on every disk",
  "top-processes": "Top 10 processes by CPU",
  "network-info": "Interfaces and addresses",
  "clear-temp": "Delete temp files older than 7 days",
};
