import { checkHttp, type CheckOutcome, describeFailure } from "../checks/http";
import type { Env } from "../env";
import { floorMinute, iso, MINUTE, SECOND } from "../lib/time";
import { newId } from "../lib/util";
import { alertOpened, alertRecovered, sweepAlerts } from "./alerts";
import { closeNoLongerLate, openLateIncidents } from "./callbacks";
import { stmt } from "./db";
import { clock, type Deps } from "./deps";
import { announce, closed, type Incident, type IncidentEvent, opened } from "./incidents";
import { DEPLOYING, httpConfig, type MonitorRow, NOT_DEPLOYING, resultJson } from "./monitor-rows";

/** A Worker has 6 outgoing connections at a time; more would only queue behind them. */
export const CONCURRENCY = 6;
/**
 * A run starts no check after this. The longest timeout is 30 s, so even the worst run is long over
 * before the platform's limit, and with the default 10 s it ends within its minute.
 */
export const BUDGET_MS = 45 * SECOND;
/**
 * How long a claimed check may take to report. A run that dies, or a result that cannot be written,
 * leaves the monitor due again after this, and not after its whole interval. Longer than the longest
 * timeout, so a check under way is not taken a second time.
 */
export const LEASE_SECONDS = 120;

/**
 * SQL that takes a check: whoever's statement moves `next_check_at` on is the one to run it, so an
 * overlapping run finds the monitor no longer due. It moves to the end of the lease; the result then
 * sets the real next time. Bound: ?1 now in epoch seconds.
 */
const CLAIM = `UPDATE monitors SET next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?1 + MIN(interval_seconds, ${LEASE_SECONDS}), 'unixepoch')`;

export interface Claim {
  /** As it is after the claim: `next_check_at` is the lease. */
  monitor: MonitorRow;
  claimedAt: number;
}

async function claim(env: Env, now: number, where: string, ...params: string[]): Promise<Claim | null> {
  const monitor = await env.DB.prepare(`${CLAIM} WHERE ${where} RETURNING *`).bind(now / SECOND, ...params).first<MonitorRow>();
  return monitor && { monitor, claimedAt: now };
}

/** How many checks of each project are under way in this run. */
type Lanes = Map<string, number>;

/**
 * The next HTTP monitor to check, claimed; null when none is due. Of the projects with one due, that with
 * the fewest checks under way comes first, then the longest overdue: a project full of slow targets has
 * every lane only while no other project wants one. `paused = 0` is literal for the partial index.
 */
const claimNext = (env: Env, now: number, dueBy: string, lanes: Lanes) =>
  claim(
    env,
    now,
    `id = (SELECT id FROM monitors WHERE paused = 0 AND type = 'http' AND next_check_at <= ?2
       ORDER BY COALESCE((SELECT value FROM json_each(?3) WHERE key = monitors.project_id), 0), next_check_at LIMIT 1)`,
    dueBy,
    JSON.stringify(Object.fromEntries(lanes)),
  );

/** One monitor, due or not, for "check now". Its next scheduled check moves on, so the two do not run together. */
export const claimOne = (env: Env, id: string, now: number) => claim(env, now, "id = ?2 AND paused = 0 AND type = 'http'", id);

export interface FinishedCheck extends Claim {
  /** When it started. */
  checkedAt: number;
  outcome: CheckOutcome;
}

export async function runCheck(claimed: Claim, deps: Deps): Promise<FinishedCheck> {
  const checkedAt = clock(deps);
  return { ...claimed, checkedAt, outcome: await checkHttp(httpConfig(claimed.monitor), { fetcher: deps.fetcher, now: deps.now, colo: deps.colo }) };
}

/** Failures in a row are counted from the rows, this far. Nothing needs to know more, and it bounds the read. */
const MAX_COUNTED = 1000;

/**
 * Writes one result, in one transaction with the alerts it gives rise to, and returns the incident
 * event it caused.
 *
 * Results can arrive out of order ("check now" overtakes a slow check) or twice (a write whose answer
 * was lost is repeated), so nothing is added up: the failures in a row are counted from the checks
 * since `failures_from`, and the row for a moment is inserted once. The check is recorded whatever
 * happened meanwhile, but counts only if the monitor is still being watched as it was when the check
 * started: not paused, resumed or given another URL since. A pass closes an incident only as the
 * latest word. No statement fails when the monitor is gone or another run was first.
 */
