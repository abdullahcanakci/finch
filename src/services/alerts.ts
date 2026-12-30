import { type Actor, isOwner, reachableSomewhere, require } from "../auth/actor";
import type { Env } from "../env";
import { integer } from "../lib/input";
import { DAY, floorMinute, iso, MINUTE, SECOND } from "../lib/time";
import { all, first, run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { findMonitor, NOT_DEPLOYING, notFoundUnlessGranted } from "./monitor-rows";
import { currentRules, ruleSql } from "./rules";

/*
 * Which alerts are due, decided from the rows alone and written to alert_log, the outbox. The same
 * statements serve two callers: whatever opens or closes an incident runs them for its monitor
 * in its own transaction, so a change and its alert are written together or not at all; and the sweep
 * at the end of every minute run runs them for everything, which adds the repeats, the certificate
 * steps and whatever was held back meanwhile. They can run any number of times and at once.
 *
 * Nothing here sends (delivery.ts does), and nothing here knows what kinds of channel there are.
 */

export type AlertEvent = "down" | "late" | "recovered" | "flapping" | "settled" | "certificate" | "expired";
export type AlertStatus = "pending" | "sent" | "failed" | "skipped";

/** What is on the queue. Only the id: everything else is read when it is sent, so it is up to date. */
export interface AlertMessage {
  alert: string;
}

const INSERT = "INSERT INTO alert_log (id, monitor_id, subject, event, channel_id, step, created_at)";
const NEW_ID = "lower(hex(randomblob(16)))";

/** SQL, over a channel `c`: it is on, and the project with these `channel_ids` uses it. An id with no channel matches nothing. */
export const USED = (ids: string) => `(c.enabled = 1 AND (${ids} IS NULL OR c.id IN (SELECT value FROM json_each(${ids}))))`;

const WATCHED = (at: string) => `m.paused = 0 AND ${NOT_DEPLOYING(at)}`;
const INCIDENTS = `incidents i JOIN monitors m ON m.id = i.monitor_id JOIN projects p ON p.id = m.project_id JOIN channels c ON ${USED("p.channel_ids")}`;
const FOR = (monitorId: string | null) => (monitorId === null ? "?2 IS NULL" : "i.monitor_id = ?2");

/** SQL: that many minutes before a time. */
export const AGO = (at: string, minutes: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${at}, '-' || ${minutes} || ' minutes')`;

/**
 * SQL, over `monitors m`: it is flapping. `flapping_id` is set when one incident too many opens, and
 * this holds for as long as another one keeps opening. What it holds back is every "down", repeat and
 * "recovered". After that either it is down, and `openAlerts` says so, or it is up, and
 * `settledAlerts` does.
 */
export const FLAPPING = (at: string) =>
  `(m.flapping_id IS NOT NULL AND EXISTS (SELECT 1 FROM incidents f WHERE f.monitor_id = m.id AND f.opened_at > ${AGO(at, ruleSql("flap_quiet_minutes"))}))`;

/** SQL, over the incident `i` that made it too many: the owner knows of it and of all that came after. */
export const FLAPS_KNOWN = "NOT EXISTS (SELECT 1 FROM incidents k WHERE k.monitor_id = i.monitor_id AND k.opened_at >= i.opened_at AND k.acknowledged_at IS NULL)";

/**
 * Marks the monitor as flapping if this incident, just opened, is one too many. Those that a pause or a
 * change ended do not count. A mark from a spell that was over before this one opened, which no sweep
 * could say because of a deployment, goes: this is something new.
 */
function markFlapping(db: D1Database, at: string, monitorId: string, incidentId: string): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE monitors SET flapping_id = CASE
         WHEN (SELECT COUNT(*) FROM incidents WHERE monitor_id = ?2 AND opened_at > ${AGO("?1", ruleSql("flap_window_minutes"))}
                 AND (close_reason IS NULL OR close_reason = 'recovered')) >= ${ruleSql("flap_incidents")} THEN ?3 END
     WHERE id = ?2 AND EXISTS (SELECT 1 FROM incidents WHERE id = ?3)
       AND (flapping_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM incidents WHERE monitor_id = ?2 AND id <> ?3 AND opened_at > ${AGO("?1", ruleSql("flap_quiet_minutes"))}))`,
    at, monitorId, incidentId,
  );
}

