import { DAY, floorMinute, MINUTE } from "./time";

/*
 * Five-field cron expressions, always in UTC: minute, hour, day of month, month, weekday. Each field
 * takes `*`, numbers, ranges (`1-5`), steps over either (`*` + `/15`, `8-18/2`) and comma lists.
 * Weekdays follow standard cron, 0 to 7 with 0 and 7 both Sunday. Cloudflare's own Cron Triggers
 * number them from 1 = Sunday; these expressions describe somebody's crontab, not a trigger.
 */
export interface Cron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  /** 0 = Sunday to 6 = Saturday. */
  weekdays: Set<number>;
  /**
   * How the two day fields combine. As in standard (Vixie) cron: when both are restricted, a day
   * matching either one counts; when either starts with `*`, both must match.
   */
  eitherDay: boolean;
}

export class CronError extends Error {}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 7 },
] as const;

const PART = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/;

function parseField(text: string, { name, min, max }: (typeof FIELDS)[number]): Set<number> {
  const hint = name === "weekday" ? " (0 to 7, where 0 and 7 are both Sunday)" : ` (${min} to ${max})`;
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = PART.exec(part);
    if (!match) throw new CronError(`"${part}" is not a valid ${name}${hint}`);
    const [, from, to, by] = match;
    if (by !== undefined && from !== undefined && to === undefined) {
      throw new CronError(`"${part}" is not a valid ${name}: a step needs * or a range before it`);
    }
    const low = from === undefined ? min : Number(from);
    const high = from === undefined ? max : Number(to ?? from);
    const step = by === undefined ? 1 : Number(by);
    if (low < min || high > max || low > high) throw new CronError(`"${part}" is not a valid ${name}${hint}`);
    if (step < 1) throw new CronError(`"${part}" is not a valid ${name}: a step is at least 1`);
    // `*` for weekdays stops at 6: day 7 is Sunday again, and `*` with a step must not add it.
    const last = from === undefined && name === "weekday" ? 6 : high;
    for (let value = low; value <= last; value += step) values.add(name === "weekday" ? value % 7 : value);
  }
  return values;
}

export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronError("A cron expression has 5 fields: minute, hour, day of month, month, weekday (0 and 7 are both Sunday), in UTC");
  }
  const [minutes, hours, days, months, weekdays] = FIELDS.map((field, index) => parseField(fields[index]!, field)) as [
    Set<number>, Set<number>, Set<number>, Set<number>, Set<number>,
  ];
  return { minutes, hours, days, months, weekdays, eitherDay: !fields[2]!.startsWith("*") && !fields[4]!.startsWith("*") };
}

/** Longer than the rarest date that exists: 29 February on one given weekday can be 40 years away. */
const HORIZON = 41 * 366 * DAY;

function matchesDay(cron: Cron, day: number): boolean {
  const date = new Date(day);
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const inDays = cron.days.has(date.getUTCDate());
  const inWeekdays = cron.weekdays.has(date.getUTCDay());
  return cron.eitherDay ? inDays || inWeekdays : inDays && inWeekdays;
}

const matchesTime = (cron: Cron, minuteOfDay: number): boolean =>
  cron.hours.has(Math.floor(minuteOfDay / 60)) && cron.minutes.has(minuteOfDay % 60);

/** The first matching minute strictly after `after`, or null for a date that never comes (30 February). */
export function nextOccurrence(cron: Cron, after: number): number | null {
  const start = floorMinute(after) + MINUTE;
  for (let day = Math.floor(start / DAY) * DAY; day < start + HORIZON; day += DAY) {
    if (!matchesDay(cron, day)) continue;
    for (let time = Math.max(day, start); time < day + DAY; time += MINUTE) {
      if (matchesTime(cron, (time - day) / MINUTE)) return time;
    }
  }
  return null;
}

/** The last matching minute at or before `before`, or null for a date that never comes. */
export function previousOccurrence(cron: Cron, before: number): number | null {
  const start = floorMinute(before);
  for (let day = Math.floor(start / DAY) * DAY; day > start - HORIZON; day -= DAY) {
    if (!matchesDay(cron, day)) continue;
    for (let time = Math.min(day + DAY - MINUTE, start); time >= day; time -= MINUTE) {
      if (matchesTime(cron, (time - day) / MINUTE)) return time;
    }
  }
  return null;
}
