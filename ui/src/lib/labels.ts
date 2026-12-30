import type { Certificate, Check, CheckError, MonitorType } from "../api/types";

/** Words for the codes the API answers with. */

export const TYPE_LABEL: Record<MonitorType, string> = { http: "HTTP", callback: "Callback", certificate: "Certificate" };

export const TYPE_BLURB: Record<MonitorType, string> = {
  http: "Call a URL on a schedule and check the answer.",
  callback: "Give a job a URL to ping, and hear about it when the job goes quiet.",
  certificate: "Get warned before a TLS certificate expires.",
};

/** The reason phrases people know by sight. Any other status is shown as its number. */
const REASON: Record<number, string> = {
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 301: "Moved Permanently", 302: "Found", 304: "Not Modified",
  307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 410: "Gone", 429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented",
  502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
};

const statusText = (status: number) => (REASON[status] ? `${status} ${REASON[status]}` : `HTTP ${status}`);

const ERROR: Record<Exclude<CheckError, "bad_status">, string> = {
  timeout: "Timed out",
  dns: "DNS lookup failed",
  connect: "Could not connect",
  tls: "TLS handshake failed",
  body_mismatch: "Expected text not found",
  other: "Request failed",
};

/** What came of a check, e.g. "503 Service Unavailable" or "Timed out". */
export function resultText({ ok, status, error }: Pick<Check, "ok" | "status" | "error">): string {
  if (!ok && error !== null && error !== "bad_status") return ERROR[error];
  return status === null ? (ok ? "Passed" : ERROR.other) : statusText(status);
}

const UNREADABLE: Record<NonNullable<Certificate["reason"]>, string> = {
  tls13_only: "The server speaks only TLS 1.3, which hides its certificate",
  timeout: "No certificate in time",
  connect_failed: "Could not connect",
  closed: "The server hung up before its certificate",
  alert: "The server refused the TLS handshake",
  not_tls: "The server does not speak TLS",
  bad_host: "This host cannot be asked for a certificate",
  too_large: "The certificate could not be understood",
  malformed: "The certificate could not be understood",
};

export const unreadableText = (reason: Certificate["reason"]): string => (reason === null ? "It could not be read" : UNREADABLE[reason]);

/** A kind of channel in a sentence. One this list does not know goes by its own name. */
const CHANNEL: Record<string, string> = { email: "email", webpush: "web push" };
export const channelText = (kind: string): string => CHANNEL[kind] ?? kind;
