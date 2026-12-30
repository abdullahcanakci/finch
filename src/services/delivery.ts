import type { SendContext, Outcome } from "../channels/channel";
import { CHANNELS } from "../channels";
import type { Env } from "../env";
import { CONNECTIONS, limiter, type Limiter } from "../lib/limit";
import { DAY, HOUR, iso, MINUTE, SECOND } from "../lib/time";
import { type AlertSource, buildAlert } from "./alert-content";
import { AGO, type AlertMessage, type AlertStatus, FLAPPING, FLAPS_KNOWN, QUEUE_PATIENCE, RECOVERY_NEWS, USED } from "./alerts";
import { lookAtCertificate, type StoredCertificate } from "./certificates";
import { first, run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { DEPLOYING } from "./monitor-rows";
import { currentRules, ruleSql } from "./rules";
import { ALERT_RETRIES, ALERTS_QUEUE, DEAD_ALERTS_QUEUE } from "./schedule";

/*
 * The queue's consumer: the only place that sends alerts. The queue delivers a message at least once,
 * in no particular order, and the sweep may add a second one for the same row; so a message is only a
 * prompt to look at its row, and the row decides. It is read afresh, taken by one consumer at a time,
 * and once it is no longer pending, nothing more happens.
 *
 * What cannot be ruled out: a consumer that dies after the channel took the alert and before the row
 * says so leaves it pending, and it is sent again.
 */

/** The longest one attempt may take. A channel that never answers must not hold up the others. */
export const SEND_TIMEOUT = 30 * SECOND;
/** How long a consumer has a row to itself: longer than an attempt. */
export const SENDING_LEASE = MINUTE;

/**
 * How long an alert waits when the queue's attempts are used up, or its channel cannot take it for
 * now. It is not given up: a recovery, a warning or the only alert of an incident is said just once.
 */
export const SLOW_RETRY = HOUR;
/** How long the news of an expired certificate is worth telling. */
const EXPIRED_NEWS = 7 * DAY;
/** A certificate looked at longer ago than this is looked at again before an alert about it goes out. */
const CERTIFICATE_FRESH = HOUR;

/** Runs a send. Whatever a channel does, this answers, in time; the signal tells the channel that it did. */
export async function attempt(send: (signal: AbortSignal) => Promise<Outcome>, deps: Deps): Promise<Outcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: "retry", error: "Timed out" });
    }, deps.sendTimeoutMs ?? SEND_TIMEOUT);
  });
  try {
    return await Promise.race([send(controller.signal), timeout]);
  } catch (error) {
    console.error("A channel failed unexpectedly", error);
    return { status: "retry", error: "The channel failed unexpectedly" };
  } finally {
    clearTimeout(timer);
  }
}

/** Seconds until the next attempt: half a minute, then twice as long each time. */
export const retryDelay = (attempts: number): number => 30 * 2 ** (attempts - 1);

interface AlertRow extends AlertSource {
  id: string;
  status: AlertStatus;
  created_at: string;
  attempts: number;
  delivered: string | null;
  error: string | null;
  channel_id: string;
  channel_kind: string;
  channel_config: string;
  usable: number;
  silenced: number;
  flapping_id: string | null;
  /** The owner said they know. */
  known: number;
  flapping: number;
  certificate_expires_at: string | null;
  /** A later alert about the same thing is there too. */
  superseded: number;
}

/** SQL, over the incident `i` that made it too many: those of the same spell of flapping. */
const FLAPS = `FROM incidents f WHERE f.monitor_id = i.monitor_id AND f.opened_at > ${AGO("i.opened_at", ruleSql("flap_window_minutes"))}`;

