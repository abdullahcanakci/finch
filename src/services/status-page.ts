import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { cleanLines, cleanText } from "../lib/text";
import { DAY, dayOf, iso, SECOND } from "../lib/time";
import { notFound, sha256Hex } from "../lib/util";
import { certificateOf } from "./certificates";
import { first, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { measureColumns, uptimeColumns, type UptimeColumns } from "./history";
import { type MonitorRow, monitorSelect } from "./monitor-rows";
import { STATUS_INTRO_MAX, STATUS_TITLE_MAX } from "./projects";
import { watchedFrom } from "./rollups";
import { STATUS_BODY_MAX, type StatusStage } from "./status-updates";

/*
 * What a project's public status page says. This is the only place that decides what is published: the
 * page, its JSON and its feed (src/public) render the `StatusPage` made here and read nothing else. So
 * whatever is put into that object is public. It holds no ids, addresses, error texts or authors, and its
 * texts are cleaned but not escaped.
 */

/** `maintenance`: the owner paused it. `no_data`: Finch cannot say, or not yet. */
export type PublicState = "operational" | "degraded" | "down" | "maintenance" | "no_data";
export type OverallState = "operational" | "partial_outage" | "major_outage" | "maintenance" | "no_data";
/** How a day went; `dayLevel` says what each means. */
export type DayLevel = "good" | "minor" | "major" | "none";

export interface PublicDay {
  /** YYYY-MM-DD, UTC. */
  day: string;
  /** 0 to 1, rounded down to 4 decimals, so 1 means no downtime at all. null: no data. */
  uptime: number | null;
  level: DayLevel;
}

export interface PublicService {
  name: string;
  state: PublicState;
  /** Over the days that have data, as in `PublicDay`. */
  uptime_90d: number | null;
  /** 90 of them, oldest first, today last. Empty for a certificate, which has no uptime. */
  days: PublicDay[];
}

export interface PublicIncident {
  /** The same in every answer. Made from the incident's id, which it does not give away. */
  ref: string;
  /** The service's public name. */
  service: string;
  impact: "down" | "degraded";
  opened_at: string;
  closed_at: string | null;
  /** `closed`: it ended without a recovery, because the monitor was paused or changed. */
  status: "open" | "resolved" | "closed";
  /** Newest first. */
  updates: { stage: StatusStage; body: string; at: string }[];
  /** Older updates that are left out. */
  more_updates: number;
}

export interface StatusPage {
  title: string;
  intro: string | null;
  state: OverallState;
  /** The state in words. */
  label: string;
  last_checked_at: string | null;
  services: PublicService[];
  /** Open ones first, then those closed in the last 14 days; each newest first. */
  incidents: PublicIncident[];
  /** Closed incidents of those 14 days that are left out. */
  more_incidents: number;
}

export const PAGE_DAYS = 90;
export const INCIDENT_DAYS = 14;
/** Closed ones, and updates of each incident: a flapping monitor must not make an endless page. */
export const INCIDENTS_MAX = 50;
export const UPDATES_MAX = 20;
/** For a monitor that is shown but was given no public name. Its own name may be an address. */
export const UNNAMED = "Unnamed service";

/** 1% of a whole day, about 14 minutes. */
const MINOR_SECONDS = 864;

/**
 * What the colour of a day means, from its seconds of downtime. good: none. minor: some, up to
 * `MINOR_SECONDS`. major: more. none: it was not watched. Never judged by the part of the day that is
 * over or was watched, so a day's colour does not get better as the day goes on.
 */
export function dayLevel(downtime: number, watched: number): DayLevel {
  if (watched <= 0) return "none";
  if (downtime <= 0) return "good";
  return downtime <= MINOR_SECONDS ? "minor" : "major";
}

/** Rounded down, so that any downtime shows. */
const share = (downtime: number, watched: number): number | null =>
  watched <= 0 ? null : Math.max(0, Math.floor(((watched - downtime) / watched) * 10_000 + 1e-6) / 10_000);

/**
 * A monitor's state in public words. Deployment mode is not mentioned: `state` is then the last real one.
 * - A late callback is `degraded`: a job did not report, which does not mean that something is unreachable.
 * - An expiring certificate still works, so it is `operational`. One past its expiry is `degraded`: browsers
 *   refuse it, but the reading can be a day old and miss a renewal.
 * - A certificate that cannot be read is `operational` for as long as the expiry read before holds.
 */
export function publicState(row: MonitorRow, at: string): PublicState {
  if (row.paused) return "maintenance";
  if (row.type !== "certificate") return ({ up: "operational", down: "down", late: "degraded", pending: "no_data" } as const)[row.state];
  const certificate = certificateOf(row, at);
  switch (certificate?.state) {
    case "valid":
    case "expiring":
    case "cloudflare":
      return "operational";
    case "expired":
      return "degraded";
    default:
      return (certificate?.expires_at ?? "") > at ? "operational" : "no_data";
  }
}

/**
 * The page's one state, from the services shown on it. Those paused or without data do not count, unless
 * there are no others.
 * - major_outage: more than half are down.
 * - partial_outage: any is down or degraded.
 * - operational: none is.
 * - maintenance: nothing else is known, and at least one is paused.
 */
export function overallState(states: PublicState[]): OverallState {
  const known = states.filter((state) => state !== "maintenance" && state !== "no_data");
  if (!known.length) return states.includes("maintenance") ? "maintenance" : "no_data";
  if (known.filter((state) => state === "down").length * 2 > known.length) return "major_outage";
  return known.some((state) => state !== "operational") ? "partial_outage" : "operational";
}

function labelOf(state: OverallState, states: PublicState[]): string {
  if (state === "operational") return states.every((one) => one === "operational") ? "All systems operational" : "All monitored systems operational";
  return { partial_outage: "Partial outage", major_outage: "Major outage", maintenance: "Maintenance", no_data: "No data yet" }[state];
}

interface Rollup {
  monitor_id: string;
  day: string;
  checks: number;
  downtime_seconds: number;
  watched_seconds: number;
}
/** Whether a check counted yesterday and today: 1 or 0. */
type Row = MonitorRow & UptimeColumns & { checked_yesterday: number; checked_today: number };

/** Seconds down and seconds watched in one day; watched 0 for no data. */
interface DayCount {
  downtime: number;
  watched: number;
}
const NO_DATA: DayCount = { downtime: 0, watched: 0 };

type DayRow = Pick<Rollup, "checks" | "downtime_seconds" | "watched_seconds">;

/**
 * What a day counts for. An HTTP monitor without a check had nobody looking, unless an incident was open. A
 * callback is not expected to be called every day, so a day without a ping is a good one.
 */
function counted(row: Row, day: DayRow | undefined): DayCount {
  if (!day || (row.type === "http" && !day.checks && !day.downtime_seconds)) return NO_DATA;
  return { downtime: day.downtime_seconds, watched: day.watched_seconds };
}

/** What the roll-up of a day would say that has none yet, today's up to now. */
function sofar(row: Row, start: number, checks: number, now: number): DayRow | undefined {
  const from = watchedFrom(row);
  if (from === null) return undefined;
  const { downtime, watched } = measureColumns(row, Math.max(start, from), Math.min(now, start + DAY));
  return { checks, downtime_seconds: Math.round(downtime / SECOND), watched_seconds: Math.round(watched / SECOND) };
}

function historyOf(row: Row, rollups: Map<string, Rollup>, now: number): Pick<PublicService, "uptime_90d" | "days"> {
  if (row.type === "certificate") return { uptime_90d: null, days: [] };
  const today = Date.parse(`${dayOf(now)}T00:00:00.000Z`);
  const total = { downtime: 0, watched: 0 };
  const days = Array.from({ length: PAGE_DAYS }, (_, index): PublicDay => {
    const start = today - (PAGE_DAYS - 1 - index) * DAY;
    const day = dayOf(start);
    const rollup = rollups.get(`${row.id} ${day}`);
    // The daily job writes yesterday's in the night. An older day without one stays without data until it does.
    const { downtime, watched } = counted(row, rollup ?? (start >= today - DAY ? sofar(row, start, start === today ? row.checked_today : row.checked_yesterday, now) : undefined));
    total.downtime += downtime;
    total.watched += watched;
    return { day, uptime: share(downtime, watched), level: dayLevel(downtime, watched) };
  });
  return { uptime_90d: share(total.downtime, total.watched), days };
}

interface ProjectText {
  id: string;
  name: string;
  status_title: string | null;
  status_intro: string | null;
}
interface IncidentRow {
  id: string;
  monitor_id: string;
  opened_at: string;
  closed_at: string | null;
  close_reason: string | null;
  total: number;
}
interface UpdateRow {
  incident_id: string;
  stage: StatusStage;
  body: string;
  created_at: string;
  total: number;
}

/** The incidents on the page, of shown monitors only. Bound: ?1 the project, ?2 the oldest end of a closed one. */
const INCIDENTS = `SELECT * FROM (
  SELECT i.id, i.monitor_id, i.opened_at, i.closed_at, i.close_reason,
    ROW_NUMBER() OVER (PARTITION BY i.closed_at IS NULL ORDER BY i.opened_at DESC, i.id) AS n,
    COUNT(*) OVER (PARTITION BY i.closed_at IS NULL) AS total
  FROM incidents i JOIN monitors m ON m.id = i.monitor_id
  WHERE m.project_id = ?1 AND m.is_public = 1 AND (i.closed_at IS NULL OR i.closed_at >= ?2)
) WHERE closed_at IS NULL OR n <= ${INCIDENTS_MAX}`;

/** SQL, over `monitors m`: whether a check that counts was made from the one moment until before the other. */
const CHECKED = (from: string, to: string) =>
  `EXISTS (SELECT 1 FROM checks k WHERE k.monitor_id = m.id AND k.checked_at >= ${from} AND k.checked_at < ${to} AND k.deploying = 0)`;

/** One batch of four statements, however many monitors there are. Each picks the shown monitors itself. */
async function buildPage(env: Env, project: ProjectText, deps: Deps): Promise<StatusPage> {
  const now = clock(deps);
  const at = iso(now);
  const since = iso(now - INCIDENT_DAYS * DAY);
  const yesterday = `${dayOf(now - DAY)}T00:00:00.000Z`;
  const [monitors, rollups, incidents, updates] = (await env.DB.batch([
    stmt(
      env.DB,
      `${monitorSelect(`, ${uptimeColumns("?2")}, ${CHECKED("?2", "?3")} AS checked_yesterday, ${CHECKED("?3", "'9'")} AS checked_today`)} WHERE m.project_id = ?1 AND m.is_public = 1
       ORDER BY m.public_name IS NULL, m.public_name COLLATE NOCASE, m.created_at, m.id`,
      project.id, yesterday, `${dayOf(now)}T00:00:00.000Z`,
    ),
    stmt(
      env.DB,
      `SELECT r.monitor_id, r.day, r.checks, r.downtime_seconds, r.watched_seconds FROM monitors m JOIN daily_rollups r ON r.monitor_id = m.id
       WHERE m.project_id = ?1 AND m.is_public = 1 AND r.day > ?2`,
      project.id, dayOf(now - PAGE_DAYS * DAY),
    ),
    stmt(env.DB, `${INCIDENTS} ORDER BY closed_at IS NOT NULL, opened_at DESC, id`, project.id, since),
    stmt(
      env.DB,
      `SELECT * FROM (
         SELECT u.incident_id, u.stage, u.body, u.created_at,
           ROW_NUMBER() OVER (PARTITION BY u.incident_id ORDER BY u.created_at DESC, u.rowid DESC) AS n,
           COUNT(*) OVER (PARTITION BY u.incident_id) AS total
         FROM incident_updates u WHERE u.incident_id IN (SELECT id FROM (${INCIDENTS}))
       ) WHERE n <= ${UPDATES_MAX} ORDER BY incident_id, n`,
      project.id, since,
    ),
  ])) as [D1Result<Row>, D1Result<Rollup>, D1Result<IncidentRow>, D1Result<UpdateRow>];

  const byDay = new Map(rollups.results.map((rollup) => [`${rollup.monitor_id} ${rollup.day}`, rollup]));
  const shown = new Map<string, { row: Row; service: PublicService }>();
  for (const row of monitors.results) {
    const name = cleanText(row.public_name ?? "", 100) || UNNAMED;
    shown.set(row.id, { row, service: { name, state: publicState(row, at), ...historyOf(row, byDay, now) } });
  }
  const services = [...shown.values()].map(({ service }) => service);
  const states = services.map((service) => service.state);
  const state = overallState(states);

  const written = new Map<string, UpdateRow[]>();
  for (const update of updates.results) written.set(update.incident_id, [...(written.get(update.incident_id) ?? []), update]);
  // A batch is one transaction, so an incident's monitor is among those read.
  const list = incidents.results.flatMap((incident) => ({ incident, ...shown.get(incident.monitor_id)! }));
  const closedTotal = list.find(({ incident }) => incident.closed_at !== null)?.incident.total ?? 0;

  return {
    title: cleanText(project.status_title ?? "", STATUS_TITLE_MAX) || cleanText(project.name, STATUS_TITLE_MAX) || "Status",
    intro: cleanLines(project.status_intro ?? "", STATUS_INTRO_MAX) || null,
    state,
    label: labelOf(state, states),
    last_checked_at: monitors.results.reduce<string | null>((latest, { last_checked_at: one }) => (one !== null && one > (latest ?? "") ? one : latest), null),
    services,
    incidents: await Promise.all(
      list.map(async ({ incident, row, service }): Promise<PublicIncident> => {
        const own = written.get(incident.id) ?? [];
        return {
          ref: (await sha256Hex(`status-page ${incident.id}`)).slice(0, 20),
          service: service.name,
          impact: row.type === "callback" ? "degraded" : "down",
          opened_at: incident.opened_at,
          closed_at: incident.closed_at,
          status: incident.closed_at === null ? "open" : incident.close_reason === "recovered" ? "resolved" : "closed",
          updates: own.map(({ stage, body, created_at }) => ({ stage, body: cleanLines(body, STATUS_BODY_MAX), at: created_at })),
          more_updates: Math.max(0, (own[0]?.total ?? 0) - own.length),
        };
      }),
    ),
    more_incidents: Math.max(0, closedTotal - INCIDENTS_MAX),
  };
}

/** Longer than any slug, so what is cut to it matches none. */
const SLUG_CUT = 100;

/**
 * The page at a slug, for anyone; null when there is none. No actor. One indexed query settles that, the
 * same for an unknown slug, a page that is not public and text that cannot be a slug.
 */
export async function getStatusPage(env: Env, slug: string, deps: Deps = {}): Promise<StatusPage | null> {
  const project = await first<ProjectText>(
    env.DB, "SELECT id, name, status_title, status_intro FROM projects WHERE slug = ? AND status_public = 1", slug.slice(0, SLUG_CUT),
  );
  return project && buildPage(env, project, deps);
}

/** What visitors get, or would if the page were public. For the owner, before making it so. */
export async function previewStatusPage(env: Env, actor: Actor, projectId: string, deps: Deps = {}): Promise<StatusPage> {
  requireOwner(actor);
  const project = await first<ProjectText>(env.DB, "SELECT id, name, status_title, status_intro FROM projects WHERE id = ?", projectId);
  if (!project) throw notFound("Project");
  return buildPage(env, project, deps);
}
