import type { Env } from "../env";
import { readLimited } from "../lib/body";
import {
  authorizationServer,
  CLIENT_REGISTRATION_TTL,
  isClientApproved,
  isMetadataDocumentClient,
  issuerFor,
  listGrants,
  OAUTH_PATHS,
  oauthAvailable,
  resourceFor,
} from "./oauth";

/*
 * The OAuth endpoints outside Access (OAUTH_PUBLIC_PATHS): metadata, token, registration. They
 * answer without any Access token and read nothing from D1: clients, grants and tokens are in
 * OAUTH_KV, and nothing here can tell an outsider which agents or projects exist.
 */

/** A registration request is a small JSON document; Claude's is well under 1 KiB. */
export const MAX_REGISTRATION_BYTES = 4 * 1024;
/** Token and revocation requests are short forms (a client assertion is the largest part). */
export const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
export const REGISTRATION_LIMITS = {
  /** Registered clients kept at most. Clients that never got a grant are evicted first. */
  maxClients: 50,
  /** New registrations per rolling hour. */
  perHour: 10,
  /** Clients evicted at most in one request, so that cleaning up after a flood never costs much at once. */
  evictAtOnce: 10,
};
/** A client this old without a grant has had its chance to be approved; it may be evicted. */
const EVICT_AFTER_SECONDS = 60 * 60;

function oauthError(status: number, error: string, description: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } },
  );
}

const unavailable = () => oauthError(503, "temporarily_unavailable", "OAuth is not set up on this Finch (no OAUTH_KV binding)");

/** Answers exactly the paths in OAUTH_PUBLIC_PATHS; src/index.ts sends it nothing else. */
export async function oauthEndpoint(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) return unavailable();
  try {
    if (pathname === OAUTH_PATHS.resourceMetadata || pathname === OAUTH_PATHS.resourceMetadataRoot) {
      return protectedResourceMetadata(request, issuer);
    }
    if (request.method === "POST" && !(await withinRate(request, env, pathname))) {
      return oauthError(429, "temporarily_unavailable", "Too many requests; try again in a minute", { "Retry-After": "60" });
    }
    const server = authorizationServer(issuer);
    if (pathname === OAUTH_PATHS.register && request.method === "POST") {
      const limited = await limitRegistration(request, env);
      if (limited instanceof Response) return limited;
      return await server.fetch(limited, env, ctx);
    }
    if (pathname === OAUTH_PATHS.token && request.method === "POST") {
      const checked = await checkTokenRequest(request, env);
      if (checked instanceof Response) return checked;
      return await server.fetch(checked, env, ctx);
    }
    return await server.fetch(request, env, ctx);
  } catch (error) {
    console.error("OAuth endpoint failed", error);
    return oauthError(500, "server_error", "Something went wrong");
  }
}

/*
 * RFC 9728 metadata for /mcp, which the 401 challenge on /mcp points at. Served at the path-inserted
 * URL and, for clients that fall back to it, at the root (MCP 2025-11-25 discovery order). Both
 * name /mcp as the resource: Claude requires the resource to match the MCP URL exactly.
 */