/** One alert that it is flapping, in place of all the others. */
function flappingAlerts(db: D1Database, at: string, monitorId: string | null): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, i.monitor_id, i.id, 'flapping', c.id, 0, ?1
     FROM ${INCIDENTS}
     WHERE i.id = m.flapping_id AND NOT ${FLAPS_KNOWN} AND ${FOR(monitorId)} AND ${WATCHED("?1")} AND ${FLAPPING("?1")}
     ON CONFLICT DO NOTHING`,
    at, monitorId,
  );
}

/** SQL, over `monitors m` joined to `projects p`: it was flapping, and has had no new incident for a while. */
const CALM = `m.flapping_id IS NOT NULL AND ${WATCHED("?1")} AND NOT ${FLAPPING("?1")}`;
const OPEN = "SELECT 1 FROM incidents o WHERE o.monitor_id = m.id AND o.closed_at IS NULL";

/**
 * The end of flapping. If the monitor is up: one alert on every channel that was told of it, also one
 * that is turned off just now. If it is down, `openAlerts`, which must come before this, has just said
 * so, and all goes on as for any incident; but one that was acknowledged said nothing, so that waits
 * until it is up. Then the mark goes, in the same transaction.
 */
const settledAlerts = (db: D1Database, at: string): D1PreparedStatement[] => [
  stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, m.id, m.flapping_id, 'settled', a.channel_id, 0, ?1
     FROM monitors m JOIN projects p ON p.id = m.project_id
       JOIN alert_log a ON a.monitor_id = m.id AND a.subject = m.flapping_id AND a.event = 'flapping'
     WHERE ${CALM} AND NOT EXISTS (${OPEN})
     ON CONFLICT DO NOTHING`,
    at,
  ),
  stmt(
    db,
    `UPDATE monitors SET flapping_id = NULL WHERE id IN (
       SELECT m.id FROM monitors m JOIN projects p ON p.id = m.project_id WHERE ${CALM} AND NOT EXISTS (${OPEN} AND o.acknowledged_at IS NOT NULL))`,
    at,
  ),
];

/**
 * The first alert of each open incident, and the next one when the last is an interval old: older than
 * `since`, "" for never. Per channel, so one that is added or turned on while something is down says
 * so too, and what a changed interval or a silent spell does is one alert, not all that were missed.
 */
function openAlerts(db: D1Database, at: string, monitorId: string | null, since: { down: string; late: string }): D1PreparedStatement {
  const event = "CASE m.type WHEN 'callback' THEN 'late' ELSE 'down' END";
  const same = `a.monitor_id = i.monitor_id AND a.subject = i.id AND a.event = ${event} AND a.channel_id = c.id`;
  return stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, i.monitor_id, i.id, ${event}, c.id, COALESCE((SELECT MAX(a.step) + 1 FROM alert_log a WHERE ${same}), 0), ?1
     FROM ${INCIDENTS}
     WHERE i.closed_at IS NULL AND i.acknowledged_at IS NULL AND ${FOR(monitorId)} AND ${WATCHED("?1")} AND NOT ${FLAPPING("?1")}
       AND NOT EXISTS (SELECT 1 FROM alert_log a WHERE ${same} AND a.created_at >= CASE m.type WHEN 'callback' THEN ?4 ELSE ?3 END)
     ON CONFLICT DO NOTHING`,
    at, monitorId, since.down, since.late,
  );
}

/** How long a recovery, or the end of flapping, that nobody was told about is still worth telling. */
export const RECOVERY_NEWS = DAY;

/**
 * One alert for each real recovery (not a pause or a change) of the last day, on the channels that had
 * one about the incident itself, whichever project the monitor is in by now: a channel added since has
 * nothing to take back. Nor has one that has since been told the monitor is flapping, which says it all.
 */
function recoveryAlerts(db: D1Database, now: number, monitorId: string | null): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, i.monitor_id, i.id, 'recovered', c.id, 0, ?1
     FROM incidents i JOIN monitors m ON m.id = i.monitor_id JOIN projects p ON p.id = m.project_id JOIN channels c ON c.enabled = 1
     WHERE i.closed_at > ?3 AND i.close_reason = 'recovered' AND ${FOR(monitorId)} AND ${WATCHED("?1")}
       AND EXISTS (SELECT 1 FROM alert_log a
                   WHERE a.monitor_id = i.monitor_id AND a.subject = i.id AND a.event IN ('down', 'late') AND a.channel_id = c.id
                     AND NOT EXISTS (SELECT 1 FROM alert_log f
                                     WHERE f.monitor_id = a.monitor_id AND f.channel_id = a.channel_id AND f.event = 'flapping' AND f.rowid > a.rowid))
     ON CONFLICT DO NOTHING`,
    iso(now), monitorId, iso(now - RECOVERY_NEWS),
  );
}

