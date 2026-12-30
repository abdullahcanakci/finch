import type { Env } from "../env";
import type { Actor } from "./actor";
import { actorFromKey, actorFromOAuthAgent, KEY_PREFIX } from "./keys";
import { authorizationServer, issuerFor, type OAuthGrantData, oauthAvailable, resourceFor } from "./oauth";

/** What the Authorization header says. */
export type BearerResult =
  | { actor: Actor }
  /** No bearer credential at all. */
  | { actor: null; presented: false }
  /** A credential that is not valid (unknown, expired, revoked, malformed, for another resource). */
  | { actor: null; presented: true };

function bearer(request: Request): string | null {
  return /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
}

const result = (actor: Actor | null): BearerResult => (actor ? { actor } : { actor: null, presented: true });

/**
 * For /api/v1: the agent behind a Finch key, and nothing else. An OAuth token is issued for /mcp
 * (its audience), so it is refused here.
 */
export async function agentFromKey(request: Request, env: Env): Promise<BearerResult> {
  const credential = bearer(request);
  return credential === null ? { actor: null, presented: false } : result(await actorFromKey(env, credential));
}

/**
 * For /mcp: the agent behind a Finch key or an OAuth access token.
 *
 * The two are told apart by shape. Finch keys start with "finch_" and are checked against the agents
 * table. Anything else is taken for an OAuth access token: the provider checks it (its record in
 * OAUTH_KV, expiry, and that it was issued for this Worker's /mcp), and its props name an agent, which
 * is then loaded like a key's agent. A Cloudflare Access token is never a credential for either: agents
 * do not sign in through Access.
 */
export async function agentFromRequest(request: Request, env: Env): Promise<BearerResult> {
  const credential = bearer(request);
  if (credential === null) return { actor: null, presented: false };
  return result(credential.startsWith(KEY_PREFIX) ? await actorFromKey(env, credential) : await actorFromOAuthToken(request, env, credential));
}

async function actorFromOAuthToken(request: Request, env: Env, token: string): Promise<Actor | null> {
  const issuer = issuerFor(request);
  if (!oauthAvailable(env) || !issuer) return null;
  // The provider's tokens are `<user>:<grant>:<secret>`; anything else cannot be one.
  if (token.split(":").length !== 3) return null;
  const validated = await authorizationServer(issuer).validateToken<OAuthGrantData>(resourceFor(issuer), token, env);
  const agentId = validated?.props?.agentId;
  if (!validated || typeof agentId !== "string") return null;
  return actorFromOAuthAgent(env, agentId, validated.clientId);
}
