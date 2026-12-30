import type { CallbackMonitor, Certificate, HttpMonitor, Incident, Monitor, MonitorDetail } from "../../api/types";
import { DAY, every, fullDate, longSpan, time } from "../../lib/format";
import { unreadableText } from "../../lib/labels";

export const openIncident = (monitor: MonitorDetail): Incident | undefined => monitor.incidents.find((incident) => incident.closed_at === null);

const PATH_SHOWN = 32;

/** Enough to tell one from another. The whole URL is on the Edit page. */
function pathOf(url: string): string {
  const { pathname, search } = new URL(url);
  const path = pathname + search;
  return path.length > PATH_SHOWN ? `${path.slice(0, PATH_SHOWN - 1)}…` : path;
}

export const scheduleText = (monitor: CallbackMonitor): string =>
  monitor.cron === null ? every(monitor.interval_seconds!) : `by cron, ${monitor.cron} UTC`;

export const requestText = (monitor: HttpMonitor): string => `${monitor.method} ${pathOf(monitor.url)} ${every(monitor.interval_seconds)}`;

/** Whole days left, or since. */
export const daysLeft = (expires: string, now: number): number => Math.floor((Date.parse(expires) - now) / DAY);

export function certificateSentence(certificate: Certificate | null, now: number): string {
  if (certificate === null) return "The certificate has not been checked yet.";
  if (certificate.state === "cloudflare") return "Cloudflare certificate. Cloudflare renews it, so there is nothing to watch.";
  const { expires_at } = certificate;
  if (expires_at === null) return "The certificate could not be read, so its expiry is not known.";
  const left = Date.parse(expires_at) - now;
  const sentence = left <= 0 ? `Expired ${longSpan(left)} ago.` : `Expires in ${longSpan(left)}.`;
  return certificate.state === "unreadable" ? `${sentence} It could not be read at the last look.` : sentence;
}

/** Why it could not be read, for people. */
export const unreadableDetail = (certificate: Certificate): string => unreadableText(certificate.reason);

/** The line under the title: how it is, and what it does. */
export function stateSentence(monitor: Monitor, now: number): string {
  const plan =
    monitor.type === "http" ? `${requestText(monitor)}.` : monitor.type === "callback" ? `Expected ${scheduleText(monitor)}.` : "Checked once a day.";
  const spent = monitor.state_since === null ? "" : longSpan(now - Date.parse(monitor.state_since));
  if (monitor.state === "paused") return `Paused ${spent === "" ? "" : `for ${spent}`}`.trim() + `. ${plan}`;
  const deploying = monitor.deployment ? `Deploying until ${time(monitor.deployment.until)}. ` : "";
  const state =
    monitor.type === "certificate"
      ? certificateSentence(monitor.certificate, now)
      : monitor.state === "down"
        ? `Down for ${spent}.`
        : monitor.state === "late"
          ? `Late by ${spent}.`
          : monitor.state === "up"
            ? `Up for ${spent}.`
            : monitor.type === "callback"
              ? "Waiting for its first ping."
              : "Waiting for its first check.";
  return `${deploying}${state} ${plan}`;
}

export const lifetimeDays = ({ starts_at, expires_at }: Certificate): number | null =>
  starts_at === null || expires_at === null ? null : Math.round((Date.parse(expires_at) - Date.parse(starts_at)) / DAY);

export const validity = (certificate: Certificate): string => (certificate.expires_at === null ? "Expiry not known" : `Valid to ${fullDate(certificate.expires_at)}`);
