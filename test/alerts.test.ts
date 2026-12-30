import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "../src/channels/channel";
import { sweepAlerts } from "../src/services/alerts";
import { openLateIncidents, recordPing } from "../src/services/callbacks";
import { runDueChecks } from "../src/services/checks";
import { deleteChannel, updateChannel } from "../src/services/channels";
import { retryDelay, SEND_TIMEOUT, SENDING_LEASE } from "../src/services/delivery";
import { acknowledgeIncident, listIncidents } from "../src/services/incidents";
import { createMonitor, updateMonitor } from "../src/services/monitors";
import { checkNow, endMonitorDeployment, pauseMonitor, resumeMonitor, startMonitorDeployment, startProjectDeployment } from "../src/services/operate";
import { updateProject } from "../src/services/projects";
import { updateAlertRules } from "../src/services/rules";
import { ALERT_RETRIES } from "../src/services/schedule";
import { alertWorld, insertChannel, log, wipeAlerts } from "./alert-helpers";
import { count, env, insertProject, newId, owner } from "./helpers";

let project: string;
let email: string;
let push: string;
beforeEach(async () => {
  await wipeAlerts();
  project = await insertProject({ name: "Shop" });
  email = await insertChannel("email", { config: '{"to":"owner@finch.example"}' });
  push = await insertChannel("webpush");
});

type World = ReturnType<typeof alertWorld>;
const site = async (w: World, fields: Record<string, unknown> = {}) =>
  (await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/?token=hidden", project_id: project, failure_threshold: 1, ...fields }, w.clock)).id;
const job = async (w: World) => {
  const monitor = await createMonitor(env, owner(), { type: "callback", name: "Backup", interval_seconds: 600, grace_seconds: 60, project_id: project }, w.clock);
  return { id: monitor.id, ingestId: "ingest_path" in monitor ? monitor.ingest_path!.slice("/in/".length) : "" };
};
const openIncident = async () => (await listIncidents(env, owner(), { open: true }))[0]!;
/** Silences console.error for a test that provokes it. */
const quietly = async (work: () => Promise<void>) => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await work();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
};

/** A monitor that has just gone down; its alerts are on the queue and not sent. */
async function down(w: World, fields: Record<string, unknown> = {}) {
  w.status = 500;
  const id = await site(w, fields);
  await runDueChecks(w.env, w.deps);
  return id;
}

