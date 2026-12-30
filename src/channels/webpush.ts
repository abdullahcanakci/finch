import type { Env } from "../env";
import { onlyFields } from "../lib/input";
import { CONNECTIONS, limiter } from "../lib/limit";
import { cleanText } from "../lib/text";
import { DAY, iso, SECOND } from "../lib/time";
import { b64urlEncode, buildPushRequest, deliver, parseVapidKey, validVapidSubject, type VapidKey } from "../lib/webpush";
import type { Alert } from "../services/alert-content";
import { all, run } from "../services/db";
import { type Channel, type Outcome, type SendContext, testAlert } from "./channel";

/** The most devices one alert goes to; subscribing refuses more. */
export const MAX_DEVICES = 20;
const TTL_SECONDS = DAY / SECOND;

/** What the service worker gets. It opens `path` on its own origin. */
export interface PushPayload {
  v: 1;
  title: string;
  body: string;
  /** Notifications with the same tag replace each other on the device. */
  tag: string;
  path: string;
}

export interface Vapid {
  key: VapidKey;
  subject: string;
}

/** The server's push identity, or the names of the settings it lacks. Never a value. */
export function vapidOf(env: Env): { vapid: Vapid | null; missing: string[] } {
  const key = parseVapidKey(env.VAPID_PRIVATE_KEY);
  const missing = [...(key ? [] : ["VAPID_PRIVATE_KEY"]), ...(validVapidSubject(env.VAPID_SUBJECT) ? [] : ["VAPID_SUBJECT"])];
  return { vapid: key && !missing.length ? { key, subject: env.VAPID_SUBJECT! } : null, missing };
}

interface Device {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

type DeviceOutcome = "sent" | "gone" | { error: string; again: boolean };

/** Some statuses pass with time; any other refusal is about this device or this server's key, and stays. */
const passes = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/** Push services take up to 32 characters of base64url as a topic. */
async function topicOf(tag: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tag));
  return b64urlEncode(new Uint8Array(digest)).slice(0, 32);
}

/** Sends to one device and keeps its record. One the push service reports gone (404, 410) is deleted. */
async function sendTo(env: Env, vapid: Vapid, device: Device, alert: Alert, { fetcher, now = Date.now }: SendContext): Promise<DeviceOutcome> {
  const payload: PushPayload = { v: 1, title: cleanText(alert.title, 120), body: cleanText(alert.body, 400), tag: alert.tag, path: alert.path };
  let outcome: DeviceOutcome;
  try {
    const request = await buildPushRequest(
      { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      payload,
      vapid,
      { ttl: TTL_SECONDS, urgency: alert.urgent ? "high" : "normal", topic: await topicOf(alert.tag) },
    );
    const { ok, gone, status, error } = await deliver(request, fetcher && ((push) => fetcher(push)));
    outcome = ok ? "sent" : gone ? "gone" : { error: error!, again: passes(status) };
  } catch {
    // A stored subscription that cannot be used. Nothing was sent, and the reason could quote it.
    outcome = { error: "The subscription cannot be used", again: false };
  }
  try {
    if (outcome === "gone") await run(env.DB, "DELETE FROM push_subscriptions WHERE id = ?", device.id);
    else if (outcome === "sent") await run(env.DB, "UPDATE push_subscriptions SET last_success_at = ?2, last_error = NULL, failure_count = 0 WHERE id = ?1", device.id, iso(now()));
    else await run(env.DB, "UPDATE push_subscriptions SET last_error = ?2, failure_count = failure_count + 1 WHERE id = ?1", device.id, outcome.error);
  } catch (error) {
    // Only the device list is the worse for it. Failing here would send the alert again to devices that have it.
    console.error("The record of a push device could not be updated", error);
  }
  return outcome;
}

/**
 * Web push to every device that is subscribed. While a device may still take it, the alert is not
 * done: it is tried again there and only there. A device that refuses for good does not count as long
 * as another one took it; its error is kept with the alert and in the device list.
 */
export const webpush: Channel<Record<string, never>> = {
  single: true,

  missing: (env) => vapidOf(env).missing,

  validate(config) {
    onlyFields(config, [], "A web push channel");
    return {};
  },

  async send(_config, alert, env, context = {}) {
    const { vapid, missing } = vapidOf(env);
    if (!vapid) return { status: "failed", error: `Not set up: ${missing.join(", ")}` };
    const before = context.delivered ?? [];
    const devices = await all<Device>(env.DB, "SELECT id, endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_at LIMIT ?", MAX_DEVICES);
    const left = devices.filter((device) => !before.includes(device.id));
    const slot = context.slot ?? limiter(CONNECTIONS);
    const send = async (device: Device): Promise<DeviceOutcome> => {
      // Its timeout starts in here, with the request, and not while it waits for a connection.
      if (context.signal?.aborted) return { error: "Timed out", again: true };
      const outcome = await sendTo(env, vapid, device, alert, context);
      if (outcome === "sent") context.took?.(device.id);
      return outcome;
    };
    const outcomes = await Promise.all(left.map((device) => slot(() => send(device))));
    const delivered = [...before, ...left.flatMap((device, i) => (outcomes[i] === "sent" ? [device.id] : []))];
    const failures = outcomes.filter((outcome) => typeof outcome === "object");
    const waiting = failures.filter((failure) => failure.again);
    const some = (failed: { error: string }[]) => `${failed.length} of ${before.length + left.length} devices: ${failed[0]!.error}`;
    if (waiting.length) return { status: "retry", error: some(waiting), delivered };
    if (delivered.length) return failures.length ? { status: "sent", error: some(failures) } : { status: "sent" };
    if (failures.length) return { status: "failed", error: `No device took it: ${failures[0]!.error}` };
    return { status: "later", error: "No device is subscribed" };
  },

  test: (config, env, context): Promise<Outcome> => webpush.send(config, testAlert((context?.now ?? Date.now)()), env, context),
};
