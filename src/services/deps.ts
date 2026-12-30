import type { Registry } from "../channels";
import type { SocketOpener } from "../checks/certificate";
import type { Env } from "../env";
import type { IncidentEvent } from "./incidents";

/** What a test replaces: the clock, the network and the limits. Production passes none of it. */
export interface Deps {
  /** Milliseconds since the epoch. */
  now?: () => number;
  fetcher?: typeof fetch;
  /** How long a scheduler run may go on starting checks. */
  budgetMs?: number;
  /** The Cloudflare location running this, when the caller knows it. */
  colo?: string | null;
  /** How many monitor-days one daily run may roll up. */
  rollupLimit?: number;
  /** Keeps work going after the answer is sent (ctx.waitUntil). Without it, callers wait for the work. */
  defer?: (work: Promise<unknown>) => void;
  /** Told of every incident that opens or closes, besides the alerts. */
  onIncident?: (env: Env, event: IncidentEvent) => Promise<void>;
  /** The kinds of channel there are. */
  channels?: Registry;
  /** How long one attempt to send an alert may take. */
  sendTimeoutMs?: number;
  /** Opens the plain TCP connection a certificate is read over. */
  openSocket?: SocketOpener;
}

export const clock = (deps: Deps): number => (deps.now ?? Date.now)();
