import { beforeEach, describe, expect, it } from "vitest";
import { recordPing } from "../src/services/callbacks";
import { acknowledgeIncident, listIncidents } from "../src/services/incidents";
import { createMonitor, getMonitor, updateMonitor } from "../src/services/monitors";
import { checkNow, pauseMonitor, resumeMonitor, startMonitorDeployment } from "../src/services/operate";
import { updateAlertRules } from "../src/services/rules";
import { alertWorld, insertChannel, log, wipeAlerts } from "./alert-helpers";
import { count, env, insertProject, owner } from "./helpers";

let project: string;
beforeEach(async () => {
  await wipeAlerts();
  project = await insertProject({ name: "Shop" });
  await insertChannel("email");
});

type World = ReturnType<typeof alertWorld>;
const site = async (w: World, fields: Record<string, unknown> = {}) =>
  (await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", project_id: project, failure_threshold: 1, ...fields }, w.clock)).id;
/** One check a minute; "x" fails. */
const play = async (w: World, pattern: string) => {
  for (const check of pattern) {
    w.status = check === "x" ? 500 : 200;
    await w.minute();
  }
};
const flapping = async (w: World, id: string) => (await getMonitor(env, owner(), id, w.clock)).flapping;
const FLAPS = ["email down", "email recovered", "email down", "email recovered", "email flapping"];
/** In the order they came. */
const events = (w: World) => w.sent.splice(0).map(({ kind, alert }) => `${kind} ${alert.event}`);

describe("a monitor that goes up and down", () => {
  it.each([
    ["every minute", "x.".repeat(30), {}],
    ["two failures then a pass, at the default threshold", "xx.".repeat(20), { failure_threshold: 2 }],
  ])("%s: alerts a few times in the hour, then says once that it settled", async (_, pattern, fields) => {
    const w = alertWorld();
    const id = await site(w, fields);
    await play(w, pattern);
    expect(await count("incidents")).toBeGreaterThanOrEqual(20);
    expect(events(w)).toEqual(FLAPS);
    expect(await flapping(w, id)).toBe(true);
    await play(w, ".".repeat(31));
    expect(w.sent[0]!.alert).toMatchObject({ event: "settled", title: "Settled: Site", urgent: false });
    expect(w.sent[0]!.alert.body).toMatch(/^Site \(Shop\) is up and has been since .+ UTC\. Before that it was down \d+ times since .+ UTC\.$/);
    expect(events(w)).toEqual(["email settled"]);
    expect(await flapping(w, id)).toBe(false);
    await play(w, ".".repeat(60));
    expect(w.sent).toEqual([]);
  });

  it("and then stays down: says it is still down, repeats as usual and announces the recovery", async () => {
    const w = alertWorld();
    await site(w);
    await play(w, "x.x.x.x");
    expect(w.sent.at(-1)!.alert).toMatchObject({ title: "Flapping: Site", urgent: true });
    expect(w.sent.at(-1)!.alert.body).toContain("keeps going down and coming back: 3 times since");
    expect(events(w)).toEqual(FLAPS);
    await play(w, "x".repeat(29));
    expect(w.sent).toEqual([]);
    await play(w, "x");
    expect(w.sent[0]!.alert.title).toBe("Still down: Site");
    expect(events(w)).toEqual(["email down"]);
    await play(w, "x".repeat(30));
    expect(events(w)).toEqual(["email down"]);
    await play(w, ".".repeat(60));
    // Not "settled" as well.
    expect(events(w)).toEqual(["email recovered"]);
  });

  it("is not flapping at two incidents, nor at three that are further apart", async () => {
    const w = alertWorld();
    await site(w);
    await play(w, "x.x." + ".".repeat(60) + "x." + ".".repeat(60) + "x.");
    expect(new Set(events(w))).toEqual(new Set(["email down", "email recovered"]));
  });

  it("follows the settings", async () => {
    const w = alertWorld();
    await updateAlertRules(env, owner(), { flap_incidents: 2, flap_window_minutes: 5, flap_quiet_minutes: 10 });
    await site(w);
    await play(w, "x......x.");
    expect(events(w)).toEqual(["email down", "email recovered", "email down", "email recovered"]);
    await play(w, "x.");
    expect(events(w)).toEqual(["email flapping"]);
    await play(w, "........");
    expect(w.sent).toEqual([]);
    await play(w, ".");
    expect(events(w)).toEqual(["email settled"]);
  });

  it("acknowledged and still down, is quiet until it has settled", async () => {
    const w = alertWorld();
    await site(w);
    await play(w, "x.x.x");
    expect(events(w)).toEqual(FLAPS);
    await acknowledgeIncident(env, owner(), (await listIncidents(env, owner(), { open: true }))[0]!.id, w.clock);
    await play(w, "x".repeat(60));
    expect(w.sent).toEqual([]);
    await play(w, "..");
    expect(events(w)).toEqual(["email settled"]);
  });

  it("does not say it is flapping when that was acknowledged before it was sent", async () => {
    const w = alertWorld();
    await site(w);
    await play(w, "x.x.");
    w.answers.email = () => ({ status: "retry", error: "Busy" });
    await play(w, "x");
    await acknowledgeIncident(env, owner(), (await listIncidents(env, owner(), { open: true }))[0]!.id, w.clock);
    delete w.answers.email;
    w.sent.length = 0;
    await play(w, "xx");
    expect(w.sent).toEqual([]);
    expect(await log("event = 'flapping'")).toMatchObject([{ status: "skipped", error: "Acknowledged" }]);
  });

  it("says nothing during a deployment, and the final state after it", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x.x.");
    expect(events(w)).toEqual(FLAPS);
    await startMonitorDeployment(env, owner(), id, 60, w.clock);
    await play(w, "x.".repeat(29));
    expect(w.sent).toEqual([]);
    await play(w, ".....");
    expect(events(w)).toEqual(["email settled"]);
  });

  it("starts over after a pause", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x.x.");
    events(w);
    await pauseMonitor(w.env, owner(), id, w.deps);
    expect(await flapping(w, id)).toBe(false);
    await w.minute(60);
    await resumeMonitor(w.env, owner(), id, w.deps);
    await play(w, "...x");
    expect(events(w)).toEqual(["email down"]);
  });

  it("tells the final state to a channel that missed the rest, and not what is no longer so", async () => {
    const w = alertWorld();
    await site(w);
    await play(w, "x.x.");
    events(w);
    w.answers.email = () => ({ status: "later", error: "The daily limit" });
    await play(w, "x." + ".".repeat(35));
    delete w.answers.email;
    await play(w, ".".repeat(65));
    expect(events(w)).toEqual(["email settled"]);
    expect(await log("event = 'flapping'")).toMatchObject([{ status: "skipped", error: "It settled before this was sent" }]);
  });

  it("a callback monitor too", async () => {
    const w = alertWorld();
    const monitor = await createMonitor(env, owner(), { type: "callback", name: "Backup", interval_seconds: 300, grace_seconds: 60, project_id: project }, w.clock);
    const ingest = "ingest_path" in monitor ? monitor.ingest_path!.slice("/in/".length) : "";
    for (let i = 0; i < 5; i++) {
      await w.minute(7);
      await recordPing(w.env, ingest, w.deps);
      await w.deliver();
    }
    expect(events(w)).toEqual(["email late", "email recovered", "email late", "email recovered", "email flapping"]);
    // The next one never comes; that incident opens after 6 minutes, and 30 later it is no longer flapping.
    await w.minute(35);
    expect(w.sent).toEqual([]);
    await w.minute();
    expect(w.sent[0]!.alert.title).toBe("Still late: Backup");
  });

  it("does not go silent when it fails again soon after it was said to be still down and then up", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x." + "x".repeat(35));
    expect(events(w)).toEqual([...FLAPS, "email down"]);
    expect(await flapping(w, id)).toBe(false);
    await play(w, "...x");
    expect(events(w)).toEqual(["email recovered", expect.stringMatching(/^email (down|flapping)$/)]);
  });

  it("treats a failure after a long deployment as something new", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x.x.");
    events(w);
    await startMonitorDeployment(env, owner(), id, 60, w.clock);
    // The run in which it ends is the first that counts.
    await play(w, ".".repeat(59) + "x");
    expect(events(w)).toEqual(["email down"]);
  });

  it("does not announce a recovery held back from before it was flapping", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x");
    events(w);
    await startMonitorDeployment(env, owner(), id, 1, w.clock);
    w.clock.advance(30);
    w.status = 200;
    await checkNow(w.env, owner(), id, w.deps);
    w.clock.advance(30);
    w.status = 500;
    await w.minute();
    expect(events(w)).toEqual(["email flapping"]);
    await play(w, ".".repeat(35));
    expect(events(w)).toEqual(["email settled"]);
  });

  it("does not count incidents that a pause or a change ended", async () => {
    const w = alertWorld();
    const id = await site(w);
    for (let i = 0; i < 4; i++) {
      await play(w, "x");
      await pauseMonitor(w.env, owner(), id, w.deps);
      await resumeMonitor(w.env, owner(), id, w.deps);
    }
    expect(events(w)).toEqual(["email down", "email down", "email down", "email down"]);
  });

  it("starts over when it is pointed elsewhere", async () => {
    const w = alertWorld();
    const id = await site(w);
    await play(w, "x.x.x.");
    events(w);
    await updateMonitor(w.env, owner(), id, { url: "https://other.example/" }, w.deps);
    expect(await flapping(w, id)).toBe(false);
    await play(w, ".".repeat(40));
    expect(w.sent).toEqual([]);
  });

  it("does not say it settled when it has gone down again, or a day later", async () => {
    const w = alertWorld();
    const id = await site(w);
    const settled = async () => (await log("event = 'settled'")).map((row) => [row.status, row.error]);
    await play(w, "x.x.x.");
    w.answers.email = () => ({ status: "later", error: "The daily limit" });
    await play(w, ".".repeat(31));
    expect(await settled()).toEqual([["pending", "The daily limit"]]);
    await play(w, "x".repeat(61));
    expect(await settled()).toEqual([["skipped", "It went down again before this was sent"]]);
    await wipeAlerts();
    await insertChannel("email");
    project = await insertProject();
    delete w.answers.email;
    const other = await site(w);
    expect(other).not.toBe(id);
    await play(w, "x.x.x.");
    events(w);
    w.answers.email = () => ({ status: "later", error: "The daily limit" });
    await play(w, ".".repeat(31));
    delete w.answers.email;
    w.clock.advance(86_400);
    await play(w, "..");
    expect(w.sent).toEqual([]);
    expect(await settled()).toEqual([["skipped", "Too long ago"]]);
  });
});
