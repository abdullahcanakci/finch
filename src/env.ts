import type { AlertMessage } from "./services/alerts";

export interface Env {
  DB: D1Database;
  /** The built panel (ui/dist). Only src/panel.ts may read it, after the Access check. */
  ASSETS: Fetcher;
  /** Alert email, through Cloudflare Email Sending. */
  EMAIL: SendEmail;
  /** Alerts on their way out; this Worker's queue() consumes it. */
  ALERTS: Queue<AlertMessage>;
  /**
   * OAuth clients, grants and tokens of connected Claude apps (src/auth/oauth.ts), kept by
   * @cloudflare/workers-oauth-provider: tokens and codes only as hashes. Nothing else goes in KV.
   * Optional: without it, connecting apps reports itself unavailable and Finch keys work as before.
   */
  OAUTH_KV?: KVNamespace;
  /** Rate limit in front of the public OAuth endpoints. Optional: without it they work, less protected. */
  OAUTH_LIMITER?: RateLimit;

  /** Where people open Finch, e.g. "https://finch.example": makes the links in alert email work. */
  PUBLIC_ORIGIN?: string;
  /** Secret: the P-256 private key (JWK, as JSON) that identifies this server to push services. */
  VAPID_PRIVATE_KEY?: string;
  /** Contact for the push services: a mailto: or https: URL. */
  VAPID_SUBJECT?: string;

  /** Cloudflare Access team domain, e.g. "your-team.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's audience (AUD) tag. */
  ACCESS_AUD?: string;
  /** Optional JWKS as JSON, used instead of fetching the team's keys. For tests. */
  ACCESS_JWKS?: string;
  /** Local development only: act as this owner on localhost when Access is not configured. */
  DEV_OWNER_EMAIL?: string;
}
