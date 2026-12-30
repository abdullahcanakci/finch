import type { Registry } from "../src/channels";
import type { Outcome } from "../src/channels/channel";
import type { Env } from "../src/env";
import type { Alert } from "../src/services/alert-content";
import type { AlertMessage } from "../src/services/alerts";
import { runDueChecks } from "../src/services/checks";
import { handleQueue } from "../src/services/delivery";
import type { Deps } from "../src/services/deps";
import { ALERT_RETRIES, ALERTS_QUEUE, DEAD_ALERTS_QUEUE } from "../src/services/schedule";
import { env, fakeClock, fakeFetch, insert, newId, wipe } from "./helpers";

export type Clock = ReturnType<typeof fakeClock>;

/** Channels, rules and devices are not part of a project, so `wipe` leaves them. */
export async function wipeAlerts(): Promise<void> {
  await wipe();
  for (const table of ["channels", "settings", "push_subscriptions"]) await env.DB.prepare(`DELETE FROM ${table}`).run();
}

export async function insertChannel(kind: string, row: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  await insert("channels", { id, kind, created_at: "2027-01-01T00:00:00.000Z", ...row });
  return id;
}

interface Waiting {
  body: unknown;
  attempts: number;
  readyAt: number;
}

/**
 * A queue that delivers only when told to, by the documented rules: a retry comes back after its
 * delay, and one after the last allowed goes to the dead-letter queue.
 */
export function fakeQueue(clock: Clock) {
  const queue = {
    waiting: [] as Waiting[],
    dead: [] as Waiting[],
    /** Every id ever put on it. */
    accepted: [] as string[],
    /** Makes the next sends fail. */
    broken: false,
    binding: {
      sendBatch: async (messages: Iterable<{ body: AlertMessage }>) => {
        const list = [...messages];
        if (queue.broken) throw new Error("Queue sends failed");
        if (!list.length || list.length > 100) throw new Error("A batch has 1 to 100 messages");
        for (const { body } of list) {
          queue.accepted.push(body.alert);
          queue.waiting.push({ body, attempts: 0, readyAt: clock.now() });
        }
      },
    } as unknown as Queue<AlertMessage>,
    /** Delivers what is due, in one batch, and whatever that puts in the dead-letter queue. */
    async deliver(testEnv: Env, deps: Deps): Promise<void> {
      const due = queue.waiting.filter((message) => message.readyAt <= clock.now());
      queue.waiting = queue.waiting.filter((message) => message.readyAt > clock.now());
      await consume(ALERTS_QUEUE, due, testEnv, deps, (message, delay) => {
        if (message.attempts > ALERT_RETRIES) queue.dead.push({ ...message, attempts: 0 });
        else queue.waiting.push({ ...message, readyAt: clock.now() + delay * 1000 });
      });
      const dead = queue.dead.splice(0);
      await consume(DEAD_ALERTS_QUEUE, dead, testEnv, deps, (message) => queue.dead.push(message));
    },
  };
  return queue;
}

async function consume(name: string, messages: Waiting[], testEnv: Env, deps: Deps, onRetry: (message: Waiting, delay: number) => void): Promise<void> {
  if (!messages.length) return;
  const answers = new Map<Waiting, "ack" | number>();
  const batch = {
    queue: name,
    messages: messages.map((message) => {
      message.attempts++;
      // As documented: the first call counts.
      const answer = (value: "ack" | number) => void (answers.has(message) || answers.set(message, value));
      return {
        id: newId(), timestamp: new Date(), body: message.body, attempts: message.attempts,
        ack: () => answer("ack"),
        retry: (options?: { delaySeconds?: number }) => answer(options?.delaySeconds ?? 0),
      };
    }),
  } as unknown as MessageBatch<unknown>;
  await handleQueue(batch, testEnv, deps);
  for (const message of messages) {
    const answer = answers.get(message) ?? "ack";
    if (answer !== "ack") onRetry(message, answer);
  }
}

export interface Sent {
  kind: string;
  config: unknown;
  alert: Alert;
}

/** A monitored site, a clock, a queue driven by hand, and channels that only remember what they were given. */
export function alertWorld(start?: string) {
  const clock = fakeClock(start);
  const queue = fakeQueue(clock);
  const sent: Sent[] = [];
  const world = {
    clock,
    queue,
    /** What a channel took. */
    sent,
    /** Every call of a channel's send, whatever came of it. */
    tries: [] as string[],
    status: 200,
    /** What each kind answers; "sent" when not given. */
    answers: {} as Record<string, () => Outcome | Promise<Outcome>>,
    missing: {} as Record<string, string[]>,
    env: { ...env, ALERTS: queue.binding } as Env,
    deps: {} as Deps & Clock,
    /** The next minute: the scheduler's run, then the queue. */
    async minute(times = 1) {
      for (let i = 0; i < times; i++) {
        clock.advance(60);
        await runDueChecks(world.env, world.deps);
        await world.deliver();
      }
    },
    deliver: () => queue.deliver(world.env, world.deps),
    /** "email down 0" for each alert taken so far, sorted within one moment, and forgotten. */
    take: () => sent.splice(0).map(({ kind, alert }) => `${kind} ${alert.event}`).sort(),
  };
  const kind = (name: string): Registry[string] => {
    const send = async (config: unknown, alert: Alert): Promise<Outcome> => {
      world.tries.push(name);
      const outcome = (await world.answers[name]?.()) ?? { status: "sent" };
      if (outcome.status === "sent") sent.push({ kind: name, config, alert });
      return outcome;
    };
    return { missing: () => world.missing[name] ?? [], validate: (config) => config, send, test: (config) => send(config, { title: "test" } as Alert) };
  };
  const { fetcher } = fakeFetch(() => new Response("", { status: world.status }));
  world.deps = { ...clock, fetcher, channels: { email: kind("email"), webpush: kind("webpush") } };
  return world;
}

export interface LogRow {
  id: string;
  monitor_id: string;
  subject: string;
  event: string;
  step: number;
  channel_id: string;
  status: string;
  attempts: number;
  error: string | null;
  delivered: string | null;
  sent_at: string | null;
  queued_until: string | null;
}
export const log = async (where = "1"): Promise<LogRow[]> =>
  (await env.DB.prepare(`SELECT * FROM alert_log WHERE ${where} ORDER BY created_at, rowid`).all<LogRow>()).results;
