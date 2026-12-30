import { type Actor, reachableSomewhere, require } from "../auth/actor";
import { describeUnreadable, hostOf } from "../checks/certificate";
import { describeFailure } from "../checks/http";
import type { Env } from "../env";
import { DAY, iso } from "../lib/time";
import { type Certificate, certificateOf, type CertificateState } from "./certificates";
import { all } from "./db";
import { clock, type Deps } from "./deps";
import { uptimeColumns, type UptimeColumns, uptimeOf } from "./history";
import { monitorSelect, type MonitorRow, type MonitorType, storedResult } from "./monitor-rows";
import { type Deployment, deploymentOf, expectedAt, type MonitorState, stateOf } from "./monitors";
import { storedHttp } from "./monitor-fields";
import type { ProjectColor } from "./projects";

/** One dashboard row. */
export interface AttentionItem {
  monitor_id: string;
  /**
   * What the row is about. A monitor whose certificate expiry is known has a row "certificate" under
   * coming up; an HTTP monitor besides its own.
   */
  about: "monitor" | "certificate";
  project: { id: string; name: string; color: ProjectColor };
  name: string;
  type: MonitorType;
  state: MonitorState;
  /** On a row about a certificate: how that is. `state` is the monitor's, which for an HTTP one is another matter. */
  certificate_state: CertificateState | null;
  /** It keeps going down and coming back. */
  flapping: boolean;
  /** On the row of an HTTP monitor: the share of the last 24 hours it was not down, 0 to 1. null: not known yet. */
  uptime_24h: number | null;
  /** Set while in deployment mode, the monitor's own or its project's. */
  deployment: Deployment | null;
  /** The open incident, for "now" rows. */
  incident: { id: string; acknowledged_at: string | null } | null;
  /** One line, e.g. "HTTP 503". */
  detail: string;
  time: string | null;
  /** What `time` is, e.g. "Down since". */
  time_label: string;
}

export interface Attention {
  generated_at: string;
  /** When any of these HTTP monitors was last checked, for "Checked N seconds ago". */
  last_checked_at: string | null;
  now: AttentionItem[];
  coming_up: AttentionItem[];
  /** What would be coming up but is more than 30 days away. */
  later: { count: number; items: AttentionItem[] };
  /** Certificates Finch is asked to watch and cannot: never read, no expiry known. Nothing will warn about them. */
  unreadable: AttentionItem[];
  quiet: AttentionItem[];
  paused: AttentionItem[];
}

export const COMING_UP_DAYS = 30;

type Row = MonitorRow & UptimeColumns & {
  project_name: string;
  project_color: ProjectColor;
  incident_id: string | null;
  incident_opened_at: string | null;
  incident_cause: string | null;
  incident_acknowledged_at: string | null;
};

const QUERY = monitorSelect(
  `, p.name AS project_name, p.color AS project_color, i.id AS incident_id, i.opened_at AS incident_opened_at,
     i.cause AS incident_cause, i.acknowledged_at AS incident_acknowledged_at,
   ${uptimeColumns("?3")}`,
);

const every = (seconds: number): string => {
  for (const [size, unit] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    if (seconds % size === 0) return seconds === size ? `Every ${unit}` : `Every ${seconds / size} ${unit}s`;
  }
  return `Every ${seconds} seconds`;
};

const scheduleOf = (row: Row): string => (row.cron === null ? every(row.interval_seconds!) : `Cron ${row.cron} UTC`);

/** A certificate without a known expiry. */
function certificateDetail(row: Row, certificate: Certificate | null): string {
  const host = hostOf(row.type, row.config);
  if (certificate === null) return `${host}: not checked yet`;
  if (certificate.state === "cloudflare") return `${host}: Cloudflare certificate`;
  return certificate.reason === null ? host : `${host}: ${describeUnreadable(certificate.reason)}`;
}

function quietDetail(row: Row, certificate: Certificate | null): string {
  if (row.type === "callback") return scheduleOf(row);
  if (row.type === "certificate") return certificateDetail(row, certificate);
  const result = storedResult(row);
  if (result.ok === undefined) return "Waiting for its first check";
  if (result.ok) return `HTTP ${result.status} in ${result.duration_ms} ms`;
  const failure = describeFailure({ status: result.status ?? null, error: result.error ?? null });
  return row.consecutive_failures ? `${failure}, failure ${row.consecutive_failures} of ${storedHttp(row).failure_threshold}` : failure;
}

const byTime = (a: AttentionItem, b: AttentionItem) => (a.time! < b.time! ? -1 : a.time! > b.time! ? 1 : 0);

