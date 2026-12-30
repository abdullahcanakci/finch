import { nextExpected } from "../checks/callback";
import type { Env } from "../env";
import { iso, SECOND } from "../lib/time";
import { newId } from "../lib/util";
import { alertOpened, alertRecovered } from "./alerts";
import { all, first, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { announce, closed, type Incident, type IncidentEvent, opened } from "./incidents";
import { type MonitorRow, NOT_DEPLOYING } from "./monitor-rows";

/** At most one `pings` row per monitor in this long. */
export const PING_SPACING = 10 * SECOND;

/**
 * A ping on /in/<id>. No actor: the id is the caller's only credential. An unknown id costs one
 * indexed read and no write at all, and the statements after it are keyed on the ingest id too, so a
 * monitor deleted or rotated in between gets nothing either.
 *
 * Any ping of a running monitor moves its deadline on and closes a late incident. A paused monitor's
 * ping is only recorded (the row and the last ping time), so the owner can see the job is alive
 * before resuming; its state and deadline start afresh on resume.
 */
export async function recordPing(env: Env, ingestId: string, deps: Deps = {}): Promise<void> {
  const now = clock(deps);
  const at = iso(now);
  const monitor = await first<MonitorRow>(env.DB, "SELECT * FROM monitors WHERE ingest_id = ?", ingestId);
  if (!monitor) return;
  const grace = monitor.grace_seconds!;
  const expected = monitor.next_check_at === null ? null : Date.parse(monitor.next_check_at) - grace * SECOND;
  const next = nextExpected({ interval_seconds: monitor.interval_seconds, cron: monitor.cron, grace_seconds: grace }, now, expected);
  const deadline = iso(next + grace * SECOND);
  const [, incidents] = await env.DB.batch<Incident>([
    stmt(
      env.DB,
      `INSERT INTO pings (monitor_id, received_at) SELECT m.id, ?2 FROM monitors m
       WHERE m.ingest_id = ?1 AND NOT EXISTS (SELECT 1 FROM pings WHERE monitor_id = m.id AND received_at > ?3)`,
      ingestId, at, iso(now - PING_SPACING),
    ),
    stmt(
      env.DB,
      `UPDATE incidents SET closed_at = MAX(opened_at, ?2), close_reason = 'recovered'
       WHERE closed_at IS NULL AND monitor_id = (SELECT id FROM monitors WHERE ingest_id = ?1 AND paused = 0) RETURNING *`,
      ingestId, at,
    ),
    alertRecovered(env.DB, monitor.id, at),
    stmt(
      env.DB,
      `UPDATE monitors SET last_checked_at = ?2, first_ping_at = COALESCE(first_ping_at, ?2),
         next_check_at = CASE WHEN paused = 0 THEN ?3 ELSE next_check_at END,
         state_since = CASE WHEN paused = 0 AND state <> 'up' THEN ?2 ELSE state_since END,
         state = CASE WHEN paused = 0 THEN 'up' ELSE state END
       WHERE ingest_id = ?1`,
      ingestId, at, deadline,
    ),
  ]);
  const incident = incidents!.results[0];
  if (incident) await announce(env, [closed(incident)], deps);
}

/**
 * Opens a "late" incident for every callback whose expected time plus grace has passed. The deadline
 * is left where it is, so one that passed in deployment mode is still there when the mode ends.
 * Returns what it opened, for the caller to announce.
 */
export async function openLateIncidents(env: Env, deps: Deps = {}): Promise<IncidentEvent[]> {
  const at = iso(clock(deps));
  const late = `m.paused = 0 AND m.type = 'callback' AND m.next_check_at <= ?1 AND ${NOT_DEPLOYING("?1")}`;
  const due = await all<MonitorRow>(
    env.DB,
    `SELECT m.* FROM monitors m JOIN projects p ON p.id = m.project_id
     WHERE ${late} AND NOT EXISTS (SELECT 1 FROM incidents WHERE monitor_id = m.id AND closed_at IS NULL)`,
    at,
  );
  const events: IncidentEvent[] = [];
  for (let start = 0; start < due.length; start += 50) {
    // Conditions again: a ping may have come since the SELECT, or another run may have opened it.
    const results = await env.DB.batch<Incident>(
      due.slice(start, start + 50).map((monitor) => ({ ...monitor, incidentId: newId() })).flatMap((monitor) => [
        stmt(
          env.DB,
          `INSERT INTO incidents (id, monitor_id, opened_at, cause)
           SELECT ?3, m.id, ?1, ?4 FROM monitors m JOIN projects p ON p.id = m.project_id WHERE m.id = ?2 AND ${late}
           ON CONFLICT DO NOTHING RETURNING *`,
          at, monitor.id, monitor.incidentId, "No callback in time",
        ),
        ...alertOpened(env.DB, monitor.id, monitor.incidentId, at),
        stmt(
          env.DB,
          `UPDATE monitors SET state = 'late', state_since = ?1
           WHERE id = ?2 AND state <> 'late' AND EXISTS (SELECT 1 FROM incidents WHERE monitor_id = ?2 AND closed_at IS NULL)`,
          at, monitor.id,
        ),
      ]),
    );
    for (const { results: [incident] } of results) if (incident) events.push(opened(incident));
  }
  return events;
}

/**
 * Closes the incident of a callback that is no longer late although no ping came: it was given a longer
 * grace. A recovery like any other. When the new deadline passes too, it is late again.
 */
export async function closeNoLongerLate(env: Env, deps: Deps = {}): Promise<IncidentEvent[]> {
  const at = iso(clock(deps));
  const inTime = "m.paused = 0 AND m.type = 'callback' AND m.next_check_at > ?1";
  const over = await all<{ id: string }>(
    env.DB, `SELECT m.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.closed_at IS NULL AND ${inTime}`, at,
  );
  const events: IncidentEvent[] = [];
  for (const { id } of over) {
    // The condition again: the grace may have been changed back since.
    const [incidents] = await env.DB.batch<Incident>([
      stmt(
        env.DB,
        `UPDATE incidents SET closed_at = MAX(opened_at, ?1), close_reason = 'recovered'
         WHERE monitor_id = ?2 AND closed_at IS NULL AND EXISTS (SELECT 1 FROM monitors m WHERE m.id = ?2 AND ${inTime}) RETURNING *`,
        at, id,
      ),
      alertRecovered(env.DB, id, at),
      stmt(
        env.DB,
        `UPDATE monitors SET state = CASE WHEN first_ping_at IS NULL THEN 'pending' ELSE 'up' END, state_since = ?1
         WHERE id = ?2 AND state = 'late' AND NOT EXISTS (SELECT 1 FROM incidents WHERE monitor_id = ?2 AND closed_at IS NULL)`,
        at, id,
      ),
    ]);
    for (const incident of incidents!.results) events.push(closed(incident));
  }
  return events;
}
