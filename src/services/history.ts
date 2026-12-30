import { type Actor } from "../auth/actor";
import type { Env } from "../env";
import { oneOf } from "../lib/input";
import { DAY, HOUR, iso, SECOND } from "../lib/time";
import { badRequest } from "../lib/util";
import { stmt } from "./db";
import { clock, type Deps } from "./deps";
import { findMonitor, type MonitorRow } from "./monitor-rows";
import { measure, percentile, type Span, spanOf, watchedFrom } from "./rollups";

/*
 * How a monitor has done lately, from the raw rows: how much of a stretch it was up, and its response
 * times over a chosen one. Raw rows are kept 30 days, which is as far back as either goes.
 */

export const UPTIME_DAYS = 30;

/** What `uptimeOf` needs besides the monitor's own row. JSON lists of [start, end]. */
export interface UptimeColumns {
  down_spans: string;
  deploying_spans: string;
  /** The end is null while it is paused. */
  paused_spans: string;
}

/**
 * SQL, over `monitors m`: the incidents, deployment windows and pauses that reach past the moment bound to
 * `since`. As columns, so a list of monitors stays one query.
 */
export const uptimeColumns = (since: string) =>
  `(SELECT json_group_array(json_array(u.opened_at, u.closed_at)) FROM incidents u
     WHERE u.monitor_id = m.id AND (u.closed_at IS NULL OR u.closed_at > ${since})) AS down_spans,
   (SELECT json_group_array(json_array(d.started_at, d.ends_at)) FROM deployments d
     WHERE (d.monitor_id = m.id OR d.project_id = m.project_id) AND d.ends_at > ${since}) AS deploying_spans,
   (SELECT json_group_array(json_array(z.started_at, z.ended_at)) FROM pauses z
     WHERE z.monitor_id = m.id AND (z.ended_at IS NULL OR z.ended_at > ${since})) AS paused_spans`;

const spans = (json: string): Span[] => (JSON.parse(json) as [string, string | null][]).map(([start, end]) => spanOf(start, end));

/** `measure` over those columns. */
export const measureColumns = (columns: UptimeColumns, from: number, to: number) =>
  measure(spans(columns.down_spans), [...spans(columns.deploying_spans), ...spans(columns.paused_spans)], from, to);

/**
 * The share of the time since `since`, or since the monitor was made or a callback first called, that no
 * incident was open: 0 to 1. Deployment mode and pauses count neither way, as in the roll-ups. null while
 * there is nothing to go by.
 */
export function uptimeOf(
  monitor: Pick<MonitorRow, "type" | "created_at" | "first_ping_at" | "last_checked_at">,
  columns: UptimeColumns,
  since: number,
  now: number,
): number | null {
  const first = watchedFrom(monitor);
  if (monitor.last_checked_at === null || first === null) return null;
  const { downtime, watched } = measureColumns(columns, Math.max(since, first), now);
  return watched <= 0 ? null : 1 - downtime / watched;
}

export const HISTORY_HOURS = [1, 6, 24, 168] as const;
/** The most points a chart gets. A longer window has wider ones. */
const MAX_POINTS = 120;
/** The most outages it gets. A flapping monitor can have thousands in a week. */
export const MAX_OUTAGES = 200;

export interface HistoryPoint {
  /** The start of the stretch this point stands for, `step_seconds` long. */
  at: string;
  /** The median time of its checks that passed; null when none did. */
  ms: number | null;
  checks: number;
  failures: number;
}

export interface MonitorHistory {
  from: string;
  to: string;
  step_seconds: number;
  /** Of every passed check in the window. */
  median_ms: number | null;
  /** Oldest first. A stretch without checks has no point. */
  points: HistoryPoint[];
  /** When it was down in the window, oldest first; `to` is null while it still is. The latest MAX_OUTAGES at most. */
  outages: { from: string; to: string | null }[];
  /** How many there were in all. */
  outages_total: number;
}

/** Response times of an HTTP monitor over the last hours. */
export async function getHistory(env: Env, actor: Actor, id: string, hours: unknown = 6, deps: Deps = {}): Promise<MonitorHistory> {
  const row = await findMonitor(env, actor, id, "read");
  const window = oneOf(hours as number, HISTORY_HOURS, "hours");
  if (row.type !== "http") throw badRequest("Only an HTTP monitor has response times");
  const now = clock(deps);
  const step = Math.max(row.interval_seconds!, (window * HOUR) / SECOND / MAX_POINTS) * SECOND;
  // On whole steps, so points do not shift between two looks.
  const from = Math.floor((now - window * HOUR) / step) * step;
  const [checks, incidents] = (await env.DB.batch([
    stmt(env.DB, "SELECT checked_at, ok, duration_ms FROM checks WHERE monitor_id = ? AND checked_at >= ? ORDER BY checked_at", id, iso(from)),
    stmt(env.DB, `SELECT opened_at, closed_at, COUNT(*) OVER () AS total FROM incidents
       WHERE monitor_id = ? AND (closed_at IS NULL OR closed_at > ?) ORDER BY opened_at DESC, rowid DESC LIMIT ${MAX_OUTAGES}`, id, iso(from)),
  ])) as [D1Result<{ checked_at: string; ok: number; duration_ms: number | null }>, D1Result<{ opened_at: string; closed_at: string | null; total: number }>];

  const steps = new Map<number, { times: number[]; checks: number; failures: number }>();
  for (const { checked_at, ok, duration_ms } of checks.results) {
    const at = Math.floor(Date.parse(checked_at) / step) * step;
    const point = steps.get(at) ?? { times: [], checks: 0, failures: 0 };
    steps.set(at, point);
    point.checks++;
    // How fast it fails says nothing about how fast it is.
    if (!ok) point.failures++;
    else if (duration_ms !== null) point.times.push(duration_ms);
  }
  const median = (times: number[]) => percentile(times.sort((a, b) => a - b), 0.5);
  return {
    from: iso(from),
    to: iso(now),
    step_seconds: step / SECOND,
    median_ms: median([...steps.values()].flatMap(({ times }) => times)),
    points: [...steps].map(([at, { times, checks, failures }]) => ({ at: iso(at), ms: median(times), checks, failures })),
    outages: incidents.results.map(({ opened_at, closed_at }) => ({ from: opened_at, to: closed_at })).reverse(),
    outages_total: incidents.results[0]?.total ?? 0,
  };
}

export const uptimeSince = (now: number): number => now - UPTIME_DAYS * DAY;
