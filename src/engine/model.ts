// Data types shared by the server, the browser simulation and the dashboard.

export type Severity = "critical" | "important" | "moderate" | "low";
export const SEVERITIES: Severity[] = ["critical", "important", "moderate", "low"];
export type OsFamily = "windows" | "linux" | "macos";
export type Role = "workstation" | "server";
export type Ring = "pilot" | "broad" | "servers";
export const RINGS: Ring[] = ["pilot", "broad", "servers"];

export interface Client {
  id: string;
  name: string;
}

export interface Site {
  id: string;
  clientId: string;
  name: string;
  /** IANA time zone. Maintenance windows use the site's local time. */
  timeZone: string;
  /** Enrollment token. An agent needs it once, to join this site. */
  token: string;
}

/** A patch the agent found missing on its device. */
export interface PatchRef {
  id: string;
  title: string;
  severity: Severity;
  requiresReboot: boolean;
  /** Release time in ms. 0 = unknown: the server uses the first time it saw the patch. */
  releasedAt: number;
}

export interface Disk {
  mount: string;
  sizeGb: number;
  freeGb: number;
}

export interface Inventory {
  hostname: string;
  os: { family: OsFamily; name: string; version: string };
  role: Role;
  cpuCores: number;
  memGb: number;
  agentVersion: string;
  /** True for devices from the built-in fleet simulator. */
  simulated?: boolean;
}

export interface Report {
  metrics: { cpuPct: number; memPct: number; uptimeSec: number; disks: Disk[] };
  services: { name: string; running: boolean }[];
  missing: PatchRef[];
  pendingReboot: boolean;
  results: JobResult[];
}

export type JobSpec =
  | { kind: "install"; patchIds: string[]; reboot: "auto" | "prompt" }
  | { kind: "script"; script: string }
  | { kind: "reboot" };

export interface Job {
  id: string;
  deviceId: string;
  spec: JobSpec;
  status: "queued" | "sent" | "done" | "failed";
  by: string;
  createdAt: number;
  sentAt?: number;
  finishedAt?: number;
  output?: string;
}

/** What an agent receives at check-in. */
export interface AgentJob {
  id: string;
  spec: JobSpec;
}

export interface JobResult {
  jobId: string;
  ok: boolean;
  output: string;
  installed?: string[];
  failed?: { id: string; error: string }[];
}

export interface Device {
  id: string;
  siteId: string;
  secretHash: string;
  inventory: Inventory;
  ring: Ring;
  enrolledAt: number;
  lastSeen: number;
  /** Expected time between check-ins, in ms. */
  intervalMs: number;
  report?: Report;
  cpuHistory: number[];
  installed: Record<string, number>;
  failures: Record<string, { count: number; error: string; at: number }>;
  pendingRebootSince?: number;
}

export type MonitorKind = "offline" | "disk" | "cpu" | "service" | "patch-sla" | "reboot" | "patch-failed";

export interface Alert {
  id: string;
  /** deviceId + monitor + detail. One open alert per key. */
  key: string;
  deviceId: string;
  monitor: MonitorKind;
  severity: "critical" | "warning";
  message: string;
  openedAt: number;
  lastSeenAt: number;
  state: "open" | "acked" | "resolved";
  resolvedAt?: number;
  ackedBy?: string;
}

export interface Approval {
  state: "approved" | "declined";
  at: number;
  by: string;
}

export interface PatchInfo extends PatchRef {
  firstSeen: number;
}

export interface FeedEvent {
  at: number;
  kind: "enroll" | "release" | "approval" | "ring" | "job" | "alert";
  text: string;
}
