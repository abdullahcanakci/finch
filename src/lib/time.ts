export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * 60 * MINUTE;

/** The one shape times are stored in, so they compare as text. */
export const iso = (ms: number): string => new Date(ms).toISOString();

export const floorMinute = (ms: number): number => Math.floor(ms / MINUTE) * MINUTE;

/** The UTC day a moment falls in, YYYY-MM-DD. */
export const dayOf = (ms: number): string => iso(ms).slice(0, 10);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** For people: "1 Mar 2027, 12:05 UTC". */
export function utcText(at: string): string {
  const date = new Date(at);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${date.toISOString().slice(11, 16)} UTC`;
}

/** For people, in the largest unit that fits: "2 days", "3 hours", "1 minute". */
export function durationText(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "less than a minute";
  const [value, unit] = minutes >= 2 * 1440 ? [Math.floor(minutes / 1440), "day"] : minutes >= 120 ? [Math.floor(minutes / 60), "hour"] : [minutes, "minute"];
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}
