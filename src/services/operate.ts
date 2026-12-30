import { type Actor, can, require } from "../auth/actor";
import type { Env } from "../env";
import { integer } from "../lib/input";
import { iso, MINUTE } from "../lib/time";
import { badRequest, conflict, newId } from "../lib/util";
import { lookAtCertificate, lookSoon } from "./certificates";
import { claimOne, recordResult, runCheck } from "./checks";
import { run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { announce, closed, type Incident } from "./incidents";
import { findMonitor, receipt, type Seen } from "./monitor-rows";
import { type Check, type Monitor, monitorView, startAt } from "./monitors";
import { getProject, type Project, requireInProject } from "./projects";

/**
 * Stops checking until resumed. An open incident is closed, because from here on nobody knows whether
 * it still is one, and its downtime must not go on growing. Pausing twice changes nothing.
 */
export async function pauseMonitor<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  await findMonitor(env, actor, id, "operate");
  const at = iso(clock(deps));
  const [, , incidents] = await env.DB.batch<Incident>([
    // First, while it still says whether this pause is new.
    stmt(env.DB, "INSERT INTO pauses (id, monitor_id, started_at) SELECT ?2, id, ?3 FROM monitors WHERE id = ?1 AND paused = 0 ON CONFLICT DO NOTHING", id, newId(), at),
    stmt(
      env.DB,
      `UPDATE monitors SET paused = 1, state = 'pending', state_since = ?2, consecutive_failures = 0, flapping_id = NULL, next_check_at = NULL, updated_at = ?2
       WHERE id = ?1 AND paused = 0`,
      id, at,
    ),
    stmt(
      env.DB,
      "UPDATE incidents SET closed_at = MAX(opened_at, ?2), close_reason = 'paused' WHERE monitor_id = ?1 AND closed_at IS NULL RETURNING *",
      id, at,
    ),
  ]);
  const incident = incidents!.results[0];
  if (incident) await announce(env, [closed(incident)], deps);
  return monitorView(env, actor, id, deps);
}

/** Starts afresh: an HTTP monitor is checked in the next run, a callback's schedule counts from now. */
export async function resumeMonitor<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  const row = await findMonitor(env, actor, id, "operate");
  const now = clock(deps);
  await env.DB.batch([
    stmt(env.DB, "UPDATE pauses SET ended_at = MAX(started_at, ?2) WHERE monitor_id = ?1 AND ended_at IS NULL", id, iso(now)),
    stmt(
      env.DB,
      "UPDATE monitors SET paused = 0, state_since = ?2, failures_from = ?2, next_check_at = ?3, updated_at = ?2 WHERE id = ?1 AND paused = 1",
      id, iso(now), startAt(row.type, row, now),
    ),
  ]);
  // Pointed elsewhere while paused, or never looked at.
  if (row.certificate === null) lookSoon(env, row, deps);
  return monitorView(env, actor, id, deps);
}

/** `check` is the HTTP check that ran; null for a certificate monitor, whose reading is in the monitor. */
export interface CheckedNow {
  monitor: Monitor;
  check: Check | null;
}

/**
 * Runs an HTTP check at once, which counts like any other: it can open or close an incident. The
 * certificate, of a certificate monitor or one that watches its host's, is read at the same time.
 */
export async function checkNow<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, CheckedNow>> {
  const row = await findMonitor(env, actor, id, "operate");
  if (row.type === "callback") throw badRequest("A callback monitor waits to be called. There is nothing to check");
  const paused = () => conflict("This monitor is paused. Resume it first");
  if (row.type === "certificate") {
    if (row.paused) throw paused();
    await lookAtCertificate(env, row, deps);
    return (can(actor, row.project_id, "read") ? { monitor: await monitorView(env, actor, id, deps), check: null } : receipt(id)) as Seen<A, CheckedNow>;
  }
  const claimed = await claimOne(env, id, clock(deps));
  if (!claimed) throw paused();
  const [finished] = await Promise.all([
    runCheck(claimed, deps),
    // The check's result must not be lost with it.
    lookAtCertificate(env, row, deps).catch((error: unknown) => console.error("The certificate could not be checked", error)),
  ]);
  const event = await recordResult(env, finished);
  if (event) await announce(env, [event], deps);
  // The result says as much about the monitor as its state does.
  if (!can(actor, row.project_id, "read")) return receipt(id) as Seen<A, CheckedNow>;
  const { ok, status, error, duration_ms, colo } = finished.outcome;
  const checked_at = iso(finished.checkedAt);
  const monitor = (await monitorView(env, actor, id, deps)) as Monitor;
  const deploying = (row.deploying_until ?? "") > checked_at || (row.project_deploying_until ?? "") > checked_at;
  return { monitor, check: { checked_at, ok, status, error, duration_ms, colo, deploying } } as Seen<A, CheckedNow>;
}

