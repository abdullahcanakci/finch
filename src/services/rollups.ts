import type { Env } from "../env";
import { DAY, dayOf, iso, SECOND } from "../lib/time";
import { all, batches, run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import type { MonitorType } from "./monitor-rows";

/** How long raw checks and pings are kept, and their daily roll-ups. */
export const RAW_DAYS = 30;
export const ROLLUP_DAYS = 400;
export const ALERT_LOG_DAYS = 400;

export type Span = [start: number, end: number];

interface Rollup {
  checks: number;
  failures: number;
  downtime_seconds: number;
  watched_seconds: number;
  median_ms: number | null;
  p95_ms: number | null;
}

/** The smallest value with at least this share of the values at or below it. */
export function percentile(sorted: number[], share: number): number | null {
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)]! : null;
}

/** Milliseconds of `spans` that no `excluded` span covers. The spans do not overlap each other; the excluded may. */
export function uncovered(spans: Span[], excluded: Span[]): number {
  const windows = [...excluded].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [start, end] of spans) {
    let from = start;
    for (const [windowStart, windowEnd] of windows) {
      if (windowStart >= end) break;
      total += Math.max(0, windowStart - from);
      from = Math.max(from, windowEnd);
    }
    total += Math.max(0, end - from);
  }
  return total;
}

/**
 * How much of the time from `from` to `to` a monitor was watched, and how much of that it was down, in
 * milliseconds. What is excluded, deployment mode and pauses, counts as neither. Every uptime Finch shows
 * comes from here, so they agree.
 */
export function measure(down: Span[], excluded: Span[], from: number, to: number): { downtime: number; watched: number } {
  if (to <= from) return { downtime: 0, watched: 0 };
  const within = down.map(([start, end]): Span => [Math.max(from, start), Math.min(to, end)]).filter(([start, end]) => end > start);
  return { downtime: uncovered(within, excluded), watched: uncovered([[from, to]], excluded) };
}

/** From when on there is something to say about how a monitor did; null for a callback that never was called. */
export function watchedFrom(monitor: { type: MonitorType; created_at: string; first_ping_at: string | null }): number | null {
  const from = monitor.type === "callback" ? monitor.first_ping_at : monitor.created_at;
  return from === null ? null : Date.parse(from);
}

/** An end that has not come yet is as late as can be. */
export const spanOf = (start: string, end: string | null): Span => [Date.parse(start), end === null ? Infinity : Date.parse(end)];

interface CheckRow {
  checked_at: string;
  ok: number;
  duration_ms: number | null;
  deploying: number;
}

interface MonitorToRoll {
  id: string;
  project_id: string;
  type: MonitorType;
  created_at: string;
  first_ping_at: string | null;
}

async function rollUp(env: Env, monitor: MonitorToRoll, day: string, pauses: Span[]): Promise<Rollup> {
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const dayEnd = dayStart + DAY;
  const [from, to] = [iso(dayStart), iso(dayEnd)];
  const results = await env.DB.batch([
    stmt(env.DB, "SELECT opened_at, closed_at FROM incidents WHERE monitor_id = ?1 AND opened_at < ?3 AND (closed_at IS NULL OR closed_at > ?2)", monitor.id, from, to),
    monitor.type === "http"
      ? stmt(env.DB, "SELECT checked_at, ok, duration_ms, deploying FROM checks WHERE monitor_id = ? AND checked_at >= ? AND checked_at < ? ORDER BY checked_at", monitor.id, from, to)
      : stmt(env.DB, "SELECT COUNT(*) AS n FROM pings WHERE monitor_id = ? AND received_at >= ? AND received_at < ?", monitor.id, from, to),
    // The windows of the project it is in now: which one it was in then is not recorded.
    stmt(
      env.DB,
      `SELECT started_at, ends_at FROM deployments WHERE monitor_id = ?1 AND started_at < ?4 AND ends_at > ?3
       UNION ALL SELECT started_at, ends_at FROM deployments WHERE project_id = ?2 AND started_at < ?4 AND ends_at > ?3`,
      monitor.id, monitor.project_id, from, to,
    ),
  ]);
  const incidents = results[0]!.results as { opened_at: string; closed_at: string | null }[];
  const windows = (results[2]!.results as { started_at: string; ends_at: string }[]).map(({ started_at, ends_at }) => spanOf(started_at, ends_at));
  const { downtime, watched } = measure(
    incidents.map(({ opened_at, closed_at }) => spanOf(opened_at, closed_at)),
    [...windows, ...pauses],
    Math.max(dayStart, watchedFrom(monitor) ?? dayEnd),
    dayEnd,
  );
  const [downtime_seconds, watched_seconds] = [Math.round(downtime / SECOND), Math.round(watched / SECOND)];

  if (monitor.type === "callback") {
    const missed = incidents.filter((incident) => incident.opened_at >= from).length;
    return {
      checks: (results[1]!.results[0] as { n: number }).n + missed,
      failures: missed,
      downtime_seconds,
      watched_seconds,
      median_ms: null,
      p95_ms: null,
    };
  }
  const checks = results[1]!.results as CheckRow[];
  const counted = checks.filter((check) => !check.deploying);
  // How fast it fails says nothing about how fast it is, so only passes are timed.
  const durations = counted.flatMap((check) => (check.ok && check.duration_ms !== null ? [check.duration_ms] : [])).sort((a, b) => a - b);
  return {
    checks: counted.length,
    failures: counted.filter((check) => !check.ok).length,
    downtime_seconds,
    watched_seconds,
    median_ms: percentile(durations, 0.5),
    p95_ms: percentile(durations, 0.95),
  };
}