describe("a monitor going down", () => {
  it("sends exactly one email and one push, repeats at the interval, and announces recovery once", async () => {
    const w = alertWorld();
    w.status = 500;
    await site(w);
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
    await w.minute(29);
    expect(w.take()).toEqual([]);
    await w.minute();
    expect(w.sent.map(({ alert }) => alert.title)).toEqual(["Still down: Site", "Still down: Site"]);
    expect(w.take()).toEqual(["email down", "webpush down"]);
    await w.minute(30);
    expect(w.take()).toEqual(["email down", "webpush down"]);
    w.status = 200;
    await w.minute();
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
    await w.minute(60);
    expect(w.take()).toEqual([]);
    expect((await log()).every((row) => row.status === "sent" && row.attempts === 1 && row.sent_at !== null)).toBe(true);
  });

  it("repeats on the minute, also when a run starts earlier within its minute than the one before", async () => {
    const w = alertWorld("2027-03-01T12:00:00.900Z");
    await down(w);
    await w.deliver();
    w.take();
    w.clock.set("2027-03-01T12:29:00.900Z");
    await runDueChecks(w.env, w.deps);
    await w.deliver();
    expect(w.take()).toEqual([]);
    w.clock.set("2027-03-01T12:30:00.200Z");
    await runDueChecks(w.env, w.deps);
    await w.deliver();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });

  it("sends nothing at all when it was acknowledged before the first alert went out", async () => {
    const w = alertWorld();
    await down(w);
    await acknowledgeIncident(env, owner(), (await openIncident()).id, w.clock);
    await w.minute(40);
    expect(w.tries).toEqual([]);
    expect((await log()).map((row) => [row.status, row.error])).toEqual([["skipped", "Acknowledged"], ["skipped", "Acknowledged"]]);
  });

  it("stops repeating once acknowledged, and still announces recovery", async () => {
    const w = alertWorld();
    w.status = 500;
    await site(w);
    await w.minute();
    w.take();
    await acknowledgeIncident(env, owner(), (await openIncident()).id, w.clock);
    await w.minute(90);
    expect(w.take()).toEqual([]);
    // Not even written and skipped, which would fill the log.
    expect(await count("alert_log")).toBe(2);
    w.status = 200;
    await w.minute();
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
  });

  it("does not send a repeat that was waiting when it was acknowledged", async () => {
    const w = alertWorld();
    await down(w);
    await w.deliver();
    w.clock.advance(30 * 60);
    await runDueChecks(w.env, w.deps);
    await acknowledgeIncident(env, owner(), (await openIncident()).id, w.clock);
    w.take();
    await w.deliver();
    expect(w.take()).toEqual([]);
    expect((await log("step = 1")).map((row) => [row.status, row.error])).toEqual([["skipped", "Acknowledged"], ["skipped", "Acknowledged"]]);
  });

  it("follows changed timings from the last alert on, without a burst, and null means only the first", async () => {
    const w = alertWorld();
    w.status = 500;
    await site(w);
    await w.minute(20);
    w.take();
    await updateAlertRules(env, owner(), { down_repeat_minutes: 5 });
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
    await w.minute(4);
    expect(w.take()).toEqual([]);
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
    await updateAlertRules(env, owner(), { down_repeat_minutes: null });
    await w.minute(120);
    expect(w.take()).toEqual([]);
  });

  it("says nothing when the incident closes because of a pause or a change", async () => {
    const w = alertWorld();
    const [paused, changed] = [await down(w), await down(w)];
    await w.deliver();
    expect(w.take()).toHaveLength(4);
    await pauseMonitor(w.env, owner(), paused, w.deps);
    await updateMonitor(w.env, owner(), changed, { url: "https://other.example/" }, w.deps);
    expect((await listIncidents(env, owner())).map((incident) => incident.close_reason).sort()).toEqual(["changed", "paused"]);
    w.status = 200;
    await resumeMonitor(w.env, owner(), paused, w.deps);
    await w.minute(5);
    expect(w.take()).toEqual([]);
    expect(await count("alert_log", "event = 'recovered'")).toBe(0);
  });

  it("does not send a first alert that is still waiting when the site is back, but does say what happened", async () => {
    const w = alertWorld();
    await down(w);
    w.status = 200;
    await w.minute();
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
    expect(await count("alert_log", "event = 'down' AND status = 'skipped'")).toBe(2);
  });

  it("writes the alert in the transaction that opens the incident", async () => {
    const w = alertWorld();
    const batch = vi.spyOn(env.DB, "batch");
    w.status = 500;
    const id = await site(w);
    // "Check now" has no sweep after it.
    await checkNow(w.env, owner(), id, w.deps);
    expect(batch.mock.calls).toHaveLength(1);
    batch.mockRestore();
    expect((await log()).map((row) => row.event)).toEqual(["down", "down"]);
    await w.deliver();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });
});

describe("a late callback", () => {
  it("alerts, repeats every 60 minutes, and says it recovered as soon as the ping comes", async () => {
    const w = alertWorld();
    const { ingestId } = await job(w);
    await w.minute(10);
    expect(w.take()).toEqual([]);
    await w.minute();
    expect(w.sent[0]!.alert).toMatchObject({ event: "late", title: "Late: Backup", what: "No callback in time" });
    expect(w.take()).toEqual(["email late", "webpush late"]);
    await w.minute(59);
    expect(w.take()).toEqual([]);
    await w.minute();
    expect(w.take()).toEqual(["email late", "webpush late"]);
    await recordPing(w.env, ingestId, w.deps);
    // No run in between: the ping itself put it on the queue.
    await w.deliver();
    expect(w.sent[0]!.alert.title).toBe("Recovered: Backup");
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
    await w.minute(5);
    expect(w.take()).toEqual([]);
  });
});

describe("a late callback's first alert", () => {
  it("is written in the transaction that opens the incident", async () => {
    const w = alertWorld();
    await job(w);
    w.clock.advance(11 * 60);
    await openLateIncidents(w.env, w.deps);
    expect((await log()).map((row) => row.event)).toEqual(["late", "late"]);
  });
});

