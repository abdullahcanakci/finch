/** Display helpers. Times are shown in the browser's time zone and locale; `utc` is what goes with them (components/Time.tsx). */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export const time = (iso: string): string => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** "10 Jan 2027". */
export const fullDate = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** "27 Dec", with the year when it is another one. */
export function shortDate(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  if (date.getFullYear() !== new Date(now).getFullYear()) return fullDate(iso);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** The shortest that is clear: "10:41" today, else "27 Dec". */
export const when = (iso: string, now = Date.now()): string => (sameDay(new Date(iso), new Date(now)) ? time(iso) : shortDate(iso, now));

/** "10:41" today, else "27 Dec, 10:41". */
export const dateTime = (iso: string, now = Date.now()): string => (sameDay(new Date(iso), new Date(now)) ? time(iso) : `${shortDate(iso, now)}, ${time(iso)}`);

/** "2026-12-29 10:41:07 UTC". */
export const utc = (iso: string): string => `${new Date(iso).toISOString().slice(0, 19).replace("T", " ")} UTC`;

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** The largest unit that says enough: minutes up to 2 hours, hours up to 2 days. */
function parts(ms: number): [number, "minute" | "hour" | "day"] {
  const abs = Math.abs(ms);
  if (abs >= 2 * DAY) return [Math.floor(abs / DAY), "day"];
  if (abs >= 2 * HOUR) return [Math.floor(abs / HOUR), "hour"];
  return [Math.floor(abs / MINUTE), "minute"];
}

/** For the right-hand side of a row: "14 min", "15 h", "12 days". */
export function span(ms: number): string {
  const [count, unit] = parts(ms);
  if (unit === "day") return plural(count, "day");
  if (unit === "hour") return `${count} h`;
  return count === 0 ? "< 1 min" : `${count} min`;
}

/** In a sentence: "14 minutes", "less than a minute". */
export function longSpan(ms: number): string {
  const [count, unit] = parts(ms);
  return count === 0 ? "less than a minute" : plural(count, unit);
}

/** For what happened, not a countdown: a job that runs daily pings some seconds more or less than 24 hours apart. */
export function roundedSpan(ms: number): string {
  const [minutes, hours] = [Math.round(ms / MINUTE), Math.round(ms / HOUR)];
  return longSpan(hours >= 48 ? Math.round(ms / DAY) * DAY : minutes >= 120 ? hours * HOUR : minutes * MINUTE);
}

/** "in 11 min", "3 h ago". */
export const relative = (iso: string, now: number): string => {
  const ms = Date.parse(iso) - now;
  return ms >= 0 ? `in ${span(ms)}` : `${span(ms)} ago`;
};

/** "20 seconds ago", for the line that says how fresh the page is. */
export function secondsAgo(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / SECOND));
  return seconds < 100 ? `${plural(seconds, "second")} ago` : `${longSpan(seconds * SECOND)} ago`;
}

const UNITS = [[86_400, "day", "d"], [3600, "hour", "h"], [60, "minute", "min"], [1, "second", "s"]] as const;

/** A setting, exactly: "15 minutes", "24 hours", "90 minutes". A single day reads as 24 hours, as people say it of jobs. */
export function duration(seconds: number): string {
  if (seconds === 86_400) return "24 hours";
  const [size, unit] = UNITS.find(([size]) => seconds % size === 0 && seconds >= size) ?? UNITS[3];
  return plural(seconds / size, unit);
}

/** The same for a fact strip: "24 h", "30 min", "7 days". */
export function shortDuration(seconds: number): string {
  const [, , short] = UNITS.find(([size]) => seconds % size === 0 && seconds >= size) ?? UNITS[3];
  if (seconds === 86_400) return "24 h";
  return short === "d" ? duration(seconds) : `${duration(seconds).split(" ")[0]} ${short}`;
}

/** "every minute", "every 15 minutes". */
export const every = (seconds: number): string => {
  const text = duration(seconds);
  return `every ${text.startsWith("1 ") ? text.slice(2) : text}`;
};

/** 0.99914 is "99.91%". Rounded down, so that only a perfect record says 100%. */
export const percent = (ratio: number): string => `${Number((Math.floor(ratio * 10_000 + 1e-6) / 100).toFixed(2))}%`;

/** "212 ms", "1.21 s", "10.0 s". */
export const millis = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`);

/** "14, 7 and 1". */
export const list = (items: (string | number)[]): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
