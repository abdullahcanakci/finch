import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { type Actor, requireOwner } from "../auth/actor";
import {
  authorizationServer,
  isMetadataDocumentClient,
  issuerFor,
  markClientApproved,
  OAUTH_PATHS,
  OAUTH_SCOPE,
  OAUTH_USER,
  type OAuthGrantData,
  oauthAvailable,
} from "../auth/oauth";
import type { Env } from "../env";
import { cleanText } from "../lib/text";
import { AppError } from "../lib/util";
import { type AgentView, agentForClient, checkConnection, type ConnectionInput, saveOAuthAgent } from "./agents";

/*
 * Connecting a Claude app: the owner's side of the OAuth authorization request. The app sends the
 * owner's browser to /admin/oauth/authorize (behind Access), whose page (src/connect-page.ts) calls
 * these. The pending request stays server-side, in the provider's consent transaction: the page holds a
 * one-time handle that works only in the browser that opened it (a __Host- cookie binds it), for ten
 * minutes.
 */

/** Longest client name shown or stored. A client can call itself anything; this is display text. */
const CLIENT_NAME_MAX = 80;
/** Longest authorization request, as a query string. A real one is under 1,000 characters. */
export const QUERY_MAX = 8192;

/** What the approval page shows. Every string about the client comes from the client: display it as text only. */
export interface ConnectRequest {
  /** Sent back with the decision. One use, this browser only, ten minutes. */
  handle: string;
  client: {
    /** Self-asserted unless `verified_domain` is set. Capped, one line. */
    name: string;
    /** For a client identified by a metadata document URL: the domain serving it. */
    verified_domain: string | null;
    /** Where the authorization (and so the tokens) will go. Show it prominently. */
    redirect_host: string;
    /** The redirect goes to a program on this computer, which any local process could be. */
    redirect_is_loopback: boolean;
  };
  /** The live agent this client already has, when it authorizes again; the page starts from its permissions. */
  agent: AgentView | null;
}

/** The browser goes here next: back to the app, with a code or with access_denied. */
export interface ConnectDecision {
  redirect_to: string;
}

export interface WithCookies<T> {
  body: T;
  /** Set-Cookie headers for the response: the consent binding cookie, set or cleared. */
  cookies: string[];
}

function requireOAuth(env: Env, request: Request): string {
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) throw new AppError(503, "oauth_unavailable", "Connecting apps is not set up on this Finch (it needs the OAUTH_KV binding)");
  return issuer;
}

const clientName = (name: string) => cleanText(name, CLIENT_NAME_MAX) || "Unnamed app";

/** OAuth validation failures, as the page can show them. With `redirect_to`, the app can be told as well. */
function oauthFailure(error: unknown): never {
  if (error instanceof AuthorizationError) {
    // A redirect only when the library validated the client and its exact redirect URI.
    const details = error.redirectTo ? ({ redirect_to: error.redirectTo } satisfies ConnectDecision) : undefined;
    throw new AppError(400, "oauth_request_invalid", error.description || "This connection request is not valid", details);
  }
  if (error instanceof CimdFetchError) {
    throw new AppError(400, "oauth_client_unverifiable", "The app's metadata document could not be fetched or is not valid, so Finch cannot tell who is asking");
  }
  throw error;
}

/**
 * Opens an approval: validates the authorization request in the request's query string (client, exact
 * redirect URI, PKCE S256, resource) and starts a consent transaction.
 */
export async function beginConnect(env: Env, actor: Actor, request: Request): Promise<WithCookies<ConnectRequest>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  const { search } = new URL(request.url);
  if (search.length > QUERY_MAX) throw new AppError(400, "oauth_request_invalid", "This connection request is too long");
  const oauth = authorizationServer(issuer).getOAuthApi(env);
  try {
    // A GET, whatever this request is: the page is opened afresh after a form that needs correcting.
    const authRequest = await oauth.parseAuthRequest(new Request(`${issuer}${OAUTH_PATHS.authorize}${search}`));
    const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
    const consent = await oauth.beginConsent(authRequest);
    return {
      body: {
        handle: consent.handle,
        client: {
          name: clientName(details.clientName),
          verified_domain: details.clientDomain ?? null,
          redirect_host: cleanText(details.redirectHost, 253),
          redirect_is_loopback: details.redirectIsLoopback,
        },
        agent: await agentForClient(env, actor, authRequest.clientId),
      },
      cookies: consent.headers.getSetCookie(),
    };
  } catch (error) {
    oauthFailure(error);
  }
}

/**
 * The owner approved. Checks the name and permissions before using the handle (a mistake can be fixed),
 * consumes it, saves the agent with exactly those permissions, and completes the authorization: the
 * grant's props carry only the agent id, so what the token can do is read from the agent on every request.
 */
export async function approveConnect(env: Env, actor: Actor, request: Request, handle: string, input: ConnectionInput): Promise<WithCookies<ConnectDecision>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  await checkConnection(env, actor, input);
  const oauth = authorizationServer(issuer).getOAuthApi(env);
  let approved;
  let details;
  try {
    approved = await oauth.approveConsent(request, handle);
    details = await oauth.describeConsent(approved.request);
  } catch (error) {
    oauthFailure(error);
  }
  const { clientId } = approved.request;
  const client = { id: clientId, name: clientName(details.clientName), redirectHost: cleanText(details.redirectHost, 253) };
  const data: OAuthGrantData = { agentId: await saveOAuthAgent(env, actor, client, input) };
  if (isMetadataDocumentClient(clientId)) await markClientApproved(env, clientId);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // from storage, never from the page
    userId: OAUTH_USER,
    metadata: data,
    scope: [OAUTH_SCOPE],
    props: data,
  });
  return { body: { redirect_to: redirectTo }, cookies: approved.headers.getSetCookie() };
}

/** The owner declined: the app gets access_denied (with its state and our issuer), and nothing is saved. */
export async function denyConnect(env: Env, actor: Actor, request: Request, handle: string): Promise<WithCookies<ConnectDecision>> {
  requireOwner(actor);
  const issuer = requireOAuth(env, request);
  try {
    const denied = await authorizationServer(issuer).getOAuthApi(env).denyConsent(request, handle);
    return { body: { redirect_to: denied.redirectTo }, cookies: denied.headers.getSetCookie() };
  } catch (error) {
    oauthFailure(error);
  }
}