describe("overlapping runs", () => {
  it("make one alert per channel, for the first, a repeat and the recovery", async () => {
    const w = alertWorld();
    w.status = 500;
    await site(w);
    const together = async () => {
      await Promise.all([
        runDueChecks(w.env, w.deps), runDueChecks(w.env, w.deps), sweepAlerts(w.env, w.deps), sweepAlerts(w.env, w.deps),
      ]);
      expect(new Set(w.queue.accepted).size).toBe(w.queue.accepted.length);
      await w.deliver();
      return w.take();
    };
    expect(await together()).toEqual(["email down", "webpush down"]);
    w.clock.advance(30 * 60);
    expect(await together()).toEqual(["email down", "webpush down"]);
    w.status = 200;
    w.clock.advance(60);
    expect(await together()).toEqual(["email recovered", "webpush recovered"]);
    expect(await count("alert_log")).toBe(6);
  });
});

describe("delivery", () => {
  const retry: Outcome = { status: "retry", error: "Busy" };

  it("retries a retryable failure after a delay, without another alert, until it succeeds", async () => {
    const w = alertWorld();
    let left = 2;
    w.answers.email = () => (left-- > 0 ? retry : { status: "sent" });
    await down(w);
    await w.deliver();
    expect(w.take()).toEqual(["webpush down"]);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "pending", attempts: 1, error: "Busy", sent_at: null }]);
    expect(w.queue.waiting).toMatchObject([{ readyAt: w.clock.now() + 30_000 }]);
    // The sweep leaves it to the queue.
    await w.minute();
    expect(w.queue.accepted).toHaveLength(2);
    expect(w.queue.waiting).toMatchObject([{ readyAt: w.clock.now() + 60_000 }]);
    await w.minute();
    expect(w.take()).toEqual(["email down"]);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "sent", attempts: 3, error: null, sent_at: w.clock.iso() }]);
  });

  it("does not retry a permanent failure, and marks it failed", async () => {
    const w = alertWorld();
    w.answers.email = () => ({ status: "failed", error: "No such recipient" });
    await down(w);
    await w.deliver();
    expect(w.queue.waiting).toEqual([]);
    await w.minute(20);
    expect(w.tries.filter((kind) => kind === "email")).toHaveLength(1);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "failed", attempts: 1, error: "No such recipient", sent_at: null }]);
    expect(w.take()).toEqual(["webpush down"]);
  });

  it("gives up after the last retry: the dead-letter queue marks the row failed, with its last error", async () => {
    const w = alertWorld();
    // A repeat comes later than the last attempt, and soon enough to take this one's place.
    await updateAlertRules(env, owner(), { down_repeat_minutes: 60 });
    w.answers.email = () => retry;
    await down(w);
    await w.minute(59);
    expect(w.tries.filter((kind) => kind === "email")).toHaveLength(ALERT_RETRIES + 1);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "failed", attempts: ALERT_RETRIES + 1, error: "Busy" }]);
    // The sweep never took a row that was waiting for its retry for lost.
    expect(w.queue.accepted).toHaveLength(2);
    expect([w.queue.waiting, w.queue.dead]).toEqual([[], []]);
    expect(Array.from({ length: ALERT_RETRIES }, (_, i) => retryDelay(i + 1))).toEqual([30, 60, 120, 240, 480]);
  });

  it("sends nothing for a message delivered again after success, or twice at once", async () => {
    const w = alertWorld();
    await down(w);
    // The same message four times in one batch, which handles them at the same time.
    w.queue.waiting.push(...w.queue.waiting.map((message) => ({ ...message })), ...w.queue.waiting.map((message) => ({ ...message })), ...w.queue.waiting.map((message) => ({ ...message })));
    await w.deliver();
    expect(w.tries.sort()).toEqual(["email", "webpush"]);
    for (const id of w.queue.accepted.slice()) w.queue.waiting.push({ body: { alert: id }, attempts: 1, readyAt: 0 });
    await w.deliver();
    expect(w.tries).toHaveLength(2);
    expect(w.queue.waiting).toEqual([]);
    expect((await log()).map((row) => [row.status, row.attempts])).toEqual([["sent", 1], ["sent", 1]]);
  });

  it("queues again a row whose message was lost, after a few minutes and not before", async () => {
    const w = alertWorld();
    await down(w);
    w.queue.waiting = [];
    await w.minute(4);
    expect(w.queue.accepted).toHaveLength(2);
    await w.minute();
    expect(w.queue.accepted).toHaveLength(4);
    expect(w.take()).toEqual(["email down", "webpush down"]);
    expect(await count("alert_log")).toBe(2);
  });

  it("queues in the next run what the queue refused, and the run is no worse for it", async () => {
    const w = alertWorld();
    w.queue.broken = true;
    expect(await quietly(async () => void (await down(w)))).toBeGreaterThan(0);
    expect(await count("incidents")).toBe(1);
    expect((await log()).map((row) => [row.status, row.queued_until])).toEqual([["pending", null], ["pending", null]]);
    w.queue.broken = false;
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });

  it("queues more than one batch's worth", async () => {
    const w = alertWorld();
    w.status = 500;
    for (let i = 0; i < 60; i++) await site(w);
    await runDueChecks(w.env, w.deps);
    expect(new Set(w.queue.accepted).size).toBe(120);
  });

  it("a throwing channel stops neither the run, nor the other channel, nor the state", async () => {
    const w = alertWorld();
    w.answers.email = () => { throw new Error("to owner@finch.example: secret"); };
    await quietly(async () => {
      const id = await down(w);
      await w.deliver();
      expect((await env.DB.prepare("SELECT state FROM monitors WHERE id = ?").bind(id).first<{ state: string }>())?.state).toBe("down");
    });
    expect(w.take()).toEqual(["webpush down"]);
    // Retryable, and what it threw is not stored.
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "pending", error: "The channel failed unexpectedly" }]);
    delete w.answers.email;
    await w.minute();
    expect(w.take()).toEqual(["email down"]);
  });

  it("skips a channel that is not set up, and says what is missing", async () => {
    const w = alertWorld();
    w.missing.webpush = ["VAPID_PRIVATE_KEY"];
    await down(w);
    await w.deliver();
    expect(w.tries).toEqual(["email"]);
    expect(await log(`channel_id = '${push}'`)).toMatchObject([{ status: "skipped", error: "Not available: VAPID_PRIVATE_KEY", attempts: 0 }]);
  });

  it("takes over from a consumer that died while sending, but not while it may still be at it", async () => {
    const w = alertWorld();
    await down(w);
    const at = (seconds: number) => new Date(w.clock.now() + seconds * 1000).toISOString();
    await env.DB.prepare("UPDATE alert_log SET sending_until = ?").bind(at(60)).run();
    await w.deliver();
    expect(w.tries).toEqual([]);
    await w.minute(5);
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });

  it("comes back to a message when the database fails", async () => {
    const w = alertWorld();
    await down(w);
    const broken = { ...w.env, DB: { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database };
    await quietly(() => w.queue.deliver(broken, w.deps));
    expect(w.queue.waiting).toHaveLength(2);
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });
});

