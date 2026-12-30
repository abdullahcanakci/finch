import { isAddress } from "../checks/certificate";
import type { HttpConfig } from "../checks/http";
import type { Schedule } from "../checks/callback";
import { CronError, nextOccurrence, parseCron } from "../lib/cron";
import { dayList, flag, type Input, integer, oneOf, optionalText, text } from "../lib/input";
import { formatStatuses, parseStatuses } from "../lib/status-codes";
import { DAY, SECOND } from "../lib/time";
import { badRequest } from "../lib/util";
import { certificateConfig, type CertificateConfig, httpConfig, type MonitorRow, type MonitorType } from "./monitor-rows";

/*
 * What each type of monitor can be set to. The same fields come in on create and update and go out
 * on a Monitor. On update, a field that is not given keeps its value.
 */

export const HTTP_INTERVALS = [60, 300, 900, 3600] as const;
const METHODS = ["GET", "HEAD", "POST"] as const;
const YEAR_SECONDS = (366 * DAY) / SECOND;
const WEEK_SECONDS = (7 * DAY) / SECOND;

export interface HttpFields extends HttpConfig {
  /** Between checks: 60, 300, 900 or 3600. */
  interval_seconds: number;
}

/** Exactly one of `interval_seconds` and `cron` is set. */
export interface CallbackFields extends Schedule {
  /** How long past the expected time a ping may still come. */
  grace_seconds: number;
}

export type CertificateFields = CertificateConfig;

export const TYPE_FIELDS: Record<MonitorType, readonly string[]> = {
  http: ["url", "method", "interval_seconds", "expected_status", "body_contains", "timeout_seconds", "failure_threshold", "watch_certificate"],
  callback: ["interval_seconds", "cron", "grace_seconds"],
  certificate: ["host", "warning_days"],
};

const HTTP_DEFAULTS = {
  method: "GET",
  interval_seconds: 60,
  expected_status: "200-299",
  body_contains: null,
  timeout_seconds: 10,
  failure_threshold: 2,
  watch_certificate: false,
} satisfies Omit<HttpFields, "url">;

function url(value: unknown): string {
  const given = text(value, "The URL", 2000);
  let parsed: URL;
  try {
    parsed = new URL(given);
  } catch {
    throw badRequest("Not a URL. It looks like https://www.site.example/health");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw badRequest("The URL starts with http:// or https://");
  // Stored in the clear and shown to every reader, so a password does not belong in it.
  if (parsed.username || parsed.password) throw badRequest("The URL cannot carry a user name or password");
  parsed.hash = "";
  return parsed.href;
}

function statuses(value: unknown): string {
  const ranges = parseStatuses(text(value, "The expected status", 100));
  if (!ranges) throw badRequest('Expected status is a list of codes or ranges, e.g. "200-299" or "200, 204, 301"');
  return formatStatuses(ranges);
}

export function httpFields(input: Input, current?: HttpFields): HttpFields {
  const base = { url: undefined, ...HTTP_DEFAULTS, ...current };
  const given = <K extends keyof HttpFields>(key: K): unknown => (input[key] === undefined ? base[key] : input[key]);
  const fields: HttpFields = {
    url: url(given("url")),
    method: oneOf(given("method"), METHODS, "The method"),
    interval_seconds: oneOf(given("interval_seconds"), HTTP_INTERVALS, "interval_seconds"),
    expected_status: statuses(given("expected_status")),
    body_contains: optionalText(given("body_contains"), "The text to look for", 500),
    timeout_seconds: integer(given("timeout_seconds"), "timeout_seconds", 1, 30),
    failure_threshold: integer(given("failure_threshold"), "failure_threshold", 1, 10),
    watch_certificate: flag(given("watch_certificate"), "watch_certificate"),
  };
  if (fields.method === "HEAD" && fields.body_contains !== null) throw badRequest("A HEAD request has no body to look for text in");
  if (fields.watch_certificate && !fields.url.startsWith("https:")) throw badRequest("Only an https:// URL has a certificate to watch");
  if (fields.watch_certificate && isAddress(new URL(fields.url).hostname)) throw badRequest("A certificate is watched by host name, not by IP address");
  return fields;
}

function cronField(value: unknown, now: number): string {
  const expression = text(value, "The cron expression", 200).replace(/\s+/g, " ");
  try {
    if (nextOccurrence(parseCron(expression), now) === null) throw new CronError("This cron expression names a date that never comes");
  } catch (error) {
    throw error instanceof CronError ? badRequest(error.message) : error;
  }
  return expression;
}

export function callbackFields(input: Input, now: number, current?: CallbackFields): CallbackFields {
  const given = (key: "interval_seconds" | "cron") => (input[key] === undefined || input[key] === "" ? null : input[key]);
  const grace_seconds = integer(input.grace_seconds ?? current?.grace_seconds ?? 300, "grace_seconds", 0, WEEK_SECONDS);
  let [interval, cron] = [given("interval_seconds"), given("cron")];
  if (interval !== null && cron !== null) throw badRequest("A schedule is either interval_seconds or cron, not both");
  if (interval === null && cron === null) {
    if (!current) throw badRequest("A callback monitor needs a schedule: interval_seconds or cron");
    [interval, cron] = [current.interval_seconds, current.cron];
  }
  return {
    interval_seconds: interval === null ? null : integer(interval, "interval_seconds", 60, YEAR_SECONDS),
    cron: cron === null ? null : cronField(cron, now),
    grace_seconds,
  };
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function certificateFields(input: Input, current?: CertificateFields): CertificateFields {
  const host = text(input.host ?? current?.host, "The host", 253).toLowerCase();
  if (!HOST.test(host)) throw badRequest("The host is a bare host name, e.g. www.site.example");
  if (isAddress(host)) throw badRequest("A certificate is watched by host name, not by IP address");
  const days = input.warning_days === undefined ? (current?.warning_days ?? null) : input.warning_days;
  return { host, warning_days: days === null ? null : dayList(days, "warning_days") };
}

/** The fields of a stored monitor. */
export const storedHttp = (row: MonitorRow): HttpFields => ({ ...httpConfig(row), interval_seconds: row.interval_seconds! });
export const storedCallback = (row: MonitorRow): CallbackFields => ({
  interval_seconds: row.interval_seconds,
  cron: row.cron,
  grace_seconds: row.grace_seconds!,
});
export const storedCertificate = certificateConfig;
