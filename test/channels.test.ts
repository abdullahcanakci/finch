import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "../src/channels/channel";
import { email, formatEmail } from "../src/channels/email";
import { MAX_DEVICES, webpush } from "../src/channels/webpush";
import type { Env } from "../src/env";
import type { Alert } from "../src/services/alert-content";
import { runDueChecks } from "../src/services/checks";
import { createChannel, deleteChannel, listChannels, testChannel, updateChannel } from "../src/services/channels";
import { createMonitor } from "../src/services/monitors";
import { pushStatus, removeDevice, subscribeDevice } from "../src/services/push";
import { getAlertRules, updateAlertRules } from "../src/services/rules";
import { alertWorld, insertChannel, log, wipeAlerts } from "./alert-helpers";
import { appError, count, dump, env, fakeClock, newId, now, owner, insert } from "./helpers";
import { endpoint, fakePushService, keys, privateD, pushEnv } from "./push-helpers";

beforeEach(wipeAlerts);

const alert: Alert = {
  event: "down", title: "Down: <Shop>", body: "<Shop> & co (Shop) has been down since 1 Mar 2027, 12:00 UTC: HTTP 500.", monitor: "<Shop>", project: "Shop",
  what: "HTTP 500", since: "2027-03-01T12:00:00.000Z", path: "/admin/monitors/some-id", tag: "incident:1", urgent: true,
};
const addresses = { to: "owner@finch.example", from: "alerts@finch.example" };

/** Email Sending that keeps what it is given, or throws. */
function mailbox(error?: unknown) {
  const sent: Record<string, unknown>[] = [];
  const EMAIL = { send: async (message: Record<string, unknown>) => { if (error !== undefined) throw error; sent.push(message); return { messageId: "id" }; } } as unknown as SendEmail;
  return { sent, env: { ...env, EMAIL } as Env };
}
const coded = (code: string) => Object.assign(new Error(`${code}: owner@finch.example`), { code });

describe("email", () => {
  it("sends plain text and simple HTML, escaped, with a one-line subject and a link when it knows where", async () => {
    const box = mailbox();
    expect(await email.send(addresses, { ...alert, title: "Down:\r\nBcc: x@site.example" }, { ...box.env, PUBLIC_ORIGIN: "https://finch.example/" })).toEqual({ status: "sent" });
    expect(box.sent).toEqual([{
      to: "owner@finch.example",
      from: { email: "alerts@finch.example", name: "Finch" },
      subject: "Down: Bcc: x@site.example",
      text: `${alert.body}\n\nhttps://finch.example/admin/monitors/some-id\n`,
      html: '<p>&lt;Shop&gt; &amp; co (Shop) has been down since 1 Mar 2027, 12:00 UTC: HTTP 500.</p>\n<p><a href="https://finch.example/admin/monitors/some-id">Open in Finch</a></p>\n',
    }]);
    expect(formatEmail(alert, null).text).toContain("In Finch: /admin/monitors/some-id");
    await email.send(addresses, alert, { ...box.env, PUBLIC_ORIGIN: "javascript:alert(1)" });
    expect(box.sent[1]!.html).not.toContain("href");
  });

  it("tells failures that pass from those that stay, in its own words", async () => {
    const outcome = async (error: unknown) => email.send(addresses, alert, mailbox(error).env);
    for (const code of ["E_RATE_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_EMAIL_SENDING_NOT_READY", "E_DELIVERY_FAILED", "E_SOMETHING_NEW"]) {
      expect(await outcome(coded(code)), code).toEqual({ status: "retry", error: expect.stringContaining(code) });
    }
    // Passes too, but not within the minutes a retry waits.
    expect(await outcome(coded("E_DAILY_LIMIT_EXCEEDED"))).toEqual({ status: "later", error: expect.stringContaining("E_DAILY_LIMIT_EXCEEDED") });
    for (const code of ["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED", "E_ACCOUNT_SUSPENDED", "E_VALIDATION_ERROR"]) {
      expect(await outcome(coded(code)), code).toEqual({ status: "failed", error: expect.stringContaining(code) });
    }
    for (const error of [new TypeError("bad"), new Error("network to owner@finch.example"), "odd", null, coded("not a code <b>")]) {
      expect(await outcome(error)).toEqual({ status: "retry", error: "Email Sending did not take the message" });
    }
    expect(JSON.stringify(await outcome(coded("E_RATE_LIMIT_EXCEEDED")))).not.toContain("owner@");
  });

  it("takes two bare addresses and nothing else", () => {
    expect(email.validate({ ...addresses, to: " owner@finch.example " })).toEqual(addresses);
    for (const config of [
      {}, { to: addresses.to }, { ...addresses, to: "Owner <owner@finch.example>" }, { ...addresses, to: "a@finch.example,b@finch.example" }, { ...addresses, from: "a@b" },
      { ...addresses, from: "a@finch.example\nBcc: b@finch.example" }, { ...addresses, cc: "x@finch.example" }, { ...addresses, to: ["a@finch.example"] },
    ]) expect(() => email.validate(config), JSON.stringify(config)).toThrow();
  });
});