describe("an alert that is said only once", () => {
  const busy = (): Outcome => ({ status: "retry", error: "Busy" });
  /** Down and told so on both channels, then up again while email does not answer `answer`. */
  const recovering = async (answer: () => Outcome) => {
    const w = alertWorld();
    await down(w);
    await w.deliver();
    w.take();
    w.status = 200;
    w.answers.email = answer;
    await w.minute();
    expect(w.take()).toEqual(["webpush recovered"]);
    return w;
  };

  it("a recovery outlives an outage of its channel", async () => {
    const w = await recovering(busy);
    await w.minute(30);
    expect(await log("event = 'recovered' AND status = 'pending'")).toMatchObject([{ attempts: ALERT_RETRIES + 1, error: "Busy" }]);
    delete w.answers.email;
    await w.minute(30);
    expect(w.take()).toEqual([]);
    await w.minute(20);
    expect(w.take()).toEqual(["email recovered"]);
    await w.minute(120);
    expect(w.take()).toEqual([]);
  });

  it("a recovery is no news after a day", async () => {
    const w = await recovering(() => ({ status: "later", error: "The daily limit" }));
    w.clock.advance(23 * 3600);
    await w.minute();
    expect(await count("alert_log", "event = 'recovered' AND status = 'pending'")).toBe(1);
    w.clock.advance(3600);
    delete w.answers.email;
    await w.minute(2);
    expect(w.sent).toEqual([]);
    expect(await log(`event = 'recovered' AND channel_id = '${email}'`)).toMatchObject([{ status: "skipped", error: "Too long ago" }]);
  });

  it("a recovery that no run got round to writing is no news after a day either", async () => {
    const w = alertWorld();
    const id = await down(w);
    await w.deliver();
    w.take();
    await env.DB.prepare("UPDATE incidents SET closed_at = ?, close_reason = 'recovered' WHERE monitor_id = ?").bind(w.clock.iso(), id).run();
    w.status = 200;
    w.clock.advance(86_400);
    await w.minute();
    expect(await count("alert_log", "event = 'recovered'")).toBe(0);
  });

  it("a daily limit is tried again every hour, not six times in a quarter of one", async () => {
    const w = await recovering(() => ({ status: "later", error: "The daily limit" }));
    w.tries.length = 0;
    await w.minute(59);
    expect(w.tries).toEqual([]);
    await w.minute(62);
    expect(w.tries).toEqual(["email", "email"]);
  });

  it("one that its channel refuses for good is kept, with the reason, and arrives once the setup is put right", async () => {
    const w = await recovering(() => ({ status: "failed", error: "The sender address is not allowed" }));
    const refused = { status: "pending", attempts: 1, error: "The sender address is not allowed" };
    expect(await log(`event = 'recovered' AND channel_id = '${email}'`)).toMatchObject([refused]);
    w.tries.length = 0;
    await w.minute(59);
    expect(w.tries).toEqual([]);
    await w.minute(2);
    expect(w.tries).toEqual(["email"]);
    delete w.answers.email;
    await w.minute(60);
    expect(w.take()).toEqual(["email recovered"]);
    expect(await log(`event = 'recovered' AND channel_id = '${email}'`)).toMatchObject([{ status: "sent", error: null }]);
  });

  it("so is a refused first alert that no repeat follows", async () => {
    const w = alertWorld();
    await updateAlertRules(env, owner(), { down_repeat_minutes: null });
    w.answers.email = () => ({ status: "failed", error: "The sender address is not allowed" });
    await down(w);
    await w.deliver();
    w.take();
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "pending", error: "The sender address is not allowed" }]);
    delete w.answers.email;
    await w.minute(61);
    expect(w.take()).toEqual(["email down"]);
  });

  it("the only alert of an incident, when there are no repeats, waits for its channel too", async () => {
    const w = alertWorld();
    await updateAlertRules(env, owner(), { down_repeat_minutes: null });
    w.answers.email = busy;
    await down(w);
    await w.minute(30);
    expect(await count("alert_log", "status = 'pending'")).toBe(1);
    w.take();
    delete w.answers.email;
    await w.minute(60);
    expect(w.take()).toEqual(["email down"]);
  });

  it("so does one whose next repeat is far off, and the repeat takes its place", async () => {
    const w = alertWorld();
    await updateAlertRules(env, owner(), { down_repeat_minutes: 120 });
    w.answers.email = () => ({ status: "later", error: "The daily limit" });
    await down(w);
    await w.minute(100);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "pending" }]);
    await w.minute(140);
    expect((await log(`channel_id = '${email}'`)).map((row) => [row.step, row.status, row.error])).toEqual([
      [0, "skipped", "A later alert took its place"], [1, "skipped", "A later alert took its place"], [2, "pending", "The daily limit"],
    ]);
  });

  it("waits for a channel that is turned off or not set up, and goes out as soon as it is turned on", async () => {
    const w = alertWorld();
    await down(w);
    await w.deliver();
    w.take();
    w.status = 200;
    w.clock.advance(60);
    await runDueChecks(w.env, w.deps);
    await updateChannel(env, owner(), email, { enabled: false }, w.deps);
    w.missing.webpush = ["VAPID_PRIVATE_KEY"];
    await w.deliver();
    expect((await log("event = 'recovered'")).map((row) => [row.status, row.attempts])).toEqual([["pending", 0], ["pending", 0]]);
    await updateChannel(env, owner(), email, { enabled: true }, w.deps);
    await w.minute();
    expect(w.take()).toEqual(["email recovered"]);
    w.missing = {};
    await w.minute(61);
    expect(w.take()).toEqual(["webpush recovered"]);
  });

  it("a database that fails for the consumer costs no alert: it backs off, and a row never tried is queued again", async () => {
    const w = alertWorld();
    await updateAlertRules(env, owner(), { down_repeat_minutes: null });
    await down(w);
    const broken = { ...w.env, DB: { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database };
    await quietly(async () => {
      for (const delay of [30, 60, 120, 240, 480]) {
        await w.queue.deliver(broken, w.deps);
        expect(w.queue.waiting.map((message) => message.readyAt - w.clock.now())).toEqual([delay * 1000, delay * 1000]);
        w.clock.advance(delay);
      }
      // The last attempt fails too; the database is back when the dead letters are handled.
      const ids = w.queue.waiting.splice(0).map((message) => message.body);
      for (const body of ids) w.queue.dead.push({ body, attempts: 0, readyAt: 0 });
    });
    await w.deliver();
    expect((await log()).map((row) => [row.status, row.attempts, row.queued_until])).toEqual([["pending", 0, null], ["pending", 0, null]]);
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });

  it("a dead letter that comes late changes nothing about a row that was sent", async () => {
    const w = alertWorld();
    await down(w);
    await w.deliver();
    for (const id of w.queue.accepted) w.queue.dead.push({ body: { alert: id }, attempts: 0, readyAt: 0 });
    await w.deliver();
    expect((await log()).map((row) => row.status)).toEqual(["sent", "sent"]);
  });

  it("the record that it was sent is written again when the first write fails", async () => {
    const w = alertWorld();
    await deleteChannel(env, owner(), push);
    await down(w);
    const batch = vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is down"));
    await w.deliver();
    batch.mockRestore();
    expect((await log()).map((row) => row.status)).toEqual(["sent"]);
    await w.minute(10);
    expect(w.tries).toEqual(["email"]);
  });

  it("a slow send is not joined by a second one for as long as it may take", async () => {
    expect(SENDING_LEASE).toBeGreaterThan(SEND_TIMEOUT);
    const w = alertWorld();
    await deleteChannel(env, owner(), push);
    await down(w);
    let nested = false;
    w.answers.email = async () => {
      if (!nested) {
        nested = true;
        w.clock.advance(SEND_TIMEOUT / 1000);
        w.queue.waiting.push({ body: { alert: w.queue.accepted[0] }, attempts: 0, readyAt: 0 });
        await w.deliver();
      }
      return { status: "sent" };
    };
    await w.deliver();
    expect(w.tries).toEqual(["email"]);
  });
});

