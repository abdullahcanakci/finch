import { hostOf } from "../checks/certificate";
import { cleanText } from "../lib/text";
import { DAY, durationText, MINUTE, utcText } from "../lib/time";
import type { AlertEvent } from "./alerts";
import type { StoredCertificate } from "./certificates";
import type { MonitorType } from "./monitor-rows";

/** One alert, ready for any channel, which only formats it. */
export interface Alert {
  event: AlertEvent;
  /** One line. */
  title: string;
  /** One paragraph. */
  body: string;
  monitor: string;
  project: string;
  /** What happened, in a few words: "HTTP 503". */
  what: string;
  /** Since when; for a certificate, when it expires. */
  since: string;
  /** Where the panel shows it, under /admin/. */
  path: string;
  /** The same for every alert about one thing, so a newer one can take the place of an older one. */
  tag: string;
  /** Something is broken now. */
  urgent: boolean;
}

/** From when on it is not news that something is down, only that it still is. */
const STILL = 5 * MINUTE;

/** What an alert is made from: its alert_log row with the monitor, project and incident it is about. */
export interface AlertSource {
  event: AlertEvent;
  step: number;
  subject: string;
  monitor_id: string;
  monitor_name: string;
  monitor_type: MonitorType;
  monitor_config: string;
  project_name: string;
  opened_at: string | null;
  closed_at: string | null;
  cause: string | null;
  certificate: string | null;
  /** The monitor has another incident open now. */
  down_again: number;
  /** Of `flapping` and `settled`: how often it went down, since when, and when it last came back. */
  flaps: number | null;
  flaps_since: string | null;
  last_closed_at: string | null;
}

/**
 * The words of an alert. Of the monitor it tells the names, what happened and when, and for a
 * certificate its host; never the ingest id, and not the URL either, whose query may hold a token.
 */
export function buildAlert(source: AlertSource, now: number): Alert {
  const monitor = cleanText(source.monitor_name, 100);
  const project = cleanText(source.project_name, 80);
  const path = `/admin/monitors/${source.monitor_id}`;
  const common = { event: source.event, monitor, project, path };
  if (source.event === "certificate" || source.event === "expired") {
    const expiresAt = source.subject;
    const left = Date.parse(expiresAt) - now;
    const days = Math.round(left / DAY);
    const expired = left <= 0;
    const what = expired ? "Certificate expired" : left <= DAY ? "Certificate expires within a day" : `Certificate expires in ${days} day${days === 1 ? "" : "s"}`;
    const { state, issuer, read_at } = JSON.parse(source.certificate ?? "{}") as Partial<StoredCertificate>;
    const by = issuer ? `, issued by ${cleanText(issuer, 100)},` : "";
    const read = read_at ? ` Finch last read it on ${utcText(read_at)}.` : "";
    // Then the expiry is from an earlier reading.
    const doubt = state === "unreadable" ? " It could not read it the last time it tried, so it may have been renewed since." : "";
    return {
      ...common,
      title: `${what}: ${monitor}`,
      body: `The certificate of ${hostOf(source.monitor_type, source.monitor_config)} (${project})${by} ${expired ? "expired" : "expires"} on ${utcText(expiresAt)}.${read}${doubt}`,
      what,
      since: expiresAt,
      tag: `certificate:${source.monitor_id}`,
      urgent: left <= DAY,
    };
  }
  const since = source.opened_at!;
  const what = cleanText(source.cause!, 200);
  const incident = { ...common, what, since, tag: `incident:${source.subject}` };
  const [bad, good] = source.monitor_type === "callback" ? ["late", "on time"] : ["down", "up"];
  if (source.event === "flapping" || source.event === "settled") {
    const often = `${source.flaps} times since ${utcText(source.flaps_since!)}`;
    return source.event === "flapping"
      ? {
          ...incident,
          title: `Flapping: ${monitor}`,
          body: `${monitor} (${project}) keeps going ${bad} and coming back: ${often}. The last cause: ${what}. There will be one more alert, when it settles.`,
          urgent: true,
        }
      : {
          ...incident,
          title: `Settled: ${monitor}`,
          body: `${monitor} (${project}) is ${good} and has been since ${utcText(source.last_closed_at!)}. Before that it was ${bad} ${often}.`,
          urgent: false,
        };
  }
  if (source.event === "recovered") {
    const lasted = durationText(Date.parse(source.closed_at!) - Date.parse(since));
    const times = `from ${utcText(since)} to ${utcText(source.closed_at!)}`;
    // Sent late: it is not up now, and the open incident has its own alerts.
    if (source.down_again) {
      return {
        ...incident,
        title: `Was ${bad}: ${monitor}`,
        body: `${monitor} (${project}) was ${bad} ${times}, for ${lasted}: ${what}. It has gone ${bad} again since.`,
        urgent: false,
      };
    }
    return {
      ...incident,
      title: `Recovered: ${monitor}`,
      body: `${monitor} (${project}) is ${good} again after ${lasted}. It was ${bad} ${times}: ${what}.`,
      urgent: false,
    };
  }
  // Also a first alert that was held back: by flapping, a deployment or its channel.
  const lasted = now - Date.parse(since);
  const still = source.step > 0 || lasted >= STILL;
  const lasting = still ? `, for ${durationText(lasted)} now` : "";
  return {
    ...incident,
    title: `${still ? `Still ${bad}` : bad === "late" ? "Late" : "Down"}: ${monitor}`,
    body: `${monitor} (${project}) has been ${bad} since ${utcText(since)}${lasting}: ${what}.`,
    urgent: true,
  };
}