/** The end of something goes to who was told of it, even if the monitor has changed projects since. */
const load = (env: Env, id: string, at: string) =>
  first<AlertRow>(
    env.DB,
    `SELECT a.id, a.status, a.event, a.step, a.subject, a.created_at, a.attempts, a.delivered, a.error, a.monitor_id,
       m.name AS monitor_name, m.type AS monitor_type, m.config AS monitor_config, m.certificate, m.certificate_expires_at,
       m.flapping_id, ${FLAPPING("?2")} AS flapping,
       p.name AS project_name, i.opened_at, i.closed_at, i.cause,
       CASE WHEN a.event = 'flapping' THEN ${FLAPS_KNOWN} ELSE i.acknowledged_at IS NOT NULL END AS known,
       EXISTS (SELECT 1 FROM incidents o WHERE o.monitor_id = a.monitor_id AND o.closed_at IS NULL AND o.id <> a.subject) AS down_again,
       (SELECT COUNT(*) ${FLAPS}) AS flaps, (SELECT MIN(f.opened_at) ${FLAPS}) AS flaps_since, (SELECT MAX(f.closed_at) ${FLAPS}) AS last_closed_at,
       c.id AS channel_id, c.kind AS channel_kind, c.config AS channel_config,
       CASE WHEN a.event IN ('recovered', 'settled') THEN c.enabled ELSE ${USED("p.channel_ids")} END AS usable,
       (m.paused = 1 OR ${DEPLOYING("?2")}) AS silenced,
       EXISTS (SELECT 1 FROM alert_log b WHERE b.monitor_id = a.monitor_id AND b.subject = a.subject AND b.event = a.event AND b.channel_id = a.channel_id
               AND CASE a.event WHEN 'certificate' THEN b.step < a.step ELSE b.step > a.step END) AS superseded
     FROM alert_log a JOIN channels c ON c.id = a.channel_id JOIN monitors m ON m.id = a.monitor_id JOIN projects p ON p.id = m.project_id
       LEFT JOIN incidents i ON i.id = a.subject AND i.monitor_id = a.monitor_id
     WHERE a.id = ?1`,
    id, at,
  );

/** Why an alert should not go out any more, or null. Time may have passed since it was written: a retry, a full queue, a deploy. */
function outdated(row: AlertRow, now: number): string | null {
  if (row.superseded) return "A later alert took its place";
  switch (row.event) {
    case "down":
    case "late":
      if (row.closed_at !== null) return "It was over before this was sent";
      return row.known ? "Acknowledged" : null;
    case "recovered":
      return Date.parse(row.closed_at!) <= now - RECOVERY_NEWS ? "Too long ago" : null;
    case "flapping":
      if (row.flapping_id !== row.subject || !row.flapping) return "It settled before this was sent";
      return row.known ? "Acknowledged" : null;
    case "settled":
      if (row.down_again || row.flapping_id !== null) return "It went down again before this was sent";
      return Date.parse(row.created_at) <= now - RECOVERY_NEWS ? "Too long ago" : null;
    case "certificate":
      if (row.certificate_expires_at !== row.subject) return "The certificate was replaced";
      return Date.parse(row.subject) <= now ? "The certificate has expired, which has its own alert" : null;
    case "expired":
      if (row.certificate_expires_at !== row.subject) return "The certificate was replaced";
      return Date.parse(row.created_at) <= now - EXPIRED_NEWS ? "Too long ago" : null;
  }
}

const deliveredOf = (row: AlertRow): string[] => (row.delivered === null ? [] : (JSON.parse(row.delivered) as string[]));

/** Once more when it fails, because a row that does not say what was sent is sent again. */
async function twice<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch {
    return write();
  }
}

/** The truth wins: a row given up on that was sent after all is `sent`. `error` is of the targets that did not take it. */
const recordSent = (env: Env, row: AlertRow, at: string, error: string | null) =>
  twice(() =>
    env.DB.batch([
      stmt(
        env.DB,
        "UPDATE alert_log SET status = 'sent', sent_at = ?2, error = ?3, queued_until = NULL, sending_until = NULL WHERE id = ?1 AND status IN ('pending', 'failed')",
        row.id, at, error,
      ),
      stmt(env.DB, "UPDATE channels SET last_sent_at = MAX(COALESCE(last_sent_at, ''), ?2) WHERE id = ?1", row.channel_id, at),
    ]),
  );