describe("a recovery that is sent late", () => {
  it("does not say the monitor is up when it is down again", async () => {
    const w = alertWorld();
    await down(w);
    await w.deliver();
    w.take();
    w.status = 200;
    w.answers.email = () => ({ status: "retry", error: "Busy" });
    await w.minute();
    w.status = 500;
    delete w.answers.email;
    await w.minute();
    const late = w.sent.find(({ kind, alert }) => kind === "email" && alert.event === "recovered")!.alert;
    expect(late.title).toBe("Was down: Site");
    expect(late.body).toBe("Site (Shop) was down from 1 Mar 2027, 12:00 UTC to 1 Mar 2027, 12:01 UTC, for 1 minute: HTTP 500. It has gone down again since.");
    // The one that went out in time said what was true then.
    expect(w.sent.find(({ kind, alert }) => kind === "webpush" && alert.event === "recovered")!.alert.title).toBe("Recovered: Site");
  });

  it("goes to the channels that heard of the incident, though the monitor has moved to a project without them", async () => {
    const w = alertWorld();
    await updateProject(env, owner(), project, { channel_ids: [email] });
    const id = await down(w);
    await w.deliver();
    expect(w.take()).toEqual(["email down"]);
    const other = await insertProject({ channel_ids: "[]" });
    await updateMonitor(env, owner(), id, { project_id: other }, w.clock);
    w.status = 200;
    await w.minute();
    expect(w.take()).toEqual(["email recovered"]);
  });
});