describe("web push", () => {
  const device = (name: string, row: Record<string, unknown> = {}) => insert("push_subscriptions", { id: name, endpoint: endpoint(name), ...keys, created_at: now(), ...row });
  const stored = (id: string) => env.DB.prepare("SELECT * FROM push_subscriptions WHERE id = ?").bind(id).first<Record<string, unknown>>();

  it("sends every device an encrypted message only it can read, signed with the server's key", async () => {
    await device("phone");
    await device("laptop", { failure_count: 3, last_error: "HTTP 500" });
    const service = fakePushService();
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher, now: () => Date.parse("2027-03-01T12:00:05.000Z") })).toEqual({ status: "sent" });
    expect(service.pushed.map((push) => push.device).sort()).toEqual(["laptop", "phone"]);
    const { payload, headers } = service.pushed[0]!;
    expect(payload).toEqual({ v: 1, title: alert.title, body: alert.body, tag: "incident:1", path: "/admin/monitors/some-id" });
    expect(headers.get("Authorization")).toMatch(/^vapid t=[^,]+, k=/);
    expect(headers.get("Authorization")).not.toContain(privateD);
    expect([headers.get("Urgency"), headers.get("TTL"), headers.get("Content-Encoding")]).toEqual(["high", "86400", "aes128gcm"]);
    expect(headers.get("Topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await stored("laptop")).toMatchObject({ failure_count: 0, last_error: null, last_success_at: "2027-03-01T12:00:05.000Z" });
  });

  it("removes a subscription the push service reports gone", async () => {
    await device("gone");
    await device("missing");
    await device("phone");
    const service = fakePushService({ gone: 410, missing: 404 });
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher })).toEqual({ status: "sent" });
    expect([await stored("gone"), await stored("missing")]).toEqual([null, null]);
    expect(await stored("phone")).not.toBeNull();
  });

  it("retries only the devices that may still take it", async () => {
    for (const name of ["phone", "busy", "offline", "refusing"]) await device(name);
    const service = fakePushService({ busy: 429, offline: new TypeError("network"), refusing: 403 });
    const first = await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher });
    expect(first).toEqual({ status: "retry", error: expect.stringMatching(/^2 of 4 devices: /), delivered: ["phone"] });
    expect(await stored("refusing")).toMatchObject({ failure_count: 1, last_error: "HTTP 403" });
    // What it answers holds every device so far, not only those of this try.
    service.statuses.busy = 201;
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher, delivered: ["phone"] })).toMatchObject({ status: "retry", delivered: ["phone", "busy"] });
    service.statuses.offline = 201;
    service.pushed.length = 0;
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher, delivered: ["phone", "busy"] })).toEqual({ status: "sent", error: "1 of 4 devices: HTTP 403" });
    expect(service.pushed.map((push) => push.device).sort()).toEqual(["offline", "refusing"]);
  });

  it("fails for good when every device refuses, and waits when there is none", async () => {
    const service = fakePushService({ phone: 403 });
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher })).toEqual({ status: "later", error: "No device is subscribed" });
    await device("phone");
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher })).toEqual({ status: "failed", error: "No device took it: HTTP 403" });
    // One that cannot be used does not stop the others, and nothing is sent to it.
    await device("broken", { endpoint: "https://site.example/push" });
    delete service.statuses.phone;
    expect(await webpush.send({}, alert, pushEnv, { fetcher: service.fetcher })).toEqual({ status: "sent", error: "1 of 2 devices: The subscription cannot be used" });
    expect(service.pushed.map((push) => push.device)).toEqual(["phone", "phone"]);
  });

  it("through the queue, a retry reaches only the device that is left", async () => {
    const w = alertWorld();
    await insertChannel("webpush");
    await device("phone");
    await device("busy");
    const service = fakePushService({ busy: 503 });
    w.env = { ...pushEnv, ALERTS: w.queue.binding };
    w.status = 500;
    await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", failure_threshold: 1 }, w.clock);
    await runDueChecks(w.env, w.deps);
    const sending = { ...w.deps, channels: { webpush }, fetcher: service.fetcher };
    await w.queue.deliver(w.env, sending);
    service.statuses.busy = 201;
    w.clock.advance(30);
    await w.queue.deliver(w.env, sending);
    expect(service.pushed.map((push) => push.device).sort()).toEqual(["busy", "busy", "phone"]);
    expect(await count("alert_log", "status = 'sent' AND attempts = 2")).toBe(1);
  });
});

