import { type CertificateReading, certificateTarget, checkCertificate } from "../checks/certificate";
import type { Env } from "../env";
import { DAY, iso, MINUTE } from "../lib/time";
import type { TlsFailure } from "../lib/tls/errors";
import { all, first, run } from "./db";
import { clock, type Deps } from "./deps";
import type { MonitorRow } from "./monitor-rows";
import { DEFAULT_RULES } from "./rules";

/** `monitors.certificate`. The expiry has its own column, because it outlives a reading that fails. */
export interface StoredCertificate {
  state: CertificateReading["state"];
  checked_at: string;
  /** Why it could not be read. */
  reason?: TlsFailure;
  /** Set while Cloudflare seems to answer for a host whose certificate was read before: since when. */
  cloudflare_since?: string;
  /** The rest is of the last certificate read, and this is when. */
  read_at?: string;
  starts_at?: string;
  issuer?: string | null;
  names?: string[];
}

export type CertificateState = "valid" | "expiring" | "expired" | "unreadable" | "cloudflare";

/** What is known about the certificate a monitor watches. */
export interface Certificate {
  /**
   * `expiring`: inside the first warning step. `cloudflare`: Cloudflare's own, which it renews; there is
   * no expiry to know, and nothing to do. `unreadable` says nothing about the certificate, only that
   * Finch could not look; an expiry from before is still there, and still warned about. Without one,
   * nothing is being watched.
   */
  state: CertificateState;
  /** The last look, whatever came of it. */
  checked_at: string;
  /** When what follows was read. */
  read_at: string | null;
  starts_at: string | null;
  expires_at: string | null;
  issuer: string | null;
  names: string[];
  /** Why it is unreadable. */
  reason: TlsFailure | null;
}

/** null until it has been looked at, or when the monitor watches none. */
export function certificateOf(row: MonitorRow, at: string): Certificate | null {
  if (row.certificate === null) return null;
  const { state, checked_at, reason, read_at, starts_at, issuer, names } = JSON.parse(row.certificate) as StoredCertificate;
  const expires_at = row.certificate_expires_at;
  const known = { checked_at, read_at: read_at ?? null, starts_at: starts_at ?? null, expires_at, issuer: issuer ?? null, names: names ?? [], reason: reason ?? null };
  if (state !== "read") return { state, ...known };
  const own = (JSON.parse(row.config) as { warning_days?: number[] | null }).warning_days;
  const days = own ?? (row.certificate_days === null ? DEFAULT_RULES.certificate_days : (JSON.parse(row.certificate_days) as number[]));
  const left = Date.parse(expires_at!) - Date.parse(at);
  // As in `certificateAlerts`: a step longer than half its lifetime does not count.
  const half = starts_at === undefined ? Infinity : (Date.parse(expires_at!) - Date.parse(starts_at)) / 2 / DAY;
  return { state: left <= 0 ? "expired" : left <= Math.max(0, ...days.filter((day) => day <= half)) * DAY ? "expiring" : "valid", ...known };
}

/** Whether two configurations look at the same certificate, so what is known of it still holds. */
export function sameCertificate(type: string, before: string, after: string): boolean {
  const [a, b] = [certificateTarget(type, before), certificateTarget(type, after)];
  return a !== null && b !== null && a.host === b.host && a.port === b.port;
}

type Watched = Pick<MonitorRow, "id" | "type" | "config">;

/**
 * How long Cloudflare must seem to answer for a host, in every look, before a known expiry is given up.
 * The signs can mislead for the length of an outage, and giving it up ends the warnings. So a site that
 * moves to Cloudflare is quiet from the next daily look on.
 */
export const CLOUDFLARE_AFTER = DAY / 2;