describe("nothing waits on a send", () => {
  const never = () => new Promise<Outcome>(() => {});

  it("no check, no run and no ping: with channels that never answer, all of them finish and no send has begun", async () => {
    const w = alertWorld();
    w.answers = { email: never, webpush: never };
    w.status = 500;
    const first = await site(w);
    const { ingestId } = await job(w);
    await runDueChecks(w.env, w.deps);
    expect((await checkNow(w.env, owner(), first, w.deps)).check).toMatchObject({ ok: false });
    w.clock.advance(11 * 60);
    await runDueChecks(w.env, w.deps);
    await recordPing(w.env, ingestId, w.deps);
    expect(await count("incidents")).toBe(2);
    expect(w.queue.accepted.length).toBeGreaterThan(4);
    expect(w.tries).toEqual([]);
  });

  it("no request waits for the queue either", async () => {
    const w = alertWorld();
    const deferred: Promise<unknown>[] = [];
    const stuck = { ...w.env, ALERTS: { sendBatch: () => new Promise(() => {}) } as unknown as Queue<{ alert: string }> };
    const deps = { ...w.deps, defer: (work: Promise<unknown>) => void deferred.push(work) };
    const { ingestId } = await job(w);
    w.clock.advance(11 * 60);
    await runDueChecks(w.env, w.deps);
    await recordPing(stuck, ingestId, deps);
    w.status = 500;
    expect((await checkNow(stuck, owner(), await site(w), deps)).monitor.state).toBe("down");
    expect(deferred).toHaveLength(2);
  });

  it("a channel that never answers is timed out and retried, and holds up no other", async () => {
    const w = alertWorld();
    w.deps.sendTimeoutMs = 20;
    w.answers.email = never;
    await down(w);
    await w.deliver();
    expect(w.take()).toEqual(["webpush down"]);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "pending", error: "Timed out", attempts: 1 }]);
    expect(w.queue.waiting).toHaveLength(1);
  });
});

