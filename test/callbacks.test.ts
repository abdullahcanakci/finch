import { beforeEach, describe, expect, it } from "vitest";
import { recordPing } from "../src/services/callbacks";
import { runDueChecks } from "../src/services/checks";
import type { IncidentEvent } from "../src/services/incidents";
import { createMonitor, getMonitor, updateMonitor } from "../src/services/monitors";
import { pauseMonitor, resumeMonitor } from "../src/services/operate";
import { alertWorld, insertChannel, wipeAlerts } from "./alert-helpers";
import { call } from "./api-helpers";
import { count, dump, env, fakeClock, insertProject, owner } from "./helpers";

let project: string;
beforeEach(async () => {
  await wipeAlerts();
  project = await insertProject();
});

async function job(start: string, fields: Record<string, unknown>) {
  const clock = fakeClock(start);
  const events: IncidentEvent[] = [];
  const deps = { ...clock, onIncident: async (_: unknown, event: IncidentEvent) => void events.push(event) };
  const monitor = await createMonitor(env, owner(), { type: "callback", name: "Job", project_id: project, ...fields }, deps);
  if (monitor.type !== "callback") throw new Error("not a callback");
  const ingestId = monitor.ingest_path!.slice("/in/".length);
  return {
    id: monitor.id,
    ingestId,
    clock,
    deps,
    events,
    at: async (time: string, what: "run" | "ping") => {
      clock.set(time);
      await (what === "run" ? runDueChecks(env, deps) : recordPing(env, ingestId, deps));
      const view = await getMonitor(env, owner(), monitor.id, deps);
      if (view.type !== "callback") throw new Error("not a callback");
      return view;
    },
  };
}

describe("a callback goes late after its grace and recovers on a ping", () => {
  it("on an interval schedule, counting from creation and then from the last ping", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900, grace_seconds: 300 });
    expect((await j.at("2027-03-01T12:19:00.000Z", "run")).state).toBe("pending");
    expect(await j.at("2027-03-01T12:19:30.000Z", "ping")).toMatchObject({ state: "up", next_expected_at: "2027-03-01T12:34:30.000Z" });
    // Expected 12:34:30, grace until 12:39:30.
    expect(await j.at("2027-03-01T12:39:00.000Z", "run")).toMatchObject({ state: "up", incidents: [] });
    expect(await j.at("2027-03-01T12:40:00.000Z", "run")).toMatchObject({
      state: "late", state_since: "2027-03-01T12:40:00.000Z", next_expected_at: "2027-03-01T12:34:30.000Z", incidents: [{ cause: "No callback in time", closed_at: null }],
    });
    await j.at("2027-03-01T12:41:00.000Z", "run");
    expect(await count("incidents")).toBe(1);
    expect(await j.at("2027-03-01T12:45:00.000Z", "ping")).toMatchObject({
      state: "up", next_expected_at: "2027-03-01T13:00:00.000Z", incidents: [{ closed_at: "2027-03-01T12:45:00.000Z" }],
    });
    expect(j.events.map((event) => event.kind)).toEqual(["opened", "closed"]);
  });

  it("goes late when no ping ever came", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 60, grace_seconds: 0 });
    expect((await j.at("2027-03-01T12:01:00.000Z", "run")).state).toBe("late");
  });

  it("on a cron schedule, over a weekend", async () => {
    // 02:00 on weekdays; 5 March 2027 is a Friday.
    const j = await job("2027-03-04T12:00:00.000Z", { cron: "0 2 * * 1-5", grace_seconds: 600 });
    expect((await j.at("2027-03-05T02:09:00.000Z", "run")).state).toBe("pending");
    expect(await j.at("2027-03-05T02:09:30.000Z", "ping")).toMatchObject({ state: "up", next_expected_at: "2027-03-08T02:00:00.000Z" });
    expect((await j.at("2027-03-07T12:00:00.000Z", "run")).state).toBe("up");
    expect((await j.at("2027-03-08T02:09:00.000Z", "run")).state).toBe("up");
    expect((await j.at("2027-03-08T02:10:00.000Z", "run")).state).toBe("late");
    expect(await j.at("2027-03-08T05:00:00.000Z", "ping")).toMatchObject({ state: "up", next_expected_at: "2027-03-09T02:00:00.000Z" });
  });

  it("a second ping, a manual run or a slightly early one does not skip a cron occurrence", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { cron: "0 2 * * *", grace_seconds: 600 });
    const expected = async (time: string) => (await j.at(time, "ping")).next_expected_at;
    expect(await expected("2027-03-01T18:00:00.000Z")).toBe("2027-03-02T02:00:00.000Z");
    // The job's clock is 5 s ahead: this is the 02:00 run, not an extra one.
    expect(await expected("2027-03-02T01:59:55.000Z")).toBe("2027-03-03T02:00:00.000Z");
    expect(await expected("2027-03-02T02:00:30.000Z")).toBe("2027-03-03T02:00:00.000Z");
  });

  it("a job that starts early every day, within its grace, is never late", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { cron: "0 2 * * *", grace_seconds: 600 });
    for (const day of ["02", "03", "04"]) {
      expect((await j.at(`2027-03-${day}T01:59:15.000Z`, "ping")).next_expected_at).toBe(`2027-03-0${Number(day) + 1}T02:00:00.000Z`);
      expect((await j.at(`2027-03-${day}T02:10:00.000Z`, "run")).state).toBe("up");
    }
    // Earlier than the grace period it is an extra run.
    expect((await j.at("2027-03-05T01:49:00.000Z", "ping")).next_expected_at).toBe("2027-03-05T02:00:00.000Z");
  });

  it("an early ping after a missed day answers for the coming run, not the missed one", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { cron: "0 2 * * *", grace_seconds: 600 });
    expect((await j.at("2027-03-02T02:10:00.000Z", "run")).state).toBe("late");
    expect(await j.at("2027-03-03T01:59:15.000Z", "ping")).toMatchObject({ state: "up", next_expected_at: "2027-03-04T02:00:00.000Z" });
  });

  it("does not skip an occurrence of an every-minute job that reports late in its minute", async () => {
    const j = await job("2027-03-01T12:00:10.000Z", { cron: "* * * * *", grace_seconds: 60 });
    // Each answers for the minute it is in, which was still waited for.
    expect((await j.at("2027-03-01T12:01:31.000Z", "ping")).next_expected_at).toBe("2027-03-01T12:02:00.000Z");
    expect((await j.at("2027-03-01T12:02:31.000Z", "ping")).next_expected_at).toBe("2027-03-01T12:03:00.000Z");
    // The 12:03 run never reports.
    expect((await j.at("2027-03-01T12:04:00.000Z", "run")).state).toBe("late");
  });

  it("the early window is never more than half the gap", async () => {
    // Hourly with two hours of grace: a second ping at :20 is not the next hour's.
    const j = await job("2027-03-01T12:30:00.000Z", { cron: "0 * * * *", grace_seconds: 7200 });
    expect((await j.at("2027-03-01T13:00:05.000Z", "ping")).next_expected_at).toBe("2027-03-01T14:00:00.000Z");
    expect((await j.at("2027-03-01T13:20:00.000Z", "ping")).next_expected_at).toBe("2027-03-01T14:00:00.000Z");
    expect((await j.at("2027-03-01T13:40:00.000Z", "ping")).next_expected_at).toBe("2027-03-01T15:00:00.000Z");
  });

  it("a new schedule counts from the change", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 60, grace_seconds: 0 });
    await j.at("2027-03-01T12:05:00.000Z", "run");
    expect(await updateMonitor(env, owner(), j.id, { interval_seconds: 3600 }, j.deps)).toMatchObject({ state: "pending", next_expected_at: "2027-03-01T13:05:00.000Z" });
    expect(j.events.at(-1)).toMatchObject({ kind: "closed", reason: "changed" });
  });
});