export async function recordResult(env: Env, { monitor, claimedAt, checkedAt, outcome }: FinishedCheck): Promise<IncidentEvent | null> {
  const db = env.DB;
  const { id } = monitor;
  const at = iso(checkedAt);
  const finished = iso(checkedAt + outcome.duration_ms);
  const ok = Number(outcome.ok);
  const afterPass = iso(checkedAt + 1);
  const minute = floorMinute(claimedAt);
  const results = await db.batch<Incident>([
    stmt(
      db,
      `INSERT INTO checks (monitor_id, checked_at, ok, status_code, error, duration_ms, colo, deploying)
       SELECT m.id, ?2, ?3, ?4, ?5, ?6, ?7, ${DEPLOYING("?2")} FROM monitors m JOIN projects p ON p.id = m.project_id
       WHERE m.id = ?1 AND NOT EXISTS (SELECT 1 FROM checks WHERE monitor_id = ?1 AND checked_at = ?2)`,
      id, at, ok, outcome.status, outcome.error, outcome.duration_ms, outcome.colo,
    ),
    // json_patch drops what is null.
    stmt(
      db,
      `UPDATE monitors AS m SET
         last_checked_at = MAX(COALESCE(m.last_checked_at, ''), ?2),
         last_result = CASE WHEN m.last_checked_at > ?2 THEN m.last_result ELSE json_patch(?3, json_object(
           'unsettled', CASE WHEN NOT ?4 AND (${DEPLOYING("?2")} OR json_extract(m.last_result, '$.unsettled') = 1) THEN 1 END)) END,
         failures_from = CASE WHEN ?4 THEN ?5 ELSE m.failures_from END
       FROM projects AS p
       WHERE p.id = m.project_id AND m.id = ?1 AND m.paused = 0 AND ?2 >= m.failures_from`,
      id, at, resultJson(outcome), ok, afterPass,
    ),
    stmt(
      db,
      `UPDATE monitors AS m SET consecutive_failures = (SELECT COUNT(*) FROM (
         SELECT 1 FROM checks WHERE monitor_id = ?1 AND checked_at >= m.failures_from AND ok = 0 AND deploying = 0 LIMIT ${MAX_COUNTED}))
       WHERE m.id = ?1 AND m.paused = 0`,
      id,
    ),
    ...(outcome.ok ? passed(db, id, at, finished, afterPass) : failed(db, id, at, finished, outcome, httpConfig(monitor).failure_threshold)),
    // The next time counts from the start of the minute, because the trigger fires a little earlier or
    // later each time and a monitor due at :00.5 would miss a run at :00.2. A failure that deployment
    // mode kept from counting is followed up as soon as the mode ends, then every minute until it
    // passes or opens an incident. Only if the lease still stands: an edit may have set another time.
    stmt(
      db,
      `UPDATE monitors AS m SET next_check_at = CASE WHEN json_extract(m.last_result, '$.unsettled') = 1
           THEN MIN(?3, MAX(?4, COALESCE(m.deploying_until, ''), COALESCE(p.deploying_until, ''))) ELSE ?3 END
       FROM projects AS p WHERE p.id = m.project_id AND m.id = ?1 AND m.paused = 0 AND m.next_check_at = ?2`,
      id, monitor.next_check_at, iso(minute + monitor.interval_seconds! * SECOND), iso(minute + MINUTE),
    ),
  ]);
  const incident = results[3]!.results[0];
  if (!incident) return null;
  return outcome.ok ? closed(incident) : opened(incident);
}

/** Closes the open incident, unless a later check has reported or the monitor changed meanwhile. */
function passed(db: D1Database, id: string, at: string, finished: string, afterPass: string): D1PreparedStatement[] {
  const latest = "m.id = ?1 AND m.paused = 0 AND m.last_checked_at = ?2 AND m.failures_from = ?3";
  return [
    stmt(
      db,
      `UPDATE incidents SET closed_at = MAX(opened_at, ?2), close_reason = 'recovered'
       WHERE monitor_id = ?1 AND closed_at IS NULL AND EXISTS (SELECT 1 FROM monitors m WHERE ${latest}) RETURNING *`,
      id, at, afterPass,
    ),
    alertRecovered(db, id, finished),
    stmt(db, `UPDATE monitors AS m SET state = 'up', state_since = ?2 WHERE ${latest} AND m.state <> 'up'`, id, at, afterPass),
  ];
}