function protectedResourceMetadata(request: Request, issuer: string): Response {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...cors, Allow: "GET, HEAD, OPTIONS" } });
  }
  const body = {
    resource: resourceFor(issuer),
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "Finch",
  };
  const response = Response.json(body, { headers: { ...cors, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  return request.method === "HEAD" ? new Response(null, { headers: response.headers }) : response;
}

const withBody = (request: Request, body: string) => new Request(request.url, { method: request.method, headers: request.headers, body });

/** IPv6 by its /64, which is what one subscriber gets; otherwise one machine has endless addresses. */
function network(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).join(":");
}

/**
 * Whether the rate limit (env.OAUTH_LIMITER, optional) lets a public POST through. Registrations share one
 * allowance: what they use up is shared too. Token requests are counted per caller, so that a flood from
 * one place does not keep the owner's apps from refreshing.
 */
async function withinRate(request: Request, env: Env, pathname: string): Promise<boolean> {
  if (!env.OAUTH_LIMITER) return true;
  const key = pathname === OAUTH_PATHS.register ? "register" : `token:${network(request.headers.get("CF-Connecting-IP") ?? "")}`;
  return (await env.OAUTH_LIMITER.limit({ key: `finch:${key}` })).success;
}

/** A body that could be a registration. The library checks the rest; this is only so that junk costs no KV read. */
function looksLikeRegistration(body: string): boolean {
  try {
    const uris = (JSON.parse(body) as { redirect_uris?: unknown } | null)?.redirect_uris;
    return Array.isArray(uris) && uris.length > 0 && uris.every((uri) => typeof uri === "string" && URL.canParse(uri));
  } catch {
    return false;
  }
}

/** The keys under which the library stores registered clients. */
const CLIENT_KEY = "client:";

/**
 * Dynamic Client Registration is public (RFC 7591), so it is held to a small body, a rate per
 * hour and a cap on stored clients. At the cap, clients older than an hour that never got a grant
 * are evicted, oldest first and a few at a time, so a flood of registrations cannot lock the owner out
 * for good. Clients that metadata documents identify (CIMD) are not stored and do not count.
 *
 * A refusal must stay cheap, however many clients are stored: everything here comes from one KV list.
 * A client's age follows from when its key expires. One in use is renewed now and then and looks new
 * again, which only errs towards refusing. The counts are not a lock: KV lists lag behind writes, and
 * registrations that arrive together do not see each other. The rate limit in front bounds that.
 */
async function limitRegistration(request: Request, env: Env): Promise<Request | Response> {
  const body = await readLimited(request, MAX_REGISTRATION_BYTES);
  if (body === null) return oauthError(413, "invalid_client_metadata", `Client metadata must be under ${MAX_REGISTRATION_BYTES} bytes`);
  if (!looksLikeRegistration(body)) return oauthError(400, "invalid_client_metadata", "Send client metadata as a JSON object with redirect_uris");

  const kv = env.OAUTH_KV!;
  // One page, at most 1,000 keys: more than that is over the cap whatever the rest says.
  const { keys } = await kv.list({ prefix: CLIENT_KEY });
  const clients = keys.map(({ name, expiration = 0 }) => ({ name, registeredAt: expiration - CLIENT_REGISTRATION_TTL }));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const excess = clients.length - REGISTRATION_LIMITS.maxClients + 1;
  const stale = clients.filter((client) => client.registeredAt < nowSeconds - EVICT_AFTER_SECONDS).sort((a, b) => a.registeredAt - b.registeredAt);
  let evicted = 0;
  if (excess > 0 && stale.length) {
    const granted = new Set((await listGrants(env)).map((grant) => CLIENT_KEY + grant.clientId));
    const evictable = stale.filter((client) => !granted.has(client.name)).slice(0, Math.min(excess, REGISTRATION_LIMITS.evictAtOnce));
    // Without a grant there is nothing else of theirs to delete.
    for (const client of evictable) await kv.delete(client.name);
    evicted = evictable.length;
  }
  if (evicted < excess) {
    return oauthError(429, "temporarily_unavailable", "Too many registered clients; try again later", { "Retry-After": "3600" });
  }
  const lastHour = clients.length - stale.length;
  if (lastHour >= REGISTRATION_LIMITS.perHour) {
    return oauthError(429, "temporarily_unavailable", "Too many client registrations; try again later", { "Retry-After": "3600" });
  }
  return withBody(request, body);
}

/** The issuer a client assertion names, read exactly as the library reads it; null when it cannot be read. */
function assertionIssuer(assertion: string): string | null {
  try {
    const payload = atob(assertion.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"));
    // As UTF-8, which drops a byte order mark. JSON.parse alone fails on one, and the library does not.
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(payload, (char) => char.charCodeAt(0))));
    return typeof claims.iss === "string" && claims.iss ? claims.iss : null;
  } catch {
    return null;
  }
}

/**
 * Every client id a token request could be read as naming, once each: form client_id values, the HTTP
 * Basic user, a client assertion's issuer. All are checked, so no combination slips past the gate. Null
 * when it has an assertion that cannot be read: refused, and not left to the library to read differently.
 */
function clientIdsOf(request: Request, form: URLSearchParams): Set<string> | null {
  const ids = new Set(form.getAll("client_id").filter(Boolean));
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (basic) {
    try {
      const user = atob(basic[1]!).split(":")[0] ?? "";
      ids.add(decodeURIComponent(user.replace(/\+/g, " ")));
    } catch {
      // Not valid Basic credentials; the library refuses them.
    }
  }
  for (const assertion of form.getAll("client_assertion").filter(Boolean)) {
    const issuer = assertionIssuer(assertion);
    if (issuer === null) return null;
    ids.add(issuer);
  }
  return ids;
}

/**
 * Token and revocation requests. The body is capped, and a metadata-document client_id (an https
 * URL) must be one the owner approved: otherwise the library would fetch that URL, and anyone
 * could make Finch fetch any URL. The answer is the same invalid_client the library gives for an
 * unknown client.
 */
async function checkTokenRequest(request: Request, env: Env): Promise<Request | Response> {
  const body = await readLimited(request, MAX_TOKEN_REQUEST_BYTES);
  if (body === null) return oauthError(413, "invalid_request", "Request too large");
  // The token endpoint takes forms only (OAuth 2.1; the library refuses anything else too). Refused
  // here as well, so the check below can never be skipped by another body type.
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return oauthError(400, "invalid_request", "Content-Type must be application/x-www-form-urlencoded");
  }
  const refused = () => oauthError(401, "invalid_client", "Client authentication failed");
  const clientIds = clientIdsOf(request, new URLSearchParams(body));
  if (!clientIds) return refused();
  for (const clientId of clientIds) {
    if (isMetadataDocumentClient(clientId) && !(await isClientApproved(env, clientId))) return refused();
  }
  return withBody(request, body);
}