describe("web push to several devices, through the queue", () => {
  const device = (name: string) => insert("push_subscriptions", { id: name, endpoint: endpoint(name), ...keys, created_at: now() });
  /** Monitors that have just gone down, their alerts on the queue. */
  const failing = async (service: ReturnType<typeof fakePushService>, monitors = 1) => {
    const w = alertWorld();
    await insertChannel("webpush");
    w.env = { ...pushEnv, ALERTS: w.queue.binding };
    w.status = 500;
    for (let i = 0; i < monitors; i++) await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", failure_threshold: 1 }, w.clock);
    await runDueChecks(w.env, w.deps);
    const sending = { ...w.deps, channels: { webpush }, fetcher: service.fetcher };
    return { w, sending, deliver: () => w.queue.deliver(w.env, sending) };
  };
  const reached = (service: ReturnType<typeof fakePushService>) => service.pushed.map((push) => push.device).sort();
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

  it("remembers every device that has it over any number of retries", async () => {
    for (const name of ["a", "b", "c"]) await device(name);
    const service = fakePushService({ b: 503, c: 503 });
    const { w, deliver } = await failing(service);
    await deliver();
    service.statuses.b = 201;
    w.clock.advance(30);
    await deliver();
    service.statuses.c = 201;
    w.clock.advance(60);
    await deliver();
    expect(reached(service)).toEqual(["a", "b", "b", "c", "c", "c"]);
    expect(await count("alert_log", "status = 'sent' AND attempts = 3")).toBe(1);
  });

  it("ends as sent when one device has it and another never answers, and says so", async () => {
    await device("phone");
    await device("busy");
    const service = fakePushService({ busy: 503 });
    const { w, deliver } = await failing(service);
    await updateAlertRules(env, owner(), { down_repeat_minutes: null });
    for (let i = 0; i < 20; i++) {
      await deliver();
      w.clock.advance(60);
    }
    expect(reached(service).filter((name) => name === "phone")).toHaveLength(1);
    expect(await log()).toMatchObject([{ status: "sent", attempts: 6, error: "1 of 2 devices: HTTP 503", sent_at: expect.any(String) }]);
  });

  it("does not push again because the device's record could not be written", async () => {
    await device("phone");
    await device("laptop");
    const service = fakePushService();
    const { deliver } = await failing(service);
    const real = env.DB.prepare.bind(env.DB);
    let failures = 0;
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("UPDATE push_subscriptions") && failures++ === 0) throw new Error("D1 is down");
      return real(sql);
    });
    const logged = quiet();
    await deliver();
    prepare.mockRestore();
    logged.mockRestore();
    expect(failures).toBe(2);
    expect(reached(service)).toEqual(["laptop", "phone"]);
    expect(await log()).toMatchObject([{ status: "sent", attempts: 1 }]);
  });

  it("a send cut short is tried again only where it had not arrived", async () => {
    await device("phone");
    await device("stuck");
    const service = fakePushService();
    const { w, sending } = await failing(service);
    const slow = (async (request: Request) => (request.url.endsWith("stuck") ? new Promise(() => {}) : service.fetcher(request))) as unknown as typeof fetch;
    await w.queue.deliver(w.env, { ...sending, fetcher: slow, sendTimeoutMs: 300 });
    expect(await log()).toMatchObject([{ status: "pending", error: "Timed out", delivered: '["phone"]' }]);
    w.clock.advance(30);
    await w.queue.deliver(w.env, sending);
    expect(reached(service)).toEqual(["phone", "stuck"]);
  });

  it("starts a request, and so its time limit, only when there is a connection for it, over the whole batch", async () => {
    for (let i = 0; i < 8; i++) await device(`d${i}`);
    const service = fakePushService();
    const { w, sending } = await failing(service, 3);
    let [open, most] = [0, 0];
    const counting = (async (request: Request) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      return service.fetcher(request);
    }) as unknown as typeof fetch;
    await w.queue.deliver(w.env, { ...sending, fetcher: counting });
    expect(most).toBe(6);
    expect(service.pushed).toHaveLength(24);
    expect(await count("alert_log", "status = 'sent'")).toBe(3);
  });
});