/** What to store after a look, given what was known. */
function learned(reading: CertificateReading, checked_at: string, known: StoredCertificate | null, expiry: string | null): { stored: StoredCertificate; expiry: string | null } {
  if (reading.state === "read") {
    const { starts_at, issuer, names } = reading;
    return { stored: { state: "read", checked_at, read_at: checked_at, starts_at, issuer, names }, expiry: reading.expires_at };
  }
  // The certificate did not change because Finch could not see it.
  const kept = known === null ? {} : { read_at: known.read_at, starts_at: known.starts_at, issuer: known.issuer, names: known.names };
  if (reading.state === "unreadable") return { stored: { state: "unreadable", checked_at, reason: reading.reason, ...kept }, expiry };
  const since = known?.cloudflare_since ?? checked_at;
  if (expiry !== null && Date.parse(checked_at) - Date.parse(since) < CLOUDFLARE_AFTER) {
    return { stored: { state: "unreadable", checked_at, reason: "connect_failed", cloudflare_since: since, ...kept }, expiry };
  }
  return { stored: { state: "cloudflare", checked_at }, expiry: null };
}

/**
 * Looks at the certificate of one monitor and stores what it found. Not if the monitor was paused or
 * pointed elsewhere meanwhile, nor if another look was stored first.
 */
export async function lookAtCertificate(env: Env, monitor: Watched, deps: Deps = {}): Promise<void> {
  const target = certificateTarget(monitor.type, monitor.config);
  if (target === null) return;
  const checked_at = iso(clock(deps));
  const reading = await checkCertificate(target, { open: deps.openSocket, fetcher: deps.fetcher });
  const before = await first<Pick<MonitorRow, "certificate" | "certificate_expires_at">>(
    env.DB, "SELECT certificate, certificate_expires_at FROM monitors WHERE id = ?", monitor.id,
  );
  if (!before) return;
  const known = before.certificate === null ? null : (JSON.parse(before.certificate) as StoredCertificate);
  const { stored, expiry } = learned(reading, checked_at, known, before.certificate_expires_at);
  const { host, url } = JSON.parse(monitor.config) as { host?: string; url?: string };
  await run(
    env.DB,
    `UPDATE monitors SET certificate = ?2, certificate_expires_at = ?3,
       last_checked_at = CASE WHEN type = 'certificate' THEN ?4 ELSE last_checked_at END
     WHERE id = ?1 AND paused = 0 AND json_extract(config, '$.host') IS ?5 AND json_extract(config, '$.url') IS ?6
       AND COALESCE(json_extract(config, '$.watch_certificate'), 1) AND certificate IS ?7 AND COALESCE(json_extract(certificate, '$.checked_at'), '') <= ?4`,
    monitor.id, JSON.stringify(stored), expiry, checked_at, host ?? null, url ?? null, before.certificate,
  );
}

/**
 * The first look at a certificate that is new to Finch, after the caller has its answer. A caller that
 * cannot put work off (`deps.defer`) leaves it to the daily job: a slow host must not hold it up.
 */
export function lookSoon(env: Env, monitor: Watched, deps: Deps): void {
  if (certificateTarget(monitor.type, monitor.config) === null) return;
  deps.defer?.(lookAtCertificate(env, monitor, deps).catch((error: unknown) => console.error("A certificate could not be checked", error)));
}

/** Each lane has at most one socket and then one request open; a Worker may have 6. */
const LANES = 6;
/** A run starts no look after this. */
const BUDGET = 5 * MINUTE;

/** Every certificate that is watched, once a day. Those not seen for longest first, so a run cut short misses none for good. */
export async function checkCertificates(env: Env, deps: Deps = {}): Promise<void> {
  const started = clock(deps);
  const due = await all<Watched>(
    env.DB,
    `SELECT id, type, config FROM monitors
     WHERE paused = 0 AND (type = 'certificate' OR (type = 'http' AND json_extract(config, '$.watch_certificate')))
     ORDER BY COALESCE(json_extract(certificate, '$.checked_at'), ''), id`,
  );
  const lane = async () => {
    while (clock(deps) - started < (deps.budgetMs ?? BUDGET)) {
      const monitor = due.shift();
      if (!monitor) return;
      try {
        await lookAtCertificate(env, monitor, deps);
      } catch (error) {
        console.error("A certificate could not be checked", error);
      }
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  if (due.length) console.warn(`Certificates: ${due.length} left for the next run`);
}
