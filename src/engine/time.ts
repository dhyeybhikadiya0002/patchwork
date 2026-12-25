// Time helpers. Maintenance windows are in each site's local time.

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
const WEEK_MIN = 7 * 24 * 60;

/** A weekly window. days: 0 = Sunday. start: local hour. A window may run past midnight. */
export interface Window {
  days: number[];
  start: number;
  hours: number;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Local weekday (0 = Sunday), hour and minute at time t in a time zone. */
export function localTime(t: number, timeZone: string): { day: number; hour: number; minute: number } {
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const p of formatter(timeZone).formatToParts(t)) {
    if (p.type === "weekday") day = DAYS.indexOf(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { day, hour, minute };
}

export function inWindow(t: number, timeZone: string, windows: Window[]): boolean {
  const l = localTime(t, timeZone);
  const m = l.day * 1440 + l.hour * 60 + l.minute;
  return windows.some((w) =>
    w.days.some((d) => {
      const since = (((m - (d * 1440 + w.start * 60)) % WEEK_MIN) + WEEK_MIN) % WEEK_MIN;
      return since < w.hours * 60;
    }),
  );
}

export function describeWindows(windows: Window[]): string {
  return windows
    .map((w) => {
      const days = w.days.length === 7 ? "Every day" : w.days.map((d) => DAYS[d]).join(", ");
      const end = (w.start + w.hours) % 24;
      return `${days} ${pad(w.start)}:00–${pad(end)}:00`;
    })
    .join("; ");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "3m", "5h", "2d" */
export function ago(ms: number): string {
  if (ms < MIN) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MIN)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}
