import { version } from "../../package.json";
import { parseStatuses, statusMatches } from "../lib/status-codes";
import { SECOND } from "../lib/time";

/** What an HTTP monitor stores in `monitors.config`. */
export interface HttpConfig {
  url: string;
  method: "GET" | "HEAD" | "POST";
  /** Statuses that count as up, e.g. "200-299, 401". */
  expected_status: string;
  /** Text the body must contain; null when the status is enough. */
  body_contains: string | null;
  timeout_seconds: number;
  /** Consecutive failures that open an incident. */
  failure_threshold: number;
  /** Also watch the certificate of the URL's host (checks/certificate.ts). */
  watch_certificate: boolean;
}

export type CheckError = "timeout" | "dns" | "connect" | "tls" | "bad_status" | "body_mismatch" | "other";

export interface CheckOutcome {
  ok: boolean;
  /** The HTTP status, when there was an answer. */
  status: number | null;
  error: CheckError | null;
  duration_ms: number;
  /** The Cloudflare location that ran the check. Known only for a check started by a request. */
  colo: string | null;
}

export const USER_AGENT = `Finch/${version} (uptime monitor)`;
export const MAX_REDIRECTS = 5;
/** `body_contains` is looked for in this much of the body, and no more is read. */
export const MAX_BODY_BYTES = 1024 * 1024;

const REDIRECTS = [301, 302, 303, 307, 308];

/**
 * The runtime does not document its error messages, so this goes by the words seen in them
 * (docs/cloudflare-notes.md, "HTTP checks"). What it does not recognise is "other", never a guess.
 */
export function errorKind(error: unknown): CheckError {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  if (/\bdns\b|lookup address/i.test(message)) return "dns";
  if (/\b(tls|ssl|certificate)\b/i.test(message)) return "tls";
  if (/\bconnect(ion|ed)?\b|refused|unreachable/i.test(message)) return "connect";
  return "other";
}

const dispose = (response: Response) => void response.body?.cancel().catch(() => {});

/** Where a redirect leads, or null when it is not one Finch follows. */
function redirectTarget(response: Response, from: string): string | null {
  const location = response.headers.get("Location");
  if (!REDIRECTS.includes(response.status) || !location) return null;
  try {
    const url = new URL(location, from);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Follows up to MAX_REDIRECTS redirects, by hand because the runtime's own limit cannot be set. It
 * stops at the first answer with an expected status, so a monitor can expect a 301 itself. A redirect
 * past the limit, or to something that is not plain http(s), is the final answer and is judged by
 * its status.
 */
async function request(config: HttpConfig, expected: (status: number) => boolean, signal: AbortSignal, fetcher: typeof fetch): Promise<Response> {
  let { url, method }: { url: string; method: string } = config;
  for (let hops = 0; ; hops++) {
    const response = await fetcher(url, { method, redirect: "manual", signal, cache: "no-store", headers: { "User-Agent": USER_AGENT } });
    const target = redirectTarget(response, url);
    if (expected(response.status) || target === null || hops === MAX_REDIRECTS) return response;
    dispose(response);
    // As browsers do: a POST turns into a GET, except on the two statuses that forbid it.
    if (method === "POST" && response.status !== 307 && response.status !== 308) method = "GET";
    url = target;
  }
}

/** Reads the body only until the text turns up, or up to MAX_BODY_BYTES. */
async function bodyContains(response: Response, wanted: string): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  let left = MAX_BODY_BYTES;
  try {
    while (left > 0) {
      const { done, value } = await reader.read();
      if (done) return false;
      // Keep just enough of what came before for a match that spans two chunks.
      seen = seen.slice(-wanted.length) + decoder.decode(value.subarray(0, left), { stream: true });
      if (seen.includes(wanted)) return true;
      left -= value.byteLength;
    }
    return false;
  } finally {
    reader.cancel().catch(() => {});
  }
}

export interface CheckOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  colo?: string | null;
}

/** Runs one check. Never throws: whatever goes wrong is the result. One timeout covers every redirect and the body. */
export async function checkHttp(config: HttpConfig, { fetcher = fetch, now = Date.now, colo = null }: CheckOptions = {}): Promise<CheckOutcome> {
  const started = now();
  const outcome = (error: CheckError | null, status: number | null = null): CheckOutcome => ({
    ok: error === null,
    status,
    error,
    duration_ms: Math.max(0, now() - started),
    colo,
  });

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Raced as well as signalled, so a check ends on time even if something ignores the signal.
  const timeout = new Promise<CheckOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve(outcome("timeout"));
      controller.abort();
    }, config.timeout_seconds * SECOND);
  });

  const check = async (): Promise<CheckOutcome> => {
    try {
      const ranges = parseStatuses(config.expected_status) ?? [];
      const expected = (status: number) => statusMatches(ranges, status);
      const response = await request(config, expected, controller.signal, fetcher);
      if (!expected(response.status)) {
        dispose(response);
        return outcome("bad_status", response.status);
      }
      if (config.body_contains !== null && !(await bodyContains(response, config.body_contains))) {
        return outcome("body_mismatch", response.status);
      }
      if (config.body_contains === null) dispose(response);
      return outcome(null, response.status);
    } catch (error) {
      return outcome(errorKind(error));
    }
  };

  try {
    return await Promise.race([check(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A failed check in a few words, for an incident's cause and the attention list. */
export function describeFailure(result: { status: number | null; error: CheckError | null }): string {
  switch (result.error) {
    case "bad_status": return `HTTP ${result.status}`;
    case "timeout": return "Timed out";
    case "dns": return "DNS lookup failed";
    case "connect": return "Could not connect";
    case "tls": return "TLS handshake failed";
    case "body_mismatch": return "Expected text not found";
    default: return "Request failed";
  }
}