/** Opens an incident once enough failures are in. The unique index makes a second opener's insert do nothing. */
function failed(db: D1Database, id: string, at: string, finished: string, outcome: CheckOutcome, threshold: number): D1PreparedStatement[] {
  const incidentId = newId();
  return [
    stmt(
      db,
      `INSERT INTO incidents (id, monitor_id, opened_at, cause)
       SELECT ?3, m.id, m.last_checked_at, ?4 FROM monitors m JOIN projects p ON p.id = m.project_id
       WHERE m.id = ?1 AND m.paused = 0 AND ?2 >= m.failures_from AND m.consecutive_failures >= ?5 AND ${NOT_DEPLOYING("?2")}
       ON CONFLICT DO NOTHING RETURNING *`,
      id, at, incidentId, describeFailure(outcome), threshold,
    ),
    ...alertOpened(db, id, incidentId, finished),
    // With an incident open, the failure is settled.
    stmt(
      db,
      `UPDATE monitors AS m SET state = 'down', state_since = CASE WHEN m.state = 'down' THEN m.state_since ELSE m.last_checked_at END,
         last_result = json_remove(m.last_result, '$.unsettled')
       FROM projects AS p
       WHERE p.id = m.project_id AND m.id = ?1 AND ${NOT_DEPLOYING("?2")}
         AND EXISTS (SELECT 1 FROM incidents WHERE monitor_id = ?1 AND closed_at IS NULL)`,
      id, at,
    ),
  ];
}

export interface RunSummary {
  /** HTTP checks run. */
  checked: number;
  /** The time budget ran out while checks might still have been due. They are due in the next run. */
  outOfTime: boolean;
}

/**
 * The every-minute job. Each of 6 lanes claims one due monitor, checks it, writes the result and takes
 * the next, until none is due or the budget is spent. Projects with checks due share the lanes; a monitor is claimed only when its check is
 * about to start, so whatever does not fit stays due and comes first in the next run. Then callbacks
 * that are late. Only then, with every state written, the alerts that are due; they are queued, not sent.
 */
export async function runDueChecks(env: Env, deps: Deps = {}): Promise<RunSummary> {
  const started = clock(deps);
  const budget = deps.budgetMs ?? BUDGET_MS;
  const events: IncidentEvent[] = [];
  const failures: unknown[] = [];
  const unwritten: FinishedCheck[] = [];
  const summary: RunSummary = { checked: 0, outOfTime: false };

  const lanes: Lanes = new Map();
  const count = (project: string, by: number) => void lanes.set(project, (lanes.get(project) ?? 0) + by);
  // One claim at a time, so that each sees what the lanes before it took. D1 runs them one by one anyway.
  let turn: Promise<unknown> = Promise.resolve();
  const next = (): Promise<Claim | null> => {
    const mine = turn.then(async () => {
      if (clock(deps) - started >= budget) {
        summary.outOfTime = true;
        return null;
      }
      const claimed = await claimNext(env, clock(deps), iso(started), lanes);
      if (claimed) count(claimed.monitor.project_id, 1);
      return claimed;
    });
    // A claim that fails is its own lane's failure, not the next one's.
    turn = mine.catch(() => undefined);
    return mine;
  };

  const write = async (check: FinishedCheck) => {
    const event = await recordResult(env, check);
    if (event) events.push(event);
  };
  const lane = async () => {
    for (;;) {
      const claimed = await next();
      if (!claimed) return;
      const check = await runCheck(claimed, deps);
      summary.checked++;
      try {
        await write(check);
      } catch (error) {
        console.error("Writing a check result failed; it is tried once more", error);
        unwritten.push(check);
      }
      count(claimed.monitor.project_id, -1);
    }
  };
  // One step failing must not keep the others from running; the run as a whole still fails, visibly.
  const attempt = (step: () => Promise<unknown>) => step().catch((error: unknown) => void failures.push(error));

  await Promise.all(Array.from({ length: CONCURRENCY }, () => attempt(lane)));
  // Writing is safe to repeat. What fails again is due again when its lease ends.
  for (const check of unwritten) await attempt(() => write(check));
  await attempt(async () => void events.push(...(await openLateIncidents(env, deps))));
  await attempt(async () => void events.push(...(await closeNoLongerLate(env, deps))));
  await announce(env, events, deps);
  await attempt(() => sweepAlerts(env, deps));
  if (failures.length) throw failures[0];
  return summary;
}
