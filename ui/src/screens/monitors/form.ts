import type { CreateMonitorRequest, Monitor, MonitorType, UpdateMonitorRequest } from "../../api/types";
import { ApiRequestError } from "../../api/client";
// The one value of the backend's the panel uses. The file imports nothing, so no server code comes along.
import { RESTART_FIELDS } from "../../../../src/services/restart-fields";

/** What the form holds, for every type at once, so that switching the type back and forth loses nothing. */
export interface FormState {
  type: MonitorType;
  /** "" until the projects are known, on New. */
  project_id: string;
  name: string;
  is_public: boolean;
  public_name: string;

  url: string;
  method: string;
  http_interval: number;
  expected_status: string;
  body_contains: string;
  watch_certificate: boolean;
  timeout_seconds: number;
  failure_threshold: number;

  schedule: "interval" | "cron";
  /** Seconds; null while what was typed is no number. */
  callback_interval: number | null;
  cron: string;
  grace_seconds: number | null;

  host: string;
  /** "" follows the alert rules, "custom" is `custom_days`, anything else is the list itself. */
  warning_days: string;
  custom_days: string;
}

export type Field = keyof FormState;
export type Errors = Partial<Record<Field, string>>;

export const WARNING_PRESETS = ["14,7,1", "30,14,7"];

export const emptyForm = (type: MonitorType, project_id: string): FormState => ({
  type, project_id, name: "", is_public: false, public_name: "",
  url: "https://", method: "GET", http_interval: 60, expected_status: "200-299", body_contains: "", watch_certificate: true, timeout_seconds: 10, failure_threshold: 2,
  schedule: "interval", callback_interval: 86_400, cron: "", grace_seconds: 1800,
  host: "", warning_days: "", custom_days: "",
});

export function formOf(monitor: Monitor): FormState {
  const form: FormState = { ...emptyForm(monitor.type, monitor.project_id), name: monitor.name, is_public: monitor.is_public, public_name: monitor.public_name ?? "" };
  if (monitor.type === "http") {
    const { url, method, expected_status, watch_certificate, timeout_seconds, failure_threshold } = monitor;
    return { ...form, url, method, expected_status, watch_certificate, timeout_seconds, failure_threshold, http_interval: monitor.interval_seconds, body_contains: monitor.body_contains ?? "" };
  }
  if (monitor.type === "callback") {
    const { cron, interval_seconds, grace_seconds } = monitor;
    return { ...form, grace_seconds, schedule: cron === null ? "interval" : "cron", cron: cron ?? "", callback_interval: interval_seconds ?? form.callback_interval };
  }
  const days = monitor.warning_days?.join(",") ?? "";
  const known = days === "" || WARNING_PRESETS.includes(days);
  return { ...form, host: monitor.host, warning_days: known ? days : "custom", custom_days: known ? "" : days.replaceAll(",", ", ") };
}

export const isHttps = (url: string): boolean => /^https:\/\//i.test(url.trim());

function warningDays({ warning_days, custom_days }: FormState): number[] | null {
  if (warning_days === "") return null;
  return (warning_days === "custom" ? custom_days : warning_days).split(/[\s,]+/).filter(Boolean).map(Number);
}

/** Everything the API takes for this type. */
export function requestOf(form: FormState): CreateMonitorRequest {
  const common = {
    name: form.name.trim(),
    ...(form.project_id === "" ? {} : { project_id: form.project_id }),
    is_public: form.is_public,
    public_name: form.public_name.trim() || null,
  };
  switch (form.type) {
    case "http":
      return {
        ...common,
        type: "http",
        url: form.url.trim(),
        method: form.method as "GET",
        interval_seconds: form.http_interval,
        expected_status: form.expected_status.trim(),
        // A HEAD answer has no body to look in.
        body_contains: form.method === "HEAD" ? null : form.body_contains.trim() || null,
        watch_certificate: form.watch_certificate && isHttps(form.url),
        timeout_seconds: form.timeout_seconds,
        failure_threshold: form.failure_threshold,
      };
    case "callback":
      // One of the two: the API replaces the other.
      return {
        ...common,
        type: "callback",
        grace_seconds: form.grace_seconds!,
        ...(form.schedule === "cron" ? { cron: form.cron.trim() } : { interval_seconds: form.callback_interval! }),
      };
    case "certificate":
      return { ...common, type: "certificate", host: form.host.trim(), warning_days: warningDays(form) };
  }
}