describe("deployment mode and pause", () => {
  it("suppress alerts; an incident still open when the deployment ends alerts then, once", async () => {
    const w = alertWorld();
    await down(w);
    // Before the alert is sent, so that is held back too.
    await startMonitorDeployment(env, owner(), (await openIncident()).monitor_id, 60, w.clock);
    await w.minute(59);
    expect(w.tries).toEqual([]);
    expect((await log()).map((row) => row.status)).toEqual(["pending", "pending"]);
    await w.minute(2);
    expect(w.take()).toEqual(["email down", "webpush down"]);
    await w.minute(28);
    expect(w.take()).toEqual([]);
  });

  it("hold back repeats, and one follows when a project's deployment ends early", async () => {
    const w = alertWorld();
    const id = await down(w);
    await w.deliver();
    w.take();
    await startProjectDeployment(env, owner(), project, 60, w.clock);
    await startMonitorDeployment(env, owner(), id, 45, w.clock);
    await w.minute(40);
    expect(w.take()).toEqual([]);
    await env.DB.prepare("UPDATE projects SET deploying_until = ? WHERE id = ?").bind(w.clock.iso(), project).run();
    await w.minute();
    expect(w.take()).toEqual([]);
    await endMonitorDeployment(env, owner(), id, w.clock);
    await w.minute();
    expect(w.take()).toEqual(["email down", "webpush down"]);
  });

  it("a recovery during a deployment is announced when it ends; a failure during one never alerts", async () => {
    const w = alertWorld();
    const id = await down(w);
    await w.deliver();
    w.take();
    await startMonitorDeployment(env, owner(), id, 10, w.clock);
    w.status = 200;
    await w.minute();
    w.status = 500;
    await w.minute(3);
    w.status = 200;
    await w.minute(5);
    expect(w.take()).toEqual([]);
    await w.minute(2);
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
    expect(await count("incidents")).toBe(1);
  });

  it("nothing goes out for a monitor paused before its alert was sent", async () => {
    const w = alertWorld();
    const id = await down(w);
    await pauseMonitor(w.env, owner(), id, w.deps);
    await w.minute(40);
    expect(w.tries).toEqual([]);
    expect((await log()).map((row) => row.status)).toEqual(["skipped", "skipped"]);
  });
});

