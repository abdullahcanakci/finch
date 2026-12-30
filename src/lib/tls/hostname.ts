import { TlsError } from "./errors";

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * The hostname in the form used on the wire: lower case, punycode, no trailing dot. `serverName` is
 * null for an IPv4 address, which SNI must not carry (RFC 6066). IPv6 literals are refused.
 */
export function parseHostname(input: string): { hostname: string; serverName: string | null } {
  const bad = () => new TlsError("bad_host", "Not a hostname");
  // Checked first because the URL parser would quietly drop a path, a port or a user name.
  if (/[\s/\\?#@:%[\]]/.test(input)) throw bad();
  let hostname: string;
  try {
    hostname = new URL(`https://${input}`).hostname.replace(/\.$/, "");
  } catch {
    throw bad();
  }
  if (hostname.length > 253 || !hostname.split(".").every((label) => LABEL.test(label))) throw bad();
  return { hostname, serverName: IPV4.test(hostname) ? null : hostname };
}