/**
 * The warning step each certificate has reached, once per expiry time. Only the last one reached: a
 * certificate first seen five days before its end is one alert, not one for 14 days and one for 7.
 * A step longer than half the certificate's lifetime does not count: one that lives a week and is
 * renewed every few days would be inside it for good.
 */
function certificateAlerts(db: D1Database, now: number, days: number[]): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, w.id, w.expires_at, 'certificate', c.id, w.step, ?1
     FROM (SELECT m.id, m.certificate_expires_at AS expires_at, p.channel_ids,
             (SELECT MIN(d.value) FROM json_each(COALESCE(json_extract(m.config, '$.warning_days'), ?2)) d
              WHERE m.certificate_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?3 + d.value * 86400, 'unixepoch')
                AND d.value * 2 <= COALESCE(julianday(m.certificate_expires_at) - julianday(json_extract(m.certificate, '$.starts_at')), d.value * 2)) AS step
           FROM monitors m JOIN projects p ON p.id = m.project_id
           WHERE m.certificate_expires_at > ?1 AND ${WATCHED("?1")}) w
     JOIN channels c ON ${USED("w.channel_ids")}
     WHERE w.step IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM alert_log a
                       WHERE a.monitor_id = w.id AND a.subject = w.expires_at AND a.event = 'certificate' AND a.channel_id = c.id AND a.step <= w.step)
     ON CONFLICT DO NOTHING`,
    iso(now), JSON.stringify(days), now / SECOND,
  );
}

/** One alert when the expiry has passed, also for a certificate first seen after that. There is no repeat, and so nothing to acknowledge. */
function expiredAlerts(db: D1Database, at: string): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT ${NEW_ID}, m.id, m.certificate_expires_at, 'expired', c.id, 0, ?1
     FROM monitors m JOIN projects p ON p.id = m.project_id JOIN channels c ON ${USED("p.channel_ids")}
     WHERE m.certificate_expires_at <= ?1 AND ${WATCHED("?1")}
     ON CONFLICT DO NOTHING`,
    at,
  );
}

/** For the transaction that opens this incident: its first alerts. Put them after the insert, which may have done nothing. */
export const alertOpened = (db: D1Database, monitorId: string, incidentId: string, at: string): D1PreparedStatement[] => [
  markFlapping(db, at, monitorId, incidentId),
  openAlerts(db, at, monitorId, { down: "", late: "" }),
  flappingAlerts(db, at, monitorId),
];

/** For the transaction that closes one: the news, if it is a recovery. Put it after the update. */
export const alertRecovered = (db: D1Database, monitorId: string, at: string): D1PreparedStatement => recoveryAlerts(db, Date.parse(at), monitorId);

/**
 * How long the queue gets to deal with a row, beyond any delay it was asked for, before the sweep takes
 * its message for lost and sends another.
 */
export const QUEUE_PATIENCE = 5 * MINUTE;
/** The most messages `sendBatch` takes. */
const QUEUE_BATCH = 100;

/**
 * Queues the pending rows that are not on the queue, of these monitors or (null) of all. The update
 * that marks them is what picks them, so two runs do not queue the same row. When the queue does not
 * take them they are unmarked, for the next run; when this dies in between, the mark runs out.
 * Never throws: the rows are safe, and nobody who calls this could do anything about it.
 */