/** Only what differs from what was loaded, so that an edit does not undo somebody else's of another field. */
export function changesOf(before: FormState, after: FormState): UpdateMonitorRequest {
  const old = new Map<string, unknown>(Object.entries(requestOf(before)));
  return Object.fromEntries(Object.entries(requestOf(after)).filter(([key, value]) => JSON.stringify(old.get(key)) !== JSON.stringify(value)));
}

/** Whether saving starts the monitor afresh: by the service's own list. */
export const restarts = (changes: UpdateMonitorRequest, type: MonitorType): boolean => RESTART_FIELDS[type].some((field) => field in changes);

const YEAR = 366 * 86_400;
const WEEK = 7 * 86_400;

/** What need not go to the server to be known wrong. The server checks everything again, and more. */
export function validate(form: FormState): Errors {
  const errors: Errors = {};
  if (!form.name.trim()) errors.name = "Give it a name";
  if (form.is_public && !form.public_name.trim()) errors.public_name = "The status page shows this name, never the one above";
  if (form.type === "http") {
    if (!/^https?:\/\/./i.test(form.url.trim())) errors.url = "The URL starts with https:// or http://";
    if (!form.expected_status.trim()) errors.expected_status = "A code or a range, e.g. 200-299";
  }
  if (form.type === "callback") {
    const { callback_interval: interval, grace_seconds: grace } = form;
    if (form.schedule === "cron" ? !form.cron.trim() : false) errors.cron = "Give a cron expression, e.g. 0 2 * * *";
    if (form.schedule === "interval" && (interval === null || interval < 60 || interval > YEAR)) errors.callback_interval = "From 1 minute to 366 days, in whole numbers";
    if (grace === null || grace > WEEK) errors.grace_seconds = "Up to 7 days, in whole numbers";
  }
  if (form.type === "certificate") {
    if (!form.host.trim()) errors.host = "Give a host name, e.g. www.site.example";
    const days = warningDays(form);
    if (days && (days.length === 0 || days.length > 10 || days.some((day) => !Number.isInteger(day) || day < 1 || day > 90))) errors.custom_days = "Up to 10 whole numbers from 1 to 90, e.g. 21, 7, 1";
  }
  return errors;
}

/** The API says what is wrong in a sentence, not which field it is about; the sentence begins with that. */
const ABOUT: [RegExp, Field][] = [
  [/^The name\b/, "name"],
  [/^The public name\b/, "public_name"],
  [/^(The URL\b|Not a URL\b)/, "url"],
  [/^(Expected status\b|The expected status\b)/, "expected_status"],
  [/^(The text to look for\b|A HEAD request\b)/, "body_contains"],
  [/^Only an https:/, "watch_certificate"],
  [/^(A cron expression\b|The cron expression\b|This cron expression\b|.*\bis not a valid (minute|hour|day of month|month|weekday|day of week)\b)/, "cron"],
  [/^grace_seconds\b/, "grace_seconds"],
  [/^The host\b/, "host"],
  [/^(warning_days\b|Each of warning_days\b)/, "custom_days"],
];

/** A refused form: the error under its field when the API's sentence names one, else for the top of the form. */
export function serverErrors(error: unknown, type: MonitorType): Errors | null {
  if (!(error instanceof ApiRequestError) || error.status !== 400) return null;
  if (/^A certificate is watched by host name\b/.test(error.message)) return { [type === "http" ? "watch_certificate" : "host"]: error.message };
  if (/^interval_seconds\b/.test(error.message)) return type === "callback" ? { callback_interval: error.message } : null;
  const field = ABOUT.find(([pattern]) => pattern.test(error.message))?.[1];
  return field === undefined ? null : { [field]: error.message };
}