describe("another grace period alone", () => {
  // Expected 12:10, late from 12:11.
  const late = async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 600, grace_seconds: 60 });
    await j.at("2027-03-01T12:00:00.000Z", "ping");
    expect((await j.at("2027-03-01T12:12:00.000Z", "run")).state).toBe("late");
    return { ...j, grace: (grace_seconds: number) => updateMonitor(env, owner(), j.id, { grace_seconds }, j.deps) };
  };
  const kinds = (events: IncidentEvent[]) => events.map((event) => (event.kind === "closed" ? event.reason : event.kind));

  it("leaves the incident to the next run, which closes it as recovered when it is no longer late", async () => {
    const j = await late();
    expect(await j.grace(1200)).toMatchObject({ state: "late", next_expected_at: "2027-03-01T12:10:00.000Z" });
    expect(await count("incidents", "closed_at IS NULL")).toBe(1);
    expect(await j.at("2027-03-01T12:13:00.000Z", "run")).toMatchObject({
      state: "up", state_since: "2027-03-01T12:13:00.000Z", next_expected_at: "2027-03-01T12:10:00.000Z", incidents: [{ closed_at: "2027-03-01T12:13:00.000Z" }],
    });
    expect(kinds(j.events)).toEqual(["opened", "recovered"]);
    // Not forgiven: the new deadline is 12:30.
    expect((await j.at("2027-03-01T12:29:00.000Z", "run")).state).toBe("up");
    expect((await j.at("2027-03-01T12:30:00.000Z", "run")).state).toBe("late");
    expect(await count("incidents")).toBe(2);
  });

  it("keeps the incident open when it is late by the new one as well", async () => {
    const j = await late();
    await j.grace(120);
    expect(await j.at("2027-03-01T12:13:00.000Z", "run")).toMatchObject({ state: "late", state_since: "2027-03-01T12:12:00.000Z", incidents: [{ closed_at: null }] });
    expect(kinds(j.events)).toEqual(["opened"]);
  });

  it("says pending, not up, when no ping ever came", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 60, grace_seconds: 0 });
    await j.at("2027-03-01T12:01:00.000Z", "run");
    await updateMonitor(env, owner(), j.id, { grace_seconds: 3600 }, j.deps);
    expect((await j.at("2027-03-01T12:02:00.000Z", "run")).state).toBe("pending");
  });

  it("makes it late sooner when it is shorter, and does not wake a paused one", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 600, grace_seconds: 3600 });
    await j.at("2027-03-01T12:00:00.000Z", "ping");
    expect((await j.at("2027-03-01T12:12:00.000Z", "run")).state).toBe("up");
    await updateMonitor(env, owner(), j.id, { grace_seconds: 60 }, j.deps);
    expect((await j.at("2027-03-01T12:13:00.000Z", "run")).state).toBe("late");
    await pauseMonitor(env, owner(), j.id, j.deps);
    expect(await updateMonitor(env, owner(), j.id, { grace_seconds: 0 }, j.deps)).toMatchObject({ state: "paused", next_expected_at: null });
    expect(await count("monitors", "next_check_at IS NOT NULL")).toBe(0);
  });

  it("tells the owner that it recovered, once", async () => {
    const world = alertWorld("2027-03-01T12:00:00.000Z");
    await insertChannel("email");
    const { id } = await createMonitor(env, owner(), { type: "callback", name: "Job", project_id: project, interval_seconds: 60, grace_seconds: 0 }, world.deps);
    await world.minute(2);
    expect(world.take()).toEqual(["email late"]);
    await updateMonitor(env, owner(), id, { grace_seconds: 3600 }, world.deps);
    await world.minute(3);
    expect(world.take()).toEqual(["email recovered"]);
  });
});

