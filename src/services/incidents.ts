import { type Actor, can, reachableSomewhere, require } from "../auth/actor";
import type { Env } from "../env";
import { integer } from "../lib/input";
import { iso } from "../lib/time";
import { badRequest, conflict } from "../lib/util";
import { queueAlerts } from "./alerts";
import { all, first } from "./db";
import { clock, type Deps } from "./deps";
import { findMonitor, notFoundUnlessGranted, receipt, type Seen } from "./monitor-rows";

/**
 * Only "recovered" is good news: the others mean Finch stopped watching (paused) or now watches
 * something else (changed).
 */
export type CloseReason = "recovered" | "paused" | "changed";

export interface Incident {
  id: string;
  monitor_id: string;
  opened_at: string;
  /** null while it is open. */
  closed_at: string | null;
  close_reason: CloseReason | null;
  cause: string;
  acknowledged_at: string | null;
}

export type IncidentEvent = { kind: "opened"; incident: Incident } | { kind: "closed"; incident: Incident; reason: CloseReason };

export const opened = (incident: Incident): IncidentEvent => ({ kind: "opened", incident });
export const closed = (incident: Incident): IncidentEvent => ({ kind: "closed", incident, reason: incident.close_reason! });

/**
 * Called after the database says so, by whichever run or request made the change: puts the alerts that
 * were written with it on the queue. Only so that they go out now; the next minute run would do it too,
 * so a call that never happens or fails costs a minute, and never undoes or stops the monitoring that
 * led to it. It sends nothing itself.
 */
export async function announce(env: Env, events: IncidentEvent[], deps: Deps = {}): Promise<void> {
  if (!events.length) return;
  const work = (async () => {
    for (const event of events) {
      try {
        await deps.onIncident?.(env, event);
      } catch (error) {
        console.error("Incident hook failed", error);
      }
    }
    const news = events.filter((event) => event.kind === "opened" || event.reason === "recovered");
    if (news.length) await queueAlerts(env, deps, news.map(({ incident }) => incident.monitor_id));
  })();
  if (deps.defer) deps.defer(work);
  else await work;
}

export interface IncidentFilter {
  project_id?: string;
  monitor_id?: string;
  /** true: only open ones. false: only closed ones. */
  open?: boolean;
  /** 1 to 200, default 50. */
  limit?: number;
}

/** Newest first. */
export async function listIncidents(env: Env, actor: Actor, filter: IncidentFilter = {}): Promise<Incident[]> {
  if (filter.project_id !== undefined) require(actor, filter.project_id, "read");
  if (filter.monitor_id !== undefined) await findMonitor(env, actor, filter.monitor_id, "read");
  if (filter.open !== undefined && typeof filter.open !== "boolean") throw badRequest("open is true or false");
  const limit = filter.limit === undefined ? 50 : integer(filter.limit, "limit", 1, 200);
  const projects = reachableSomewhere(actor, "read");
  return all<Incident>(
    env.DB,
    `SELECT i.* FROM incidents i JOIN monitors m ON m.id = i.monitor_id
     WHERE (?1 IS NULL OR m.project_id IN (SELECT value FROM json_each(?1)))
       AND (?2 IS NULL OR m.project_id = ?2)
       AND (?3 IS NULL OR i.monitor_id = ?3)
       AND (?4 IS NULL OR (i.closed_at IS NULL) = ?4)
     ORDER BY i.opened_at DESC, i.rowid DESC LIMIT ?5`,
    projects && JSON.stringify(projects),
    filter.project_id ?? null,
    filter.monitor_id ?? null,
    filter.open === undefined ? null : Number(filter.open),
    limit,
  );
}

/** Records that somebody is on it, which ends the repeated alerts. Doing it twice keeps the first time. */
export async function acknowledgeIncident<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Incident>> {
  const found = await first<{ project_id: string }>(
    env.DB,
    "SELECT m.project_id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = ?",
    id,
  );
  const projectId = notFoundUnlessGranted(actor, found?.project_id, "Incident");
  require(actor, projectId, "operate");
  const incident = await first<Incident>(
    env.DB,
    "UPDATE incidents SET acknowledged_at = COALESCE(acknowledged_at, ?2) WHERE id = ?1 AND closed_at IS NULL RETURNING *",
    id,
    iso(clock(deps)),
  );
  if (!incident) throw conflict("This incident is already closed");
  return (can(actor, projectId, "read") ? incident : receipt(id)) as Seen<A, Incident>;
}
