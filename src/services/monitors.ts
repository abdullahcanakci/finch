import { type Actor, can, PERMISSIONS, reachableSomewhere, require } from "../auth/actor";
import { firstExpected } from "../checks/callback";
import type { CheckError } from "../checks/http";
import type { Env } from "../env";
import { flag, type Input, oneOf, onlyFields, optionalText, text } from "../lib/input";
import { iso, SECOND } from "../lib/time";
import { badRequest, conflict, forbidden, newId } from "../lib/util";
import { type Certificate, certificateOf, type CertificateState, lookSoon, sameCertificate } from "./certificates";
import { all, first, run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { uptimeColumns, type UptimeColumns, uptimeOf, uptimeSince } from "./history";
import { announce, closed, type Incident } from "./incidents";
import {
  type CallbackFields,
  callbackFields,
  type CertificateFields,
  certificateFields,
  type HttpFields,
  httpFields,
  storedCallback,
  storedCertificate,
  storedHttp,
  TYPE_FIELDS,
} from "./monitor-fields";
import { findMonitor, MONITOR_SELECT, MONITOR_TYPES, type MonitorRow, type MonitorType, receipt, type Seen, storedResult } from "./monitor-rows";
import { defaultProjectId, requireInProject } from "./projects";
import { RESTART_FIELDS } from "./restart-fields";

/**
 * What a monitor shows. `pending`: nothing known yet. `paused` stands in for whatever it was before.
 * A certificate monitor is `not_checked` until its first look, then `up` while its certificate is
 * valid, or one of the four other states of a `Certificate`.
 */
export type MonitorState = "pending" | "up" | "down" | "late" | "not_checked" | Exclude<CertificateState, "valid"> | "paused";
export const MONITOR_STATES: MonitorState[] = [
  "pending", "up", "down", "late", "not_checked", "expiring", "expired", "unreadable", "cloudflare", "paused",
];

/** Deployment mode in force, the monitor's own or its project's, whichever ends later. */
export interface Deployment {
  until: string;
  scope: "monitor" | "project";
}

export interface LastResult {
  ok: boolean;
  status: number | null;
  error: CheckError | null;
  duration_ms: number | null;
}

interface MonitorBase {
  id: string;
  project_id: string;
  name: string;
  /** The only name a status page may show; null means it has none yet. */
  public_name: string | null;
  /** Shown on the project's status page. */
  is_public: boolean;
  state: MonitorState;
  /** null for a certificate monitor, unless it is paused: its state follows from the dates. */
  state_since: string | null;
  deployment: Deployment | null;
  /** It keeps going down and coming back. It has one alert until it settles. */
  flapping: boolean;
  /** The last check, the last ping of a callback, or the last look at a certificate monitor's certificate. */
  last_checked_at: string | null;
  /** Of a certificate monitor, or an HTTP monitor that also watches its host's. null: none, or not looked at yet. */
  certificate: Certificate | null;
  created_at: string;
  updated_at: string;
}

export type HttpMonitor = MonitorBase & { type: "http" } & HttpFields & {
  consecutive_failures: number;
  next_check_at: string | null;
  last_result: LastResult | null;
};
export type CallbackMonitor = MonitorBase & { type: "callback" } & CallbackFields & {
  /** When the next ping should come, before grace. In the past while late; null while paused. */
  next_expected_at: string | null;
  /** The path to call, /in/<id>. It works for whoever has it, so only those who may manage the monitor see it. */
  ingest_path: string | null;
};
export type CertificateMonitor = MonitorBase & { type: "certificate" } & CertificateFields;
export type Monitor = HttpMonitor | CallbackMonitor | CertificateMonitor;

export function deploymentOf(row: MonitorRow, at: string): Deployment | null {
  const own = row.deploying_until ?? "";
  const project = row.project_deploying_until ?? "";
  const until = own > project ? own : project;
  return until > at ? { until, scope: own > project ? "monitor" : "project" } : null;
}

export function stateOf(row: MonitorRow, at: string): MonitorState {
  if (row.paused) return "paused";
  if (row.type !== "certificate") return row.state;
  const state = certificateOf(row, at)?.state ?? "not_checked";
  return state === "valid" ? "up" : state;
}

/** When a callback's next ping should come: `next_check_at` is that plus grace. */
export const expectedAt = (row: MonitorRow): string | null =>
  row.next_check_at === null ? null : iso(Date.parse(row.next_check_at) - (row.grace_seconds ?? 0) * SECOND);

export function toMonitor(row: MonitorRow, actor: Actor, at: string): Monitor {
  const result = storedResult(row);
  const base: MonitorBase = {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    public_name: row.public_name,
    is_public: row.is_public === 1,
    state: stateOf(row, at),
    state_since: row.type === "certificate" && !row.paused ? null : row.state_since,
    deployment: deploymentOf(row, at),
    flapping: row.flapping_id !== null,
    last_checked_at: row.last_checked_at,
    certificate: certificateOf(row, at),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  switch (row.type) {
    case "http":
      return {
        ...base,
        type: "http",
        ...storedHttp(row),
        consecutive_failures: row.consecutive_failures,
        next_check_at: row.next_check_at,
        last_result:
          result.ok === undefined
            ? null
            : { ok: result.ok, status: result.status ?? null, error: result.error ?? null, duration_ms: result.duration_ms ?? null },
      };
    case "callback":
      return {
        ...base,
        type: "callback",
        ...storedCallback(row),
        next_expected_at: expectedAt(row),
        ingest_path: can(actor, row.project_id, "manage") ? `/in/${row.ingest_id}` : null,
      };
    case "certificate":
      return { ...base, type: "certificate", ...storedCertificate(row) };
  }
}

/**
 * What an operation that has checked its own permission answers: the monitor as it is now, or a
 * receipt when the actor may not read it.
 */
export async function monitorView<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  const [row] = await all<MonitorRow>(env.DB, `${MONITOR_SELECT} WHERE m.id = ?`, id);
  if (!row) throw conflict("This monitor was deleted meanwhile");
  return (can(actor, row.project_id, "read") ? toMonitor(row, actor, iso(clock(deps))) : receipt(id)) as Seen<A, Monitor>;
}

export interface MonitorFilter {
  project_id?: string;
  type?: MonitorType;
  state?: MonitorState;
}

/** By name, from every project the actor may read. */
export async function listMonitors(env: Env, actor: Actor, filter: MonitorFilter = {}, deps: Deps = {}): Promise<Monitor[]> {
  if (filter.project_id !== undefined) require(actor, filter.project_id, "read");
  if (filter.type !== undefined) oneOf(filter.type, MONITOR_TYPES, "type");
  if (filter.state !== undefined) oneOf(filter.state, MONITOR_STATES, "state");
  const projects = reachableSomewhere(actor, "read");
  const rows = await all<MonitorRow>(
    env.DB,
    `${MONITOR_SELECT}
     WHERE (?1 IS NULL OR m.project_id IN (SELECT value FROM json_each(?1)))
       AND (?2 IS NULL OR m.project_id = ?2)
       AND (?3 IS NULL OR m.type = ?3)
     ORDER BY m.name COLLATE NOCASE, m.id`,
    projects && JSON.stringify(projects),
    filter.project_id ?? null,
    filter.type ?? null,
  );
  const at = iso(clock(deps));
  return rows.filter((row) => filter.state === undefined || stateOf(row, at) === filter.state).map((row) => toMonitor(row, actor, at));
}

export interface Check {
  checked_at: string;
  ok: boolean;
  status: number | null;
  error: CheckError | null;
  duration_ms: number | null;
  colo: string | null;
  /** Ran in deployment mode: left out of uptime. */
  deploying: boolean;
}

export type MonitorDetail = Monitor & {
  /** The latest 50, newest first. HTTP monitors only; empty for the others. */
  checks: Check[];
  /** When the latest 50 pings came, newest first. Callback monitors only. */
  pings: string[];
  /** The latest 20, newest first. */
  incidents: Incident[];
  /** The share of the last 30 days, or of its life, that it was not down or late: 0 to 1. null: nothing known yet, or a certificate. */
  uptime_30d: number | null;
  /** Callback monitors only: the pings of the last 30 days, and how often one was late. null for the others. */
  pings_30d: { received: number; missed: number } | null;
};

export async function getMonitor(env: Env, actor: Actor, id: string, deps: Deps = {}): Promise<MonitorDetail> {
  const row = await findMonitor(env, actor, id, "read");
  const now = clock(deps);
  const since = uptimeSince(now);
  const [checks, pings, incidents, uptime, counts] = (await env.DB.batch([
    stmt(env.DB, "SELECT * FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC, id DESC LIMIT 50", id),
    stmt(env.DB, "SELECT received_at FROM pings WHERE monitor_id = ? ORDER BY received_at DESC, id DESC LIMIT 50", id),
    stmt(env.DB, "SELECT * FROM incidents WHERE monitor_id = ? ORDER BY opened_at DESC, rowid DESC LIMIT 20", id),
    stmt(env.DB, `SELECT ${uptimeColumns("?2")} FROM monitors m WHERE m.id = ?1`, id, iso(since)),
    stmt(
      env.DB,
      `SELECT (SELECT COUNT(*) FROM pings WHERE monitor_id = ?1 AND received_at >= ?2) AS received,
         (SELECT COUNT(*) FROM incidents WHERE monitor_id = ?1 AND opened_at >= ?2) AS missed`,
      id, iso(since),
    ),
  ])) as [
    D1Result<{ checked_at: string; ok: number; status_code: number | null; error: CheckError | null; duration_ms: number | null; colo: string | null; deploying: number }>,
    D1Result<{ received_at: string }>,
    D1Result<Incident>,
    D1Result<UptimeColumns>,
    D1Result<{ received: number; missed: number }>,
  ];
  const spans = uptime.results[0];
  return {
    ...toMonitor(row, actor, iso(now)),
    checks: checks.results.map(({ checked_at, ok, status_code, error, duration_ms, colo, deploying }) => ({
      checked_at, ok: ok === 1, status: status_code, error, duration_ms, colo, deploying: deploying === 1,
    })),
    pings: pings.results.map((ping) => ping.received_at),
    incidents: incidents.results,
    uptime_30d: row.type === "certificate" || !spans ? null : uptimeOf(row, spans, since, now),
    pings_30d: row.type === "callback" ? counts.results[0]! : null,
  };
}

const COMMON_FIELDS = ["project_id", "type", "name", "public_name", "is_public"];

/** 192 random bits as 32 URL-safe characters. */
const newIngestId = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_");

/** The columns a type's fields are stored in. */
interface Stored {
  config: string;
  interval_seconds: number | null;
  cron: string | null;
  grace_seconds: number | null;
}

function toStored(type: MonitorType, input: Input, now: number, current?: MonitorRow): Stored {
  const none = { config: "{}", interval_seconds: null, cron: null, grace_seconds: null };
  switch (type) {
    case "http": {
      const { interval_seconds, ...config } = httpFields(input, current && storedHttp(current));
      return { ...none, config: JSON.stringify(config), interval_seconds };
    }
    case "callback":
      return { ...none, ...callbackFields(input, now, current && storedCallback(current)) };
    case "certificate":
      return { ...none, config: JSON.stringify(certificateFields(input, current && storedCertificate(current))) };
  }
}

/**
 * `next_check_at` for a monitor that starts counting now: an HTTP monitor is due at once, a callback
 * counts as late once its first expected time and grace have passed, a certificate is never due.
 */
export function startAt(type: MonitorType, stored: Stored, now: number): string | null {
  if (type === "http") return iso(now);
  if (type === "callback") return iso(firstExpected(stored, now) + stored.grace_seconds! * SECOND);
  return null;
}

/** As `monitorView`, with the ingest path of a callback: making one is no use without it. */
async function madeCallback<A extends Actor>(env: Env, actor: A, id: string, ingestId: string | null, deps: Deps): Promise<Seen<A, Monitor>> {
  const view = await monitorView(env, actor, id, deps);
  return "ok" in view && ingestId !== null ? { ...view, ingest_path: `/in/${ingestId}` } : view;
}

/**
 * How many monitors a project may have for an agent to add one, whoever made them. All projects share the
 * scheduler's lanes. The owner is not held to it.
 */
export const AGENT_MONITORS_PER_PROJECT = 100;
/** Bound: the project's id and the limit, null for none. Part of the statement that adds, so a burst cannot pass it. */
const hasRoom = (project: string, limit: string) => `(${limit} IS NULL OR (SELECT COUNT(*) FROM monitors WHERE project_id = ${project}) < ${limit})`;
const limitFor = (actor: Actor): number | null => (actor.kind === "owner" ? null : AGENT_MONITORS_PER_PROJECT);
const projectFull = () => conflict(`This project has ${AGENT_MONITORS_PER_PROJECT} monitors or more, the most an agent may add up to. Delete some, or ask the owner to add it`);

/**
 * What is shown needs a name for visitors: its own may be an address, and is never shown. Asked only when a
 * request sets either field, so a monitor stored without one can still be changed otherwise; the page then
 * says "Unnamed service".
 */
function requirePublicName(isPublic: boolean, publicName: string | null): void {
  if (isPublic && publicName === null) throw badRequest("The public name is required for a monitor shown on the status page: its own name is never shown there");
}

/** Without a project_id it goes into the default project. */
export async function createMonitor<A extends Actor>(env: Env, actor: A, input: Input, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  const type = oneOf(input.type, MONITOR_TYPES, "The type");
  onlyFields(input, [...COMMON_FIELDS, ...TYPE_FIELDS[type]], `A monitor of type ${type}`);
  const now = clock(deps);
  const name = text(input.name, "The name", 100);
  const publicName = optionalText(input.public_name, "The public name", 100);
  const isPublic = input.is_public === undefined ? false : flag(input.is_public, "is_public");
  requirePublicName(isPublic, publicName);
  const stored = toStored(type, input, now);

  let projectId: string;
  if (input.project_id === undefined || input.project_id === null) {
    // Before the default project is looked up, which can create it.
    reachableSomewhere(actor, "manage");
    projectId = await defaultProjectId(env, deps);
  } else {
    projectId = text(input.project_id, "project_id", 100);
  }
  await requireInProject(env, actor, projectId, "manage");

  const id = newId();
  const ingestId = type === "callback" ? newIngestId() : null;
  const { meta } = await run(
    env.DB,
    `INSERT INTO monitors (id, project_id, type, name, config, interval_seconds, cron, grace_seconds, ingest_id, public_name, is_public, state_since, failures_from, next_check_at, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13, ?12, ?12 WHERE ${hasRoom("?2", "?14")}`,
    id, projectId, type, name, stored.config, stored.interval_seconds, stored.cron, stored.grace_seconds,
    ingestId, publicName, Number(isPublic), iso(now), startAt(type, stored, now), limitFor(actor),
  );
  if (!meta.changes) throw projectFull();
  lookSoon(env, { id, type, config: stored.config }, deps);
  return madeCallback(env, actor, id, ingestId, deps);
}

/** A monitor's settings, of whatever type. */
const fieldsOf = (row: MonitorRow): Record<string, unknown> => ({ ...{ http: storedHttp, callback: storedCallback, certificate: storedCertificate }[row.type](row) });

/** Whether an edit makes this a different thing to watch, so what is known about the old one no longer applies. */
function watchesSomethingElse(row: MonitorRow, stored: Stored): boolean {
  const [before, after] = [fieldsOf(row), fieldsOf({ ...row, ...stored })];
  return RESTART_FIELDS[row.type].some((field) => before[field] !== after[field]);
}

/**
 * Changes only the fields given; the type is fixed. A new URL, host or callback schedule starts the
 * monitor afresh and closes an open incident; what is known of a certificate is forgotten when it is
 * another host's or no longer watched. Any other HTTP setting leaves its state alone and is
 * tried out in the next run. Another grace moves a callback's deadline by the difference, and the next run
 * finds out whether it is late by that: it may open an incident, or close the one there is. An edit made meanwhile by someone else is a conflict (409), not silently
 * undone.
 *
 * Moving to another project needs manage in both, and no permission in the new one that the agent lacks
 * in the old: the monitor takes its settings, checks and incidents along, and moving it would otherwise be
 * a way to read or operate what the owner withheld.
 */
export async function updateMonitor<A extends Actor>(env: Env, actor: A, id: string, input: Input, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  const row = await findMonitor(env, actor, id, "manage");
  if (input.type !== undefined && input.type !== row.type) throw badRequest("The type of a monitor cannot be changed. Create another one");
  onlyFields(input, [...COMMON_FIELDS, ...TYPE_FIELDS[row.type]], `A monitor of type ${row.type}`);
  const now = clock(deps);
  const at = iso(now);
  const stored = toStored(row.type, input, now, row);
  const name = input.name === undefined ? row.name : text(input.name, "The name", 100);
  const publicName = input.public_name === undefined ? row.public_name : optionalText(input.public_name, "The public name", 100);
  const isPublic = input.is_public === undefined ? row.is_public : Number(flag(input.is_public, "is_public"));
  if (input.is_public !== undefined || input.public_name !== undefined) requirePublicName(isPublic === 1, publicName);
  const projectId = input.project_id === undefined ? row.project_id : text(input.project_id, "project_id", 100);
  const moved = projectId !== row.project_id;
  if (moved) {
    await requireInProject(env, actor, projectId, "manage");
    const gained = PERMISSIONS.filter((permission) => can(actor, projectId, permission) && !can(actor, row.project_id, permission));
    if (gained.length) throw forbidden(`Moving this monitor would give this agent permissions over it that it lacks where the monitor is now (${gained.join(", ")})`);
  }
  const limit = moved ? limitFor(actor) : null;

  const restarted = watchesSomethingElse(row, stored);
  const retried = row.type === "http" && (stored.config !== row.config || stored.interval_seconds !== row.interval_seconds);
  const regraced = stored.grace_seconds !== row.grace_seconds;
  const forget = sameCertificate(row.type, row.config, stored.config) ? "" : ", certificate = NULL, certificate_expires_at = NULL";
  // While paused there is no next check, and resuming starts it afresh anyway.
  const changes = restarted
    ? `, last_result = NULL, flapping_id = NULL, consecutive_failures = 0, failures_from = ?10, state = 'pending',
       state_since = CASE WHEN paused = 0 THEN ?10 ELSE state_since END, next_check_at = CASE WHEN paused = 0 THEN ?12 END`
    : retried
      ? ", next_check_at = CASE WHEN paused = 0 THEN ?12 END"
      : regraced
        ? ", next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', next_check_at, ?12)"
        : "";
  // For a grace, the difference and not a time: a ping may have moved the deadline since it was read.
  const nextCheck = restarted ? startAt(row.type, stored, now) : retried ? at : regraced ? `${stored.grace_seconds! - row.grace_seconds!} seconds` : null;
  // Every edit moves updated_at on, even two in one millisecond, so a stale one always shows.
  const version = iso(Math.max(now, Date.parse(row.updated_at) + 1));
  // Both statements are for the version read above. The incident goes first, before that changes.
  const [incidents, updated] = await env.DB.batch<Incident>([
    stmt(
      env.DB,
      `UPDATE incidents SET closed_at = MAX(opened_at, ?2), close_reason = 'changed'
       WHERE monitor_id = ?1 AND closed_at IS NULL AND ?4 AND EXISTS (SELECT 1 FROM monitors WHERE id = ?1 AND updated_at = ?3) AND ${hasRoom("?5", "?6")} RETURNING *`,
      id, at, row.updated_at, Number(restarted), projectId, limit,
    ),
    stmt(
      env.DB,
      `UPDATE monitors SET project_id = ?2, name = ?3, public_name = ?4, is_public = ?5, config = ?6,
         interval_seconds = ?7, cron = ?8, grace_seconds = ?9, updated_at = ?13${changes}${forget}
       WHERE id = ?1 AND updated_at = ?11 AND ${hasRoom("?2", "?14")} RETURNING id`,
      id, projectId, name, publicName, isPublic, stored.config, stored.interval_seconds, stored.cron, stored.grace_seconds, at, row.updated_at, nextCheck, version, limit,
    ),
  ]);
  if (!updated!.results.length) {
    const current = await first<{ updated_at: string }>(env.DB, "SELECT updated_at FROM monitors WHERE id = ?", id);
    if (limit !== null && current?.updated_at === row.updated_at) throw projectFull();
    throw conflict("This monitor was changed meanwhile. Look at it again and repeat the change");
  }
  const incident = incidents!.results[0];
  if (incident) await announce(env, [closed(incident)], deps);
  if (forget && !row.paused) lookSoon(env, { id, type: row.type, config: stored.config }, deps);
  return monitorView(env, actor, id, deps);
}

/** Its checks, pings, incidents and roll-ups go with it, and its ingest URL stops recording. */
export async function deleteMonitor(env: Env, actor: Actor, id: string): Promise<void> {
  await findMonitor(env, actor, id, "manage");
  await run(env.DB, "DELETE FROM monitors WHERE id = ?", id);
}

/** A new ingest URL. The old one stops recording at once, though it goes on answering 200 like any other. */
export async function rotateIngest<A extends Actor>(env: Env, actor: A, id: string, deps: Deps = {}): Promise<Seen<A, Monitor>> {
  const row = await findMonitor(env, actor, id, "manage");
  if (row.type !== "callback") throw badRequest("Only a callback monitor has an ingest URL");
  const ingestId = newIngestId();
  await run(env.DB, "UPDATE monitors SET ingest_id = ?2, updated_at = ?3 WHERE id = ?1", id, ingestId, iso(clock(deps)));
  return madeCallback(env, actor, id, ingestId, deps);
}
