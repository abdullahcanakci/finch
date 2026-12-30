import { connect } from "cloudflare:sockets";
import { cleanText } from "../lib/text";
import { SECOND } from "../lib/time";
import type { TlsFailure } from "../lib/tls/errors";
import { type Duplex, readCertificate } from "../lib/tls/read-certificate";
import { USER_AGENT } from "./http";

/** What one look at a host's certificate found. */
export type CertificateReading =
  | { state: "read"; starts_at: string; expires_at: string; issuer: string | null; names: string[] }
  | { state: "unreadable"; reason: TlsFailure }
  /** The host is on Cloudflare, which Workers cannot open a socket to. Cloudflare renews that certificate itself. */
  | { state: "cloudflare" };

export type SocketOpener = (address: { hostname: string; port: number }) => Duplex;

/** Plain TCP: the TLS client is Finch's own, because the runtime's does not show the certificate. */
const openSocket: SocketOpener = (address) => connect(address, { secureTransport: "off", allowHalfOpen: false }) as unknown as Duplex;

export const CERTIFICATE_TIMEOUT = 10 * SECOND;
/** Names kept of a certificate. Some carry hundreds. */
const MAX_NAMES = 100;

/** Where to look: a certificate monitor's host, or that of an HTTP monitor's URL. */
export interface CertificateTarget {
  host: string;
  port: number;
}

/** null for a monitor with no certificate to watch. */
export function certificateTarget(type: string, config: string): CertificateTarget | null {
  const { host, url, watch_certificate } = JSON.parse(config) as { host?: string; url?: string; watch_certificate?: boolean };
  if (type === "certificate") return { host: host!, port: 443 };
  if (type !== "http" || !watch_certificate) return null;
  const { hostname, port } = new URL(url!);
  return { host: hostname, port: port === "" ? 443 : Number(port) };
}

/** The host for people, with its port when that is not the usual one. */
export function hostOf(type: string, config: string): string {
  const target = certificateTarget(type, config);
  return target === null ? "" : target.port === 443 ? target.host : `${target.host}:${target.port}`;
}

/** Cloudflare's own errors about an origin. A Worker's fetch also gets them for a dead host that is not on Cloudflare. */
const aboutOrigin = (status: number) => status >= 520 && status <= 530;

/** An IPv4 address, or an IPv6 one as a URL writes it. No host name ends in a number. */
export const isAddress = (host: string): boolean => host.startsWith("[") || /(^|\.)\d+$/.test(host);

/**
 * Whether Cloudflare answers for this host. Only a clear yes counts: both headers, on an answer that is
 * the site's own. Not for an address, which a Worker may not fetch: that refusal could be Cloudflare's too.
 */
async function onCloudflare({ host, port }: CertificateTarget, fetcher: typeof fetch, timeoutMs: number): Promise<boolean> {
  if (isAddress(host)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
      controller.abort();
    }, timeoutMs);
  });
  const ask = async () => {
    try {
      const response = await fetcher(`https://${host}${port === 443 ? "" : `:${port}`}/`, {
        method: "HEAD", redirect: "manual", signal: controller.signal, cache: "no-store", headers: { "User-Agent": USER_AGENT },
      });
      response.body?.cancel().catch(() => {});
      return response.headers.get("Server")?.toLowerCase() === "cloudflare" && response.headers.has("CF-Ray") && !aboutOrigin(response.status);
    } catch {
      return false;
    }
  };
  try {
    return await Promise.race([ask(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CertificateCheckOptions {
  open?: SocketOpener;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Reads the certificate a host presents. Never throws. A connection that fails says nothing by itself:
 * the host may be down, or on Cloudflare, whose addresses Workers sockets are not allowed to reach. It is
 * taken for the second only when an ordinary request to the same host is answered by Cloudflare.
 */
export async function checkCertificate(
  target: CertificateTarget,
  { open = openSocket, fetcher = fetch, timeoutMs = CERTIFICATE_TIMEOUT }: CertificateCheckOptions = {},
): Promise<CertificateReading> {
  const result = await readCertificate(open, target.host, { port: target.port, timeoutMs });
  if (result.ok) {
    const { commonName, organization } = result.issuer;
    const issuer = cleanText(commonName ?? organization ?? "", 200) || null;
    return { state: "read", starts_at: result.notBefore, expires_at: result.notAfter, issuer, names: result.names.slice(0, MAX_NAMES).map((name) => cleanText(name, 253)) };
  }
  if (result.reason === "connect_failed" && (await onCloudflare(target, fetcher, timeoutMs))) return { state: "cloudflare" };
  return { state: "unreadable", reason: result.reason };
}

export function describeUnreadable(reason: TlsFailure): string {
  switch (reason) {
    case "tls13_only": return "The server speaks only TLS 1.3, which hides its certificate";
    case "timeout": return "No certificate in time";
    case "connect_failed": return "Could not connect";
    case "closed": return "The server hung up before its certificate";
    case "alert": return "The server refused the TLS handshake";
    case "not_tls": return "The server does not speak TLS";
    case "bad_host": return "This host cannot be asked for a certificate";
    case "too_large":
    case "malformed": return "The certificate could not be understood";
  }
}