describe("the channels of a project", () => {
  it("are all of them by default, also one added later, which hears of what is still down", async () => {
    const w = alertWorld();
    await deleteChannel(env, owner(), push);
    await down(w);
    await w.deliver();
    expect(w.take()).toEqual(["email down"]);
    await insertChannel("webpush");
    await w.minute();
    expect(w.take()).toEqual(["webpush down"]);
    w.status = 200;
    await w.minute();
    // Added after the recovery: it has nothing to take back.
    await insertChannel("webpush");
    await w.minute(3);
    expect(w.take()).toEqual(["email recovered", "webpush recovered"]);
  });

  it("can be a subset, in which a deleted channel's id is ignored", async () => {
    const w = alertWorld();
    await updateProject(env, owner(), project, { channel_ids: [push] });
    await down(w);
    await w.deliver();
    expect(w.take()).toEqual(["webpush down"]);
    await env.DB.prepare("UPDATE projects SET channel_ids = ? WHERE id = ?").bind(JSON.stringify([newId(), email]), project).run();
    await w.minute();
    expect(w.take()).toEqual(["email down"]);
    // With only a deleted one left it has none; it does not fall back to all.
    await updateProject(env, owner(), project, { channel_ids: [push] });
    await deleteChannel(env, owner(), push);
    await insertChannel("webpush");
    await w.minute(60);
    expect(w.take()).toEqual([]);
  });

  it("each project has its own", async () => {
    const w = alertWorld();
    const other = await insertProject({ channel_ids: JSON.stringify([email]) });
    await updateProject(env, owner(), project, { channel_ids: [] });
    await down(w);
    await down(w, { project_id: other });
    await w.deliver();
    expect(w.take()).toEqual(["email down"]);
  });

  it("leaves out one that is turned off, also for an alert already waiting", async () => {
    const w = alertWorld();
    await down(w);
    await updateChannel(env, owner(), email, { enabled: false }, w.deps);
    await w.deliver();
    await w.minute(31);
    expect(w.tries).toEqual(["webpush", "webpush"]);
    expect(await log(`channel_id = '${email}'`)).toMatchObject([{ status: "skipped", error: "The channel is turned off or no longer used by the project" }]);
  });
});

describe("what an alert says", () => {
  it("names, what happened, since when and where to look; no URL and no ingest id", async () => {
    const w = alertWorld();
    const id = await down(w, { name: "Shop\r\nBcc: x\u202e front" });
    const late = await job(w);
    await w.deliver();
    expect(w.sent[0]).toMatchObject({
      kind: "email",
      config: { to: "owner@finch.example" },
      alert: {
        event: "down", title: "Down: Shop Bcc: x front", monitor: "Shop Bcc: x front", project: "Shop", what: "HTTP 500", since: "2027-03-01T12:00:00.000Z",
        path: `/admin/monitors/${id}`, urgent: true, body: "Shop Bcc: x front (Shop) has been down since 1 Mar 2027, 12:00 UTC: HTTP 500.",
      },
    });
    await w.minute(30);
    expect(w.sent.map(({ alert }) => alert.body)).toContain("Shop Bcc: x front (Shop) has been down since 1 Mar 2027, 12:00 UTC, for 30 minutes now: HTTP 500.");
    w.status = 200;
    await recordPing(w.env, late.ingestId, w.deps);
    await w.minute();
    const bodies = w.sent.map(({ alert }) => alert.body);
    expect(bodies).toContain("Shop Bcc: x front (Shop) is up again after 31 minutes. It was down from 1 Mar 2027, 12:00 UTC to 1 Mar 2027, 12:31 UTC: HTTP 500.");
    expect(bodies).toContain("Backup (Shop) is on time again after 19 minutes. It was late from 1 Mar 2027, 12:11 UTC to 1 Mar 2027, 12:30 UTC: No callback in time.");
    const everything = JSON.stringify(w.sent);
    expect(everything).not.toContain("hidden");
    expect(everything).not.toContain(late.ingestId);
  });
});