describe("the devices of web push", () => {
  const subscribe = (name: string, more: Record<string, unknown> = {}) => subscribeDevice(pushEnv, owner(), { subscription: { endpoint: endpoint(name), keys }, ...more });

  it("subscribes, lists and removes a device, and gives the panel the public key, never a secret", async () => {
    const phone = await subscribe("phone", { label: "  My\nphone " });
    expect(phone).toEqual({ id: expect.any(String), endpoint: endpoint("phone"), label: "My phone", created_at: expect.any(String), last_success_at: null, last_error: null, failure_count: 0 });
    const status = await pushStatus(pushEnv, owner());
    expect(status).toEqual({ available: true, missing: [], public_key: expect.stringMatching(/^B[A-Za-z0-9_-]{86}$/), devices: [phone] });
    expect(JSON.stringify(status)).not.toContain(privateD);
    expect(await dump()).not.toContain(privateD);
    await removeDevice(pushEnv, owner(), phone.id);
    expect((await appError(removeDevice(pushEnv, owner(), phone.id))).status).toBe(404);
    expect((await pushStatus(pushEnv, owner())).devices).toEqual([]);
  });

  it("keeps one row per device: again with the same endpoint, or moved to a new one", async () => {
    const phone = await subscribe("phone", { label: "Phone" });
    expect(await subscribe("phone")).toEqual(phone);
    expect(await subscribe("phone-2", { old_endpoint: endpoint("phone") })).toEqual({ ...phone, endpoint: endpoint("phone-2") });
    expect(await count("push_subscriptions")).toBe(1);
  });

  it("refuses an endpoint that is no push service, bad keys, and more than it sends to", async () => {
    const refused = async (input: Record<string, unknown>) => (await appError(subscribeDevice(pushEnv, owner(), input))).status;
    for (const input of [
      {}, { subscription: null }, { subscription: { endpoint: "https://site.example/push", keys } }, { subscription: { endpoint: endpoint("x") } },
      { subscription: { endpoint: endpoint("x"), keys: { ...keys, auth: "short" } } }, { subscription: { endpoint: endpoint("x"), keys }, label: 5 }, { subscription: { endpoint: endpoint("x"), keys }, other: 1 },
    ]) expect(await refused(input), JSON.stringify(input)).toBe(400);
    for (let i = 0; i < MAX_DEVICES; i++) await subscribe(`d${i}`);
    expect(await refused({ subscription: { endpoint: endpoint("one-more"), keys } })).toBe(409);
    await subscribe("d3");
    expect(await count("push_subscriptions")).toBe(MAX_DEVICES);
  });

  it("says it is not available, and by which settings, when there is no key", async () => {
    expect(await pushStatus(env, owner())).toMatchObject({ available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"], public_key: null });
    expect(await pushStatus({ ...pushEnv, VAPID_SUBJECT: "nobody" }, owner())).toMatchObject({ available: false, missing: ["VAPID_SUBJECT"], public_key: null });
    expect(await appError(subscribeDevice(env, owner(), { subscription: { endpoint: endpoint("x"), keys } }))).toMatchObject({ status: 409, code: "push_unavailable" });
  });
});

describe("managing channels", () => {
  it("creates, lists, changes, turns off and deletes one", async () => {
    const made = await createChannel(env, owner(), { kind: "email", config: addresses }, fakeClock());
    expect(made).toEqual({ id: expect.any(String), kind: "email", config: addresses, enabled: true, available: true, missing: [], last_sent_at: null, created_at: "2027-03-01T12:00:00.000Z" });
    expect(await updateChannel(env, owner(), made.id, { config: { to: "other@finch.example" } })).toEqual({ ...made, config: { ...addresses, to: "other@finch.example" } });
    expect(await updateChannel(env, owner(), made.id, { enabled: false })).toMatchObject({ enabled: false, config: { to: "other@finch.example" } });
    expect((await listChannels(env, owner())).channels).toMatchObject([{ id: made.id, enabled: false }]);
    await deleteChannel(env, owner(), made.id);
    for (const attempt of [deleteChannel(env, owner(), made.id), updateChannel(env, owner(), made.id, {}), testChannel(env, owner(), made.id)]) expect((await appError(attempt)).status).toBe(404);
  });

  it("checks what it is given", async () => {
    const { id } = await createChannel(env, owner(), { kind: "email", config: addresses });
    for (const input of [{}, { kind: "pigeon" }, { kind: "toString" }, { kind: "email" }, { kind: "email", config: [] }, { kind: "email", config: addresses, enabled: 1 }, { kind: "webpush", config: { x: 1 } }, { kind: "email", config: addresses, name: "x" }]) {
      expect((await appError(createChannel(env, owner(), input))).status, JSON.stringify(input)).toBe(400);
    }
    for (const input of [{ kind: "webpush" }, { config: { to: "x" } }, { config: null }, { enabled: "no" }]) expect((await appError(updateChannel(env, owner(), id, input))).status).toBe(400);
  });

  it("allows one web push channel, since each would reach every device, and any number of email ones", async () => {
    const attempts = await Promise.allSettled([1, 2, 3].map(() => createChannel(pushEnv, owner(), { kind: "webpush" })));
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect((await appError(createChannel(pushEnv, owner(), { kind: "webpush" }))).status).toBe(409);
    await createChannel(env, owner(), { kind: "email", config: addresses });
    await createChannel(env, owner(), { kind: "email", config: addresses });
    expect(await count("channels")).toBe(3);
  });

  it("reports a kind that is not set up as not available, rather than failing", async () => {
    const channel = await createChannel(env, owner(), { kind: "webpush" });
    expect(channel).toMatchObject({ available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] });
    expect((await listChannels({ ...env, EMAIL: undefined } as unknown as Env, owner())).kinds).toEqual([
      { kind: "email", available: false, missing: ["EMAIL"], single: false },
      { kind: "webpush", available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"], single: true },
    ]);
    expect(await appError(testChannel(env, owner(), channel.id))).toMatchObject({ status: 409, code: "channel_unavailable" });
  });

  it("sends a test and says how it went", async () => {
    const box = mailbox();
    const { id } = await createChannel(env, owner(), { kind: "email", config: addresses, enabled: false });
    expect(await testChannel(box.env, owner(), id, fakeClock())).toEqual({ sent: true, error: null });
    expect(box.sent).toMatchObject([{ to: addresses.to, subject: "Test alert from Finch" }]);
    expect((await listChannels(env, owner())).channels[0]!.last_sent_at).toBe("2027-03-01T12:00:00.000Z");
    expect(await testChannel(mailbox(coded("E_SENDER_NOT_VERIFIED")).env, owner(), id)).toEqual({ sent: false, error: "The sender address is not allowed (E_SENDER_NOT_VERIFIED)" });
    const stuck = { missing: () => [], validate: () => ({}), send: () => new Promise(() => {}), test: () => new Promise(() => {}) } as unknown as Channel;
    expect(await testChannel(env, owner(), id, { channels: { email: stuck }, sendTimeoutMs: 20 })).toEqual({ sent: false, error: "Timed out" });
    expect(await count("alert_log")).toBe(0);
  });
});

describe("the timings of the rules", () => {
  it("start as the defaults, and change one at a time", async () => {
    const defaults = { down_repeat_minutes: 30, late_repeat_minutes: 60, certificate_days: [14, 7, 1], flap_incidents: 3, flap_window_minutes: 60, flap_quiet_minutes: 30 };
    expect(await getAlertRules(env, owner())).toEqual(defaults);
    expect(await updateAlertRules(env, owner(), { late_repeat_minutes: null, certificate_days: [3, 30, 3] })).toEqual({ ...defaults, late_repeat_minutes: null, certificate_days: [30, 3] });
    expect(await updateAlertRules(env, owner(), { down_repeat_minutes: 15 })).toEqual({ ...defaults, down_repeat_minutes: 15, late_repeat_minutes: null, certificate_days: [30, 3] });
    expect(await updateAlertRules(env, owner(), { flap_incidents: 5, flap_window_minutes: 120, flap_quiet_minutes: 45 })).toMatchObject({ down_repeat_minutes: 15, flap_incidents: 5, flap_window_minutes: 120, flap_quiet_minutes: 45 });
    expect(await getAlertRules(env, owner())).toMatchObject({ down_repeat_minutes: 15 });
    for (const input of [{ down_repeat_minutes: 4 }, { down_repeat_minutes: 10_081 }, { late_repeat_minutes: "60" }, { certificate_days: [] }, { certificate_days: [0] }, { certificate_days: null }, { flap_incidents: 1 }, { flap_incidents: null }, { flap_window_minutes: 1441 }, { flap_quiet_minutes: 4 }, { flap_quiet_minutes: null }, { channel: newId() }]) {
      expect((await appError(updateAlertRules(env, owner(), input))).status, JSON.stringify(input)).toBe(400);
    }
  });
});