/** The end of a row that will not be tried again. If some of the channel's targets have the alert, it was sent. */
async function settle(env: Env, row: AlertRow, status: "failed" | "skipped", error: string, now: number): Promise<void> {
  if (deliveredOf(row).length) return void (await recordSent(env, row, iso(now), error));
  await run(
    env.DB,
    "UPDATE alert_log SET status = ?2, error = ?3, queued_until = NULL, sending_until = NULL WHERE id = ?1 AND status = 'pending'",
    row.id, status, error,
  );
}

/** Keeps a row for later: until then neither the queue nor the sweep needs to look at it. */
const keep = (env: Env, id: string, error: string, delivered: string[], until: number) =>
  twice(() =>
    run(
      env.DB,
      "UPDATE alert_log SET error = ?2, delivered = COALESCE(?3, delivered), queued_until = ?4, sending_until = NULL WHERE id = ?1 AND status = 'pending'",
      id, error, delivered.length ? JSON.stringify(delivered) : null, iso(until),
    ),
  );

/**
 * What cannot be sent for now waits an hour at a time until it is outdated. Only an alert whose next
 * repeat comes sooner than that is done with: the repeat says the same, and is up to date.
 */
async function postpone(env: Env, row: AlertRow, status: "failed" | "skipped", error: string, now: number): Promise<void> {
  if (row.event === "down" || row.event === "late") {
    const rules = await currentRules(env);
    const repeat = row.event === "down" ? rules.down_repeat_minutes : rules.late_repeat_minutes;
    if (repeat !== null && repeat * MINUTE <= SLOW_RETRY) return settle(env, row, status, error, now);
  }
  await keep(env, row.id, error, [], now + SLOW_RETRY);
}

/** Whether an alert about a certificate rests on a look that is no longer fresh. */
function stale(row: AlertRow, now: number): boolean {
  if (row.event !== "certificate" && row.event !== "expired") return false;
  const { checked_at } = JSON.parse(row.certificate ?? "{}") as Partial<StoredCertificate>;
  return checked_at === undefined || Date.parse(checked_at) < now - CERTIFICATE_FRESH;
}