/*
 * Deployment mode: checks go on and are recorded, but a failure opens no incident and is not counted,
 * until a set time. It cannot be left on by a deploy that crashed: it ends by itself within the hour.
 */
export const DEPLOY_MINUTES = 10;
export const DEPLOY_MINUTES_MAX = 60;

/** Refused above the cap rather than shortened, so nobody relies on time they do not have. */
const deployUntil = (minutes: unknown, now: number): string =>
  iso(now + integer(minutes ?? DEPLOY_MINUTES, "minutes", 1, DEPLOY_MINUTES_MAX) * MINUTE);

type Scope = "monitor" | "project";

/**
 * Sets when deployment mode ends (`until`; now, to end it) and keeps the record of windows in step.
 * A monitor that failed in it is due again when the last window over it ends, wherever that end has
 * moved to, so one that is still failing is noticed then and not an interval later.
 */
async function setDeployment(env: Env, scope: Scope, id: string, now: number, until: string | null): Promise<void> {
  const at = iso(now);
  const table = `${scope}s`;
  const change = until
    ? [
        stmt(env.DB, `UPDATE ${table} SET deploying_until = ?2 WHERE id = ?1`, id, until),
        stmt(
          env.DB,
          `INSERT INTO deployments (id, ${scope}_id, started_at, ends_at) SELECT ?2, id, ?3, ?4 FROM ${table} WHERE id = ?1`,
          id, newId(), at, until,
        ),
      ]
    : [stmt(env.DB, `UPDATE ${table} SET deploying_until = ?2 WHERE id = ?1 AND deploying_until > ?2`, id, at)];
  await env.DB.batch([
    stmt(env.DB, `UPDATE deployments SET ends_at = ?2 WHERE ${scope}_id = ?1 AND ends_at > ?2`, id, at),
    ...change,
    stmt(
      env.DB,
      `UPDATE monitors AS m SET next_check_at = MIN(m.next_check_at, MAX(?2, COALESCE(m.deploying_until, ''), COALESCE(p.deploying_until, '')))
       FROM projects AS p
       WHERE p.id = m.project_id AND ${scope === "monitor" ? "m.id" : "m.project_id"} = ?1
         AND m.paused = 0 AND m.type = 'http' AND json_extract(m.last_result, '$.unsettled') = 1`,
      id, at,
    ),
  ]);
}

/** Starting again sets a new end, counted from now. */
export async function startMonitorDeployment<A extends Actor>(env: Env, actor: A, id: string, minutes?: unknown, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  await findMonitor(env, actor, id, "operate");
  await setDeployment(env, "monitor", id, clock(deps), deployUntil(minutes, clock(deps)));
  return monitorView(env, actor, id, deps);
}

/** Ends the monitor's own; its project's, if there is one, goes on. */
export async function endMonitorDeployment<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  await findMonitor(env, actor, id, "operate");
  await setDeployment(env, "monitor", id, clock(deps), null);
  return monitorView(env, actor, id, deps);
}

/** Covers every monitor of the project, those added meanwhile included. */
export async function startProjectDeployment(env: Env, actor: Actor, id: string, minutes?: unknown, deps: Deps = {}): Promise<Project> {
  await requireInProject(env, actor, id, "operate");
  await setDeployment(env, "project", id, clock(deps), deployUntil(minutes, clock(deps)));
  return getProject(env, actor, id, deps);
}

/** Ends the project's; a monitor put in deployment mode by itself stays in it. */
export async function endProjectDeployment(env: Env, actor: Actor, id: string, deps: Deps = {}): Promise<Project> {
  require(actor, id, "operate");
  await setDeployment(env, "project", id, clock(deps), null);
  return getProject(env, actor, id, deps);
}