/**
 * Everything the dashboard shows, in the order it deserves attention; one query.
 * - now: every open incident, also in deployment mode (it opened before). Those nobody has
 *   acknowledged come first, then the most recently opened, which is the one not yet seen.
 * - coming_up: what will need someone: certificate expiries that are known, soonest first, within 30
 *   days, those past included. The rest is `later`.
 * - unreadable: by name, certificates that cannot be read and never were. They are not healthy, only
 *   unknown. An HTTP monitor has its own row besides.
 * - quiet: everything else that is running, in deployment mode first, then by name. A callback that is
 *   not late waits here for its next ping (which may be a little past, within its grace).
 * - paused: by name.
 */
export async function getAttention(env: Env, actor: Actor, filter: { project_id?: string } = {}, deps: Deps = {}): Promise<Attention> {
  if (filter.project_id !== undefined) require(actor, filter.project_id, "read");
  const projects = reachableSomewhere(actor, "read");
  const now = clock(deps);
  const rows = await all<Row>(
    env.DB,
    `${QUERY} LEFT JOIN incidents i ON i.monitor_id = m.id AND i.closed_at IS NULL
     WHERE (?1 IS NULL OR m.project_id IN (SELECT value FROM json_each(?1))) AND (?2 IS NULL OR m.project_id = ?2)
     ORDER BY m.name COLLATE NOCASE, m.id`,
    projects && JSON.stringify(projects),
    filter.project_id ?? null,
    iso(now - DAY),
  );
  const at = iso(now);
  const list: Attention = {
    generated_at: at,
    last_checked_at: null,
    now: [],
    coming_up: [],
    later: { count: 0, items: [] },
    unreadable: [],
    quiet: [],
    paused: [],
  };
  const upcoming: AttentionItem[] = [];

  for (const row of rows) {
    if (row.type === "http" && row.last_checked_at !== null && row.last_checked_at > (list.last_checked_at ?? "")) {
      list.last_checked_at = row.last_checked_at;
    }
    const deployment = deploymentOf(row, at);
    const certificate = certificateOf(row, at);
    const item = (detail: string, time: string | null, time_label: string, about: AttentionItem["about"] = "monitor"): AttentionItem => ({
      monitor_id: row.id,
      about,
      project: { id: row.project_id, name: row.project_name, color: row.project_color },
      name: row.name,
      type: row.type,
      state: stateOf(row, at),
      certificate_state: about === "certificate" ? (certificate?.state ?? null) : null,
      flapping: row.flapping_id !== null,
      uptime_24h: row.type === "http" && about === "monitor" ? uptimeOf(row, row, now - DAY, now) : null,
      deployment,
      incident: row.incident_id === null ? null : { id: row.incident_id, acknowledged_at: row.incident_acknowledged_at },
      detail,
      time,
      time_label,
    });

    if (row.paused) {
      list.paused.push(item(row.type === "callback" ? scheduleOf(row) : "Not checked while paused", row.state_since, "Paused since"));
      continue;
    }
    const expiry = certificate?.expires_at;
    if (expiry) {
      const doubt = certificate.reason === null ? "" : `, from an earlier look: ${describeUnreadable(certificate.reason)}`;
      upcoming.push(item(`Certificate${doubt}`, expiry, expiry <= at ? "Expired" : "Expires", "certificate"));
    }
    const unknown = certificate?.state === "unreadable" && !expiry;
    if (unknown) list.unreadable.push(item(certificateDetail(row, certificate), certificate.checked_at, "Last tried", "certificate"));

    if (row.incident_id !== null) {
      list.now.push(item(row.incident_cause!, row.incident_opened_at, row.type === "callback" ? "Late since" : "Down since"));
    } else if (deployment) {
      list.quiet.push(item(quietDetail(row, certificate), deployment.until, "Deploying until"));
    } else if (row.type === "callback") {
      list.quiet.push(item(scheduleOf(row), expectedAt(row), "Expected"));
    } else if (!(row.type === "certificate" && (expiry || unknown))) {
      list.quiet.push(item(quietDetail(row, certificate), row.last_checked_at, "Last checked"));
    }
  }

  const unseen = (item: AttentionItem) => (item.incident!.acknowledged_at === null ? 0 : 1);
  list.now.sort((a, b) => unseen(a) - unseen(b) || byTime(b, a));
  // Stable, so the query's order by name holds within each half.
  list.quiet.sort((a, b) => Number(b.deployment !== null) - Number(a.deployment !== null));
  const horizon = iso(now + COMING_UP_DAYS * DAY);
  upcoming.sort(byTime);
  list.coming_up = upcoming.filter((item) => item.time! <= horizon);
  list.later.items = upcoming.filter((item) => item.time! > horizon);
  list.later.count = list.later.items.length;
  return list;
}
