import type { Env } from "../env";
import type { Input } from "../lib/input";
import type { Limiter } from "../lib/limit";
import type { Alert } from "../services/alert-content";

/**
 * How a send ended. An error is a few words of Finch's own, fit to store and show: never what the other
 * side said, an address or a key.
 */
export type Outcome =
  /** `error`: what those of its targets answered that did not take it. */
  | { status: "sent"; error?: string }
  /**
   * Worth another try in a minute. A channel with several targets, of which some took the alert, names those
   * in `delivered`; the next attempt gets them back and must leave them out.
   */
  | { status: "retry"; error: string; delivered?: string[] }
  /** Worth another try, but not soon: a daily limit, or nobody there to take it. */
  | { status: "later"; error: string }
  /** Trying again would not help. */
  | { status: "failed"; error: string };

/** Besides the alert: what tests replace, and what earlier attempts got done. */
export interface SendContext {
  fetcher?: typeof fetch;
  now?: () => number;
  delivered?: string[];
  /** To be told of each target as it takes the alert, so none gets it twice if the send is cut short. */
  took?: (target: string) => void;
  /** Aborted when the send ran out of time: start nothing more. */
  signal?: AbortSignal;
  /** Runs an outgoing request when there is a connection for it; shared by all sends of a batch. */
  slot?: Limiter;
}

/** One kind of channel. A new one is a module like this and a line in `CHANNELS`. */
export interface Channel<Config = unknown> {
  /** There can be only one of it, because all of them would reach the same place. */
  single?: boolean;
  /** The bindings and settings this Worker lacks for it, by name. Empty: it can send. */
  missing(env: Env): string[];
  /** The config to store, from what the owner sent; throws a 400. No secrets: it is stored and shown to the owner. */
  validate(config: Input): Config;
  send(config: Config, alert: Alert, env: Env, context?: SendContext): Promise<Outcome>;
  /** Sends something that is plainly a test. */
  test(config: Config, env: Env, context?: SendContext): Promise<Outcome>;
}

/** What `test` sends, unless a kind has a reason to send something else. */
export const testAlert = (now: number): Alert => ({
  event: "recovered",
  title: "Test alert from Finch",
  body: "This is a test. Alerts on this channel will arrive like this one.",
  monitor: "Test",
  project: "Finch",
  what: "Test",
  since: new Date(now).toISOString(),
  path: "/admin/",
  tag: "test",
  urgent: false,
});
