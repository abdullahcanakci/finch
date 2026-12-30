import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { dayList, type Input, integer, onlyFields } from "../lib/input";
import { iso } from "../lib/time";
import { first, run } from "./db";
import { clock, type Deps } from "./deps";

/**
 * The timings of the alert rules. The events are fixed: a monitor goes down (after its own number of
 * failures), a callback is late, either recovers, a certificate nears its end. Which channels tell of
 * them is the project's choice, never a rule's.
 */
export interface AlertRules {
  /** Between alerts for a monitor that stays down, until it is acknowledged or recovers; null: only the first. */
  down_repeat_minutes: number | null;
  /** The same for a callback that stays late. */
  late_repeat_minutes: number | null;
  /**
   * Days before a certificate expires, most first: one alert at each, and one when it has expired. A
   * certificate monitor can have its own. Those longer than half a certificate's lifetime do not apply to it.
   */
  certificate_days: number[];
  /** A monitor is flapping from its this many-th incident... */
  flap_incidents: number;
  /** ...within this long, */
  flap_window_minutes: number;
  /** until this long has passed without a new one. Meanwhile it has one alert, and one when it settles. */
  flap_quiet_minutes: number;
}

export const DEFAULT_RULES: AlertRules = { down_repeat_minutes: 30, late_repeat_minutes: 60, certificate_days: [14, 7, 1], flap_incidents: 3, flap_window_minutes: 60, flap_quiet_minutes: 30 };

const KEY = "alert_rules";
const DAY_MINUTES = 24 * 60;
const WEEK_MINUTES = 7 * DAY_MINUTES;

/** SQL: the certificate days that are set, as JSON; NULL while they are the default. */
export const CERTIFICATE_DAYS = `(SELECT json_extract(value, '$.certificate_days') FROM settings WHERE key = '${KEY}')`;

/** SQL: a timing that is a number and never null, as set or the default. */
export const ruleSql = (rule: "flap_incidents" | "flap_window_minutes" | "flap_quiet_minutes") =>
  `COALESCE((SELECT json_extract(value, '$.${rule}') FROM settings WHERE key = '${KEY}'), ${DEFAULT_RULES[rule]})`;

/** For the Worker's own use. */
export async function currentRules(env: Env): Promise<AlertRules> {
  const row = await first<{ value: string }>(env.DB, "SELECT value FROM settings WHERE key = ?", KEY);
  return row ? { ...DEFAULT_RULES, ...(JSON.parse(row.value) as Partial<AlertRules>) } : DEFAULT_RULES;
}

export async function getAlertRules(env: Env, actor: Actor): Promise<AlertRules> {
  requireOwner(actor);
  return currentRules(env);
}

const repeat = (value: unknown, what: string) => (value === null ? null : integer(value, what, 5, WEEK_MINUTES));

/** Changes only the timings given. An open incident follows the new ones from its last alert on. */
export async function updateAlertRules(env: Env, actor: Actor, input: Input, deps: Deps = {}): Promise<AlertRules> {
  requireOwner(actor);
  onlyFields(input, Object.keys(DEFAULT_RULES), "The alert rules");
  const changes: Partial<AlertRules> = {};
  if (input.down_repeat_minutes !== undefined) changes.down_repeat_minutes = repeat(input.down_repeat_minutes, "down_repeat_minutes");
  if (input.late_repeat_minutes !== undefined) changes.late_repeat_minutes = repeat(input.late_repeat_minutes, "late_repeat_minutes");
  if (input.certificate_days !== undefined) changes.certificate_days = dayList(input.certificate_days, "certificate_days");
  if (input.flap_incidents !== undefined) changes.flap_incidents = integer(input.flap_incidents, "flap_incidents", 2, 50);
  if (input.flap_window_minutes !== undefined) changes.flap_window_minutes = integer(input.flap_window_minutes, "flap_window_minutes", 5, DAY_MINUTES);
  if (input.flap_quiet_minutes !== undefined) changes.flap_quiet_minutes = integer(input.flap_quiet_minutes, "flap_quiet_minutes", 5, DAY_MINUTES);
  const rules = { ...(await currentRules(env)), ...changes };
  await run(
    env.DB,
    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    KEY, JSON.stringify(rules), iso(clock(deps)),
  );
  return rules;
}