/** Deals with one message. Returns the seconds after which it should come back, or null when it is done with. */
export async function deliverAlert(env: Env, id: string, attempts: number, deps: Deps = {}, slot?: Limiter): Promise<number | null> {
  let row = await load(env, id, iso(clock(deps)));
  // Gone with its monitor or channel, or dealt with already: a message that came twice.
  if (!row || row.status !== "pending") return null;
  if (outdated(row, clock(deps)) === null && !row.silenced && row.usable && stale(row, clock(deps))) {
    // It may have been renewed since. Here and not in the minute run, which slow hosts would hold up.
    await lookAtCertificate(env, { id: row.monitor_id, type: row.monitor_type, config: row.monitor_config }, deps);
    row = await load(env, id, iso(clock(deps)));
    if (!row || row.status !== "pending") return null;
  }
  const reason = outdated(row, clock(deps));
  if (reason !== null) {
    await settle(env, row, "skipped", reason, clock(deps));
    return null;
  }
  if (!row.usable) {
    await postpone(env, row, "skipped", "The channel is turned off or no longer used by the project", clock(deps));
    return null;
  }
  if (row.silenced) {
    // Held back. The sweep queues it again when the monitor is no longer paused or in deployment mode.
    await run(env.DB, "UPDATE alert_log SET queued_until = NULL WHERE id = ? AND status = 'pending'", id);
    return null;
  }
  const channel = (deps.channels ?? CHANNELS)[row.channel_kind];
  const missing = channel ? channel.missing(env) : ["support for this kind of channel"];
  if (!channel || missing.length) {
    await postpone(env, row, "skipped", `Not available: ${missing.join(", ")}`, clock(deps));
    return null;
  }
  const taken = await first(
    env.DB,
    `UPDATE alert_log SET attempts = attempts + 1, sending_until = ?3
     WHERE id = ?1 AND status = 'pending' AND (sending_until IS NULL OR sending_until <= ?2) RETURNING id`,
    id, iso(clock(deps)), iso(clock(deps) + SENDING_LEASE),
  );
  // Another consumer has it. Should that one have died, the sweep queues the row again.
  if (!taken) return null;

  const { channel_config } = row;
  const alert = buildAlert(row, clock(deps));
  // Kept here as well, for a send that is cut short and cannot say.
  const delivered = new Set(deliveredOf(row));
  const context: SendContext = { fetcher: deps.fetcher, now: deps.now, delivered: [...delivered], took: (target) => void delivered.add(target), slot };
  const outcome = await attempt(async (signal) => channel.send(JSON.parse(channel_config), alert, env, { ...context, signal }), deps);
  switch (outcome.status) {
    case "sent":
      await recordSent(env, row, iso(clock(deps)), outcome.error ?? null);
      return null;
    // Refused for good, as things are set up now. The owner may put that right, and then this should arrive.
    case "failed":
    case "later":
      await postpone(env, row, "failed", outcome.error, clock(deps));
      return null;
    case "retry": {
      const delay = retryDelay(attempts);
      for (const target of outcome.delivered ?? []) delivered.add(target);
      await keep(env, id, outcome.error, [...delivered], clock(deps) + delay * SECOND + QUEUE_PATIENCE);
      return delay;
    }
  }
}

const idOf = (message: Message<unknown>): string | null => {
  const id = (message.body as Partial<AlertMessage> | null)?.alert;
  return typeof id === "string" ? id : null;
};

/**
 * The Worker's queue() handler. Each message is answered on its own. Only a retry after the last allowed
 * attempt sends it to the dead-letter queue, from where it comes back here for `giveUp`.
 */
export async function handleQueue(batch: MessageBatch<unknown>, env: Env, deps: Deps = {}): Promise<void> {
  // Thrown, so a queue that does not match shows as a failure and not as alerts that quietly vanish.
  if (batch.queue !== ALERTS_QUEUE && batch.queue !== DEAD_ALERTS_QUEUE) throw new Error(`No consumer for the queue "${batch.queue}"`);
  const slot = limiter(CONNECTIONS);
  await Promise.all(
    batch.messages.map(async (message) => {
      const id = idOf(message);
      try {
        let delay: number | null = null;
        if (id !== null && batch.queue === ALERTS_QUEUE) delay = await deliverAlert(env, id, message.attempts, deps, slot);
        else if (id !== null) await giveUp(env, id, deps);
        if (delay === null) message.ack();
        else if (message.attempts > ALERT_RETRIES) message.retry();
        else message.retry({ delaySeconds: delay });
      } catch (error) {
        console.error("An alert could not be processed", error);
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }),
  );
}

/**
 * Every attempt of the queue failed. The last reason stays. A row that no channel was asked about never
 * had its chance, because the database failed: the sweep queues it again.
 */
async function giveUp(env: Env, id: string, deps: Deps): Promise<void> {
  const row = await load(env, id, iso(clock(deps)));
  if (!row || row.status !== "pending") return;
  if (row.attempts === 0) await run(env.DB, "UPDATE alert_log SET queued_until = NULL WHERE id = ? AND status = 'pending'", id);
  else if (deliveredOf(row).length) await settle(env, row, "failed", row.error ?? UNKNOWN, clock(deps));
  else await postpone(env, row, "failed", row.error ?? UNKNOWN, clock(deps));
}

const UNKNOWN = "It could not be processed";