export async function queueAlerts(env: Env, deps: Deps, monitorIds: string[] | null): Promise<void> {
  try {
    for (;;) {
      const now = clock(deps);
      const rows = await all<{ id: string }>(
        env.DB,
        `UPDATE alert_log SET queued_until = ?2 WHERE id IN (
           SELECT a.id FROM alert_log a JOIN monitors m ON m.id = a.monitor_id JOIN projects p ON p.id = m.project_id
           WHERE a.status = 'pending' AND (a.queued_until IS NULL OR a.queued_until <= ?1) AND ${WATCHED("?1")}
             AND (?3 IS NULL OR a.monitor_id IN (SELECT value FROM json_each(?3)))
           ORDER BY a.created_at LIMIT ${QUEUE_BATCH})
         RETURNING id`,
        iso(now), iso(now + QUEUE_PATIENCE), monitorIds && JSON.stringify(monitorIds),
      );
      if (!rows.length) return;
      try {
        await env.ALERTS.sendBatch(rows.map(({ id }) => ({ body: { alert: id } })));
      } catch (error) {
        await run(env.DB, "UPDATE alert_log SET queued_until = NULL WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map(({ id }) => id)));
        throw error;
      }
      if (rows.length < QUEUE_BATCH) return;
    }
  } catch (error) {
    console.error("Queueing alerts failed; the next run tries again", error);
  }
}

/** The end of every minute run: writes every alert that is due and not there yet, then queues what is not queued. */
export async function sweepAlerts(env: Env, deps: Deps = {}): Promise<void> {
  const rules = await currentRules(env);
  const now = clock(deps);
  // By the minute, because the trigger fires a little earlier or later each time: 30 minutes after
  // 12:00:00.9 is the run at 12:30, though it starts at 12:30:00.2.
  const since = (minutes: number | null) => (minutes === null ? "" : iso(floorMinute(now) - (minutes - 1) * MINUTE));
  try {
    await env.DB.batch([
      openAlerts(env.DB, iso(now), null, { down: since(rules.down_repeat_minutes), late: since(rules.late_repeat_minutes) }),
      flappingAlerts(env.DB, iso(now), null),
      recoveryAlerts(env.DB, now, null),
      ...settledAlerts(env.DB, iso(now)),
      certificateAlerts(env.DB, now, rules.certificate_days),
      expiredAlerts(env.DB, iso(now)),
    ]);
  } finally {
    await queueAlerts(env, deps, null);
  }
}

// ---- The log

export interface AlertLogEntry {
  id: string;
  monitor_id: string;
  /** null for a certificate. Of `flapping` and `settled`: the incident it was too many with. */
  incident_id: string | null;
  event: AlertEvent;
  /** 0 for the first, then the repeat number; for a certificate the days left it warns at. */
  step: number;
  /** The id only for the owner. */
  channel: { id?: string; kind: string };
  /**
   * `pending`: on its way, or held back by deployment mode, or, with an error, tried again later.
   * `skipped`: no longer true or wanted when its turn came.
   */
  status: AlertStatus;
  created_at: string;
  sent_at: string | null;
  attempts: number;
  /** The last failure, or why it was skipped; on a sent one, what some of the devices answered. The owner's only; null for an agent. */
  error: string | null;
}

export interface AlertFilter {
  project_id?: string;
  monitor_id?: string;
  incident_id?: string;
  /** 1 to 200, default 50. */
  limit?: number;
}

/**
 * Newest first. An agent that may read the project sees which alerts went out, when, and over what kind
 * of channel, which tells it whether the owner knows. It does not see which channel, nor errors, which
 * speak of the owner's devices and setup, and the addresses are in the channel, not here.
 */
export async function listAlerts(env: Env, actor: Actor, filter: AlertFilter = {}): Promise<AlertLogEntry[]> {
  if (filter.project_id !== undefined) require(actor, filter.project_id, "read");
  if (filter.monitor_id !== undefined) await findMonitor(env, actor, filter.monitor_id, "read");
  if (filter.incident_id !== undefined) {
    const found = await first<{ project_id: string }>(
      env.DB,
      "SELECT m.project_id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = ?",
      filter.incident_id,
    );
    require(actor, notFoundUnlessGranted(actor, found?.project_id, "Incident"), "read");
  }
  const limit = filter.limit === undefined ? 50 : integer(filter.limit, "limit", 1, 200);
  const projects = reachableSomewhere(actor, "read");
  const rows = await all<Omit<AlertLogEntry, "channel" | "incident_id"> & { subject: string; channel_id: string; kind: string }>(
    env.DB,
    `SELECT a.id, a.monitor_id, a.subject, a.event, a.step, a.channel_id, c.kind, a.status, a.created_at, a.sent_at, a.attempts, a.error
     FROM alert_log a JOIN channels c ON c.id = a.channel_id JOIN monitors m ON m.id = a.monitor_id
     WHERE (?1 IS NULL OR m.project_id IN (SELECT value FROM json_each(?1)))
       AND (?2 IS NULL OR m.project_id = ?2)
       AND (?3 IS NULL OR a.monitor_id = ?3)
       AND (?4 IS NULL OR (a.subject = ?4 AND a.event NOT IN ('certificate', 'expired')))
     ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?5`,
    projects && JSON.stringify(projects), filter.project_id ?? null, filter.monitor_id ?? null, filter.incident_id ?? null, limit,
  );
  return rows.map(({ subject, channel_id, kind, error, ...row }) => ({
    ...row,
    incident_id: row.event === "certificate" || row.event === "expired" ? null : subject,
    channel: isOwner(actor) ? { id: channel_id, kind } : { kind },
    error: isOwner(actor) ? error : null,
  }));
}