/**
 * Monitor-days one run rolls up, each a query. Well inside the 10,000 queries an invocation may make,
 * so the rest of the job always gets its turn. A longer catch-up goes on in the next runs.
 */
export const ROLLUP_LIMIT = 2000;
/** Statements in one transaction. */
const WRITE_SIZE = 50;

/**
 * Writes one row per monitor for every past UTC day that has none, back to the oldest day whose raw
 * rows are all still there, so a missed run is made up later. Oldest days first, as they are the
 * next to lose their raw rows. A day already written is never touched again: running twice changes
 * nothing, and a day cannot be recounted from rows that retention has since deleted.
 *
 * - HTTP: checks, failures and times leave out checks made in deployment mode.
 * - Callback: `checks` is pings plus missed ones, `failures` the missed (late incidents opened that day).
 * - Downtime is the time incidents were open, less the deployment windows over it, for both. It is out of
 *   the time watched: the day less those windows and pauses, and less what was before it was made or, for a
 *   callback, first called.
 * - A day it was paused all through, or before a callback's first ping, has no row. It is told from the
 *   record of pauses alone, so such days do not use up the limit of every run.
 * - Certificate monitors have no rows: being valid is not being up.
 */
async function rollUpMissing(env: Env, now: number, limit: number): Promise<void> {
  const today = Date.parse(`${dayOf(now)}T00:00:00.000Z`);
  const firstDay = Math.ceil((now - RAW_DAYS * DAY) / DAY) * DAY;
  const monitors = await all<MonitorToRoll>(env.DB, "SELECT id, project_id, type, created_at, first_ping_at FROM monitors WHERE type <> 'certificate' ORDER BY id");
  const written = await all<{ monitor_id: string; day: string }>(env.DB, "SELECT monitor_id, day FROM daily_rollups WHERE day >= ?", dayOf(firstDay));
  const done = new Set(written.map(({ monitor_id, day }) => `${monitor_id} ${day}`));

  const pauses = new Map<string, Span[]>();
  for (const row of await all<{ monitor_id: string; started_at: string; ended_at: string | null }>(
    env.DB, "SELECT monitor_id, started_at, ended_at FROM pauses WHERE ended_at IS NULL OR ended_at > ?", iso(firstDay),
  )) pauses.set(row.monitor_id, [...(pauses.get(row.monitor_id) ?? []), spanOf(row.started_at, row.ended_at)]);
  /** Whether it was watched on that day at all. */
  const watched = (monitor: MonitorToRoll, start: number): boolean => {
    const from = watchedFrom(monitor);
    return from !== null && measure([], pauses.get(monitor.id) ?? [], Math.max(start, from), start + DAY).watched > 0;
  };

  const missing: { monitor: MonitorToRoll; day: string }[] = [];
  for (let start = firstDay; start < today; start += DAY) {
    const day = dayOf(start);
    for (const monitor of monitors) {
      if (!done.has(`${monitor.id} ${day}`) && watched(monitor, start)) missing.push({ monitor, day });
    }
  }
  if (missing.length > limit) console.warn(`Roll-ups: ${missing.length} days to make up, ${limit} of them now`);

  const turn = missing.slice(0, limit);
  for (let start = 0; start < turn.length; start += WRITE_SIZE) {
    const rows: D1PreparedStatement[] = [];
    for (const { monitor, day } of turn.slice(start, start + WRITE_SIZE)) {
      const { checks, failures, downtime_seconds, watched_seconds, median_ms, p95_ms } = await rollUp(env, monitor, day, pauses.get(monitor.id) ?? []);
      // From the monitors table, so one deleted meanwhile is skipped and does not fail the batch.
      rows.push(
        stmt(
          env.DB,
          `INSERT INTO daily_rollups (monitor_id, day, checks, failures, downtime_seconds, watched_seconds, median_ms, p95_ms)
           SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM monitors WHERE id = ?1 ON CONFLICT DO NOTHING`,
          monitor.id, day, checks, failures, downtime_seconds, watched_seconds, median_ms, p95_ms,
        ),
      );
    }
    await env.DB.batch(rows);
  }
}

async function deleteExpired(env: Env, now: number): Promise<void> {
  const rawCutoff = iso(now - RAW_DAYS * DAY);
  const monitors = await all<{ id: string }>(env.DB, "SELECT id FROM monitors");
  // Per monitor, because that is how both tables are indexed.
  await batches(
    env.DB,
    monitors.flatMap(({ id }) => [
      stmt(env.DB, "DELETE FROM checks WHERE monitor_id = ? AND checked_at < ?", id, rawCutoff),
      stmt(env.DB, "DELETE FROM pings WHERE monitor_id = ? AND received_at < ?", id, rawCutoff),
    ]),
    WRITE_SIZE,
  );
  await run(env.DB, "DELETE FROM deployments WHERE ends_at < ?", rawCutoff);
  await run(env.DB, "DELETE FROM pauses WHERE ended_at < ?", rawCutoff);
  await run(env.DB, "DELETE FROM daily_rollups WHERE day < ?", dayOf(now - ROLLUP_DAYS * DAY));
  await run(env.DB, "DELETE FROM alert_log WHERE created_at < ?", iso(now - ALERT_LOG_DAYS * DAY));
}

/** Roll-ups, then retention, which runs whatever became of the roll-ups. */
export async function runDailyRollup(env: Env, deps: Deps = {}): Promise<void> {
  const now = clock(deps);
  try {
    await rollUpMissing(env, now, deps.rollupLimit ?? ROLLUP_LIMIT);
  } finally {
    await deleteExpired(env, now);
  }
}