describe("recording pings", () => {
  it("writes nothing at all for an unknown id", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    await j.at("2027-03-01T12:01:00.000Z", "ping");
    const before = await dump();
    expect(before).toContain(j.ingestId);
    for (const id of ["nope", "", crypto.randomUUID(), `${j.ingestId}x`, j.ingestId.toLowerCase() + "_", "%", "' OR 1=1 --", "x".repeat(5000)]) {
      await recordPing(env, id, j.deps);
      if (id && !/[/' ]/.test(id)) await call(`/in/${id}`, { auth: false });
    }
    expect(await dump()).toBe(before);
    // The comparison is not blind: a known id does change it.
    await j.at("2027-03-01T12:02:00.000Z", "ping");
    expect(await dump()).not.toBe(before);
  });

  it("keeps at most one row per 10 seconds, and still notices every ping", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    for (let second = 0; second < 30; second++) {
      const view = await j.at(`2027-03-01T12:00:${String(second).padStart(2, "0")}.000Z`, "ping");
      expect(view.last_checked_at).toBe(j.clock.iso());
    }
    expect(await count("pings")).toBe(3);
    await Promise.all(Array.from({ length: 10 }, () => j.at("2027-03-01T13:00:00.000Z", "ping")));
    expect(await count("pings")).toBe(4);
  });

  it("limits rows per monitor, not over all of them", async () => {
    const a = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    const b = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    for (const j of [a, b, a, b]) await j.at("2027-03-01T12:00:05.000Z", "ping");
    expect(await count("pings", "monitor_id = ?", a.id)).toBe(1);
    expect(await count("pings", "monitor_id = ?", b.id)).toBe(1);
  });

  it("records with one slash after the id", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    expect((await call(`/in/${j.ingestId}//`, { auth: false })).status).toBe(200);
    expect(await count("pings")).toBe(0);
    expect((await call(`/in/${j.ingestId}/`, { auth: false })).status).toBe(200);
    expect(await count("pings")).toBe(1);
  });

  it("records through the public route", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 900 });
    for (const method of ["GET", "POST"]) expect((await call(`/in/${j.ingestId}`, { method, auth: false })).status).toBe(200);
    expect(await count("pings")).toBe(1);
    expect((await getMonitor(env, owner(), j.id)).state).toBe("up");
  });

  it("only records a paused monitor's ping; its schedule starts again on resume", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 60, grace_seconds: 0 });
    await pauseMonitor(env, owner(), j.id, j.deps);
    expect(await j.at("2027-03-01T12:30:00.000Z", "ping")).toMatchObject({
      state: "paused", next_expected_at: null, last_checked_at: "2027-03-01T12:30:00.000Z", pings: ["2027-03-01T12:30:00.000Z"],
    });
    expect((await j.at("2027-03-01T12:40:00.000Z", "run")).incidents).toEqual([]);
    expect(await resumeMonitor(env, owner(), j.id, j.deps)).toMatchObject({ state: "pending", next_expected_at: "2027-03-01T12:41:00.000Z" });
  });

  it("two overlapping runs open one late incident", async () => {
    const j = await job("2027-03-01T12:00:00.000Z", { interval_seconds: 60, grace_seconds: 0 });
    j.clock.advance(120);
    await Promise.all([runDueChecks(env, j.deps), runDueChecks(env, j.deps), runDueChecks(env, j.deps)]);
    expect(await count("incidents")).toBe(1);
    expect(j.events.filter((event) => event.kind === "opened")).toHaveLength(1);
  });
});
