import { type Actor, requireOwner } from "../auth/actor";
import { MAX_DEVICES, vapidOf } from "../channels/webpush";
import type { Env } from "../env";
import { type Input, onlyFields } from "../lib/input";
import { cleanText } from "../lib/text";
import { iso } from "../lib/time";
import { AppError, badRequest, conflict, newId, notFound } from "../lib/util";
import { checkEndpoint, parsePushKeys } from "../lib/webpush";
import { all, first, run, stmt } from "./db";
import { clock, type Deps } from "./deps";

/*
 * The devices the web push channel reaches. A push arrives outside Cloudflare Access, also after the
 * device's session has ended, so only the owner can add a device, and every one is listed and can be
 * removed.
 */

export interface PushDevice {
  id: string;
  /** The push service's URL, by which the panel recognises the device it runs on. */
  endpoint: string;
  label: string;
  created_at: string;
  last_success_at: string | null;
  last_error: string | null;
  /** Failures in a row. */
  failure_count: number;
}

export interface PushStatus {
  available: boolean;
  /** The settings the Worker lacks, by name. */
  missing: string[];
  /** The VAPID public key, for the browser's `PushManager.subscribe`; null when not available. */
  public_key: string | null;
  devices: PushDevice[];
}

/** The keys stay behind: nobody needs them but the sender. */
const DEVICE = "id, endpoint, label, created_at, last_success_at, last_error, failure_count";

export async function pushStatus(env: Env, actor: Actor): Promise<PushStatus> {
  requireOwner(actor);
  const { vapid, missing } = vapidOf(env);
  const devices = await all<PushDevice>(env.DB, `SELECT ${DEVICE} FROM push_subscriptions ORDER BY created_at, rowid`);
  return { available: vapid !== null, missing, public_key: vapid?.key.publicKey ?? null, devices };
}

const refused = (reason: string) => badRequest(`Push subscription refused: ${reason}`);

/** `value`, or a 400 with the short reason these checks throw. */
async function accepted<T>(check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    throw refused(error instanceof Error ? error.message : "invalid");
  }
}

/**
 * Adds this device from the browser's `PushSubscription.toJSON()`, or updates it when its endpoint is
 * known. `old_endpoint`: the one the browser has replaced; that device moves over and keeps its label.
 * Refused while push is not set up: a subscription made for another key could never receive anything.
 */
export async function subscribeDevice(env: Env, actor: Actor, input: Input, deps: Deps = {}): Promise<PushDevice> {
  requireOwner(actor);
  onlyFields(input, ["subscription", "old_endpoint", "label"], "A device");
  if (!vapidOf(env).vapid) throw new AppError(409, "push_unavailable", "Web push is not set up on this Worker");
  const { endpoint: given, keys } = (input.subscription ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = (await accepted(() => checkEndpoint(given))).href;
  const { p256dh, auth } = keys ?? {};
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) {
    throw refused("keys.p256dh and keys.auth are required");
  }
  await accepted(() => parsePushKeys({ p256dh, auth }));
  if (input.label !== undefined && typeof input.label !== "string") throw badRequest("The label is text");
  const label = input.label === undefined ? null : cleanText(input.label, 60);
  const old = typeof input.old_endpoint === "string" ? input.old_endpoint : null;

  const known = "EXISTS (SELECT 1 FROM push_subscriptions WHERE endpoint = ?1)";
  await env.DB.batch([
    stmt(env.DB, `UPDATE push_subscriptions SET endpoint = ?1 WHERE endpoint = ?2 AND NOT ${known}`, endpoint, old),
    stmt(
      env.DB,
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, created_at)
       SELECT ?2, ?1, ?3, ?4, COALESCE(?5, ''), ?6 WHERE ${known} OR (SELECT COUNT(*) FROM push_subscriptions) < ${MAX_DEVICES}
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = COALESCE(?5, label), last_error = NULL, failure_count = 0`,
      endpoint, newId(), p256dh, auth, label, iso(clock(deps)),
    ),
  ]);
  const device = await first<PushDevice>(env.DB, `SELECT ${DEVICE} FROM push_subscriptions WHERE endpoint = ?`, endpoint);
  if (!device) throw conflict(`Finch keeps at most ${MAX_DEVICES} devices. Remove one first`);
  return device;
}

export async function removeDevice(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const { meta } = await run(env.DB, "DELETE FROM push_subscriptions WHERE id = ?", id);
  if (!meta.changes) throw notFound("Device");
}
