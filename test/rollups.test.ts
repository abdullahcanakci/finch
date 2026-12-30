import { beforeEach, describe, expect, it, vi } from "vitest";
import { percentile, runDailyRollup, uncovered } from "../src/services/rollups";
import { callback, count, env, fakeClock, insert, insertMonitor, insertProject, newId, wipe } from "./helpers";
import { insertChannel, log } from "./alert-helpers";

let project: string;
beforeEach(async () => {
  await wipe();
  project = await insertProject();
});

const clock = fakeClock("2027-03-10T03:17:00.000Z");
const run = (time = "2027-03-10T03:17:00.000Z") => (clock.set(time), runDailyRollup(env, clock));
const check = (monitor_id: string, checked_at: string, row: Record<string, unknown> = {}) =>
  insert("checks", { monitor_id, checked_at, ok: 1, status_code: 200, duration_ms: 100, ...row });
const rows = async (monitor: string) =>
  (await env.DB.prepare("SELECT * FROM daily_rollups WHERE monitor_id = ? ORDER BY day").bind(monitor).all<Record<string, unknown>>()).results.map(({ monitor_id: _, ...row }) => row);
const site = (created_at: string) => insertMonitor(project, { created_at });

describe("the daily roll-up", () => {
  it("counts checks and failures, times the passes, and measures downtime from incidents", async () => {
    const id = await site("2027-03-09T00:00:00.000Z");
    for (let i = 1; i <= 20; i++) await check(id, `2027-03-09T10:${String(i).padStart(2, "0")}:00.000Z`, { duration_ms: i * 10 });
    await check(id, "2027-03-09T11:00:00.000Z", { ok: 0, duration_ms: 10_000 });
    await check(id, "2027-03-09T11:01:00.000Z", { ok: 0, duration_ms: 1, deploying: 1 });
    await check(id, "2027-03-10T00:00:00.000Z", { ok: 0 });
    await insert("incidents", { id: "a", monitor_id: id, opened_at: "2027-03-09T11:30:00.000Z", closed_at: "2027-03-09T11:45:00.000Z", close_reason: "recovered", cause: "x" });
    await insert("incidents", { id: "b", monitor_id: id, opened_at: "2027-03-09T23:50:00.000Z", closed_at: "2027-03-10T01:00:00.000Z", close_reason: "recovered", cause: "x" });
    await run();
    expect(await rows(id)).toEqual([{ day: "2027-03-09", checks: 21, failures: 1, downtime_seconds: 25 * 60, watched_seconds: 86_400, median_ms: 100, p95_ms: 190 }]);
  });

  it("splits an incident over the days it covers, also while it is open", async () => {
    const id = await site("2027-03-07T00:00:00.000Z");
    await insert("incidents", { id: "c", monitor_id: id, opened_at: "2027-03-07T23:00:00.000Z", cause: "x" });
    await run();
    expect((await rows(id)).map((row) => row.downtime_seconds)).toEqual([3600, 86_400, 86_400]);
  });

  it("counts a callback's pings and misses", async () => {
    const id = await insertMonitor(project, callback({ created_at: "2027-03-09T00:00:00.000Z", first_ping_at: "2027-03-09T01:00:00.000Z" }));
    for (const hour of ["01", "02", "04"]) await insert("pings", { monitor_id: id, received_at: `2027-03-09T${hour}:00:00.000Z` });
    await insert("incidents", { id: "d", monitor_id: id, opened_at: "2027-03-09T03:05:00.000Z", closed_at: "2027-03-09T04:00:00.000Z", close_reason: "recovered", cause: "x" });
    await run();
    expect(await rows(id)).toEqual([{ day: "2027-03-09", checks: 4, failures: 1, downtime_seconds: 55 * 60, watched_seconds: 23 * 3600, median_ms: null, p95_ms: null }]);
  });

  it("run twice for the same day changes nothing", async () => {
    const id = await site("2027-03-08T12:00:00.000Z");
    await check(id, "2027-03-09T10:00:00.000Z");
    await run();
    const before = await rows(id);
    expect(before).toHaveLength(2);
    await run();
    await Promise.all([run(), run()]);
    expect(await rows(id)).toEqual(before);
  });

  it("catches up the days it missed, but not today or days before the monitor", async () => {
    const id = await site("2027-03-01T15:00:00.000Z");
    await check(id, "2027-03-04T10:00:00.000Z");
    await check(id, "2027-03-05T10:00:00.000Z", { ok: 0 });
    await run("2027-03-03T03:17:00.000Z");
    expect((await rows(id)).map((row) => row.day)).toEqual(["2027-03-01", "2027-03-02"]);
    await run("2027-03-07T03:17:00.000Z");
    expect((await rows(id)).map((row) => [row.day, row.checks, row.failures])).toEqual([
      ["2027-03-01", 0, 0], ["2027-03-02", 0, 0], ["2027-03-03", 0, 0], ["2027-03-04", 1, 0], ["2027-03-05", 1, 1], ["2027-03-06", 0, 0],
    ]);
  });

  it("bounds a long catch-up, oldest days first, and finishes it in later runs while retention goes on", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await site("2027-03-05T00:00:00.000Z"));
    await check(ids[0]!, "2027-01-01T00:00:00.000Z");
    const limited = { ...clock, rollupLimit: 7 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    clock.set("2027-03-10T03:17:00.000Z");
    const days = async () => (await env.DB.prepare("SELECT day, COUNT(*) AS n FROM daily_rollups GROUP BY day ORDER BY day").all<{ day: string; n: number }>()).results.map(({ day, n }) => [day.slice(8), n]);
    const batch = vi.spyOn(env.DB, "batch");
    await runDailyRollup(env, limited);
    // Seven reads, a write, a round of deletes.
    expect(batch).toHaveBeenCalledTimes(9);
    batch.mockRestore();
    expect(await days()).toEqual([["05", 3], ["06", 3], ["07", 1]]);
    expect(await count("checks")).toBe(0);
    await runDailyRollup(env, limited);
    await runDailyRollup(env, limited);
    expect(await days()).toEqual([["05", 3], ["06", 3], ["07", 3], ["08", 3], ["09", 3]]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("a roll-up that fails does not hold up retention", async () => {
    const id = await site("2027-03-09T00:00:00.000Z");
    await check(id, "2027-01-01T00:00:00.000Z");
    const spy = vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is down"));
    await expect(run()).rejects.toThrow("D1 is down");
    spy.mockRestore();
    expect(await count("checks")).toBe(0);
  });

  const pause = (monitor_id: string, started_at: string, ended_at: string | null) => insert("pauses", { id: newId(), monitor_id, started_at, ended_at });
  const DAYS = async (id: string) => (await rows(id)).map((row) => [String(row.day).slice(8), row.watched_seconds]);

  it("writes no row for a day paused all through, whatever the type, and leaves pauses and deployment mode out of the time watched", async () => {
    const created_at = "2027-03-04T00:00:00.000Z";
    for (const make of [() => site(created_at), () => insertMonitor(project, callback({ created_at, first_ping_at: created_at }))]) {
      const id = await make();
      await pause(id, "2027-03-05T18:00:00.000Z", "2027-03-07T06:00:00.000Z");
      await pause(id, "2027-03-09T12:00:00.000Z", null);
      await insert("deployments", { id: newId(), monitor_id: id, started_at: "2027-03-04T10:00:00.000Z", ends_at: "2027-03-04T11:00:00.000Z" });
      await insert("incidents", { id: newId(), monitor_id: id, opened_at: "2027-03-04T10:30:00.000Z", closed_at: "2027-03-04T11:30:00.000Z", close_reason: "recovered", cause: "x" });
      await run();
      expect(await DAYS(id)).toEqual([["04", 23 * 3600], ["05", 18 * 3600], ["07", 18 * 3600], ["08", 86_400], ["09", 12 * 3600]]);
      expect((await rows(id))[0]!.downtime_seconds).toBe(1800);
    }
  });

  it("writes nothing for a callback before its first ping ever, and no more than its share of that day", async () => {
    const never = await insertMonitor(project, callback({ created_at: "2027-03-01T00:00:00.000Z" }));
    const id = await insertMonitor(project, callback({ created_at: "2027-03-01T00:00:00.000Z", first_ping_at: "2027-03-08T18:00:00.000Z" }));
    await insert("incidents", { id: newId(), monitor_id: id, opened_at: "2027-03-02T00:00:00.000Z", closed_at: "2027-03-08T18:00:00.000Z", close_reason: "recovered", cause: "x" });
    await run();
    expect(await rows(never)).toEqual([]);
    expect(await DAYS(id)).toEqual([["08", 6 * 3600], ["09", 86_400]]);
    expect((await rows(id)).map((row) => row.downtime_seconds)).toEqual([0, 0]);
  });

  it("days without a row do not use up the limit of a run", async () => {
    const paused = await site("2027-03-01T00:00:00.000Z");
    await pause(paused, "2027-03-01T00:00:00.000Z", null);
    await insertMonitor(project, callback({ created_at: "2027-03-01T00:00:00.000Z" }));
    const id = await site("2027-03-08T00:00:00.000Z");
    clock.set("2027-03-10T03:17:00.000Z");
    await runDailyRollup(env, { ...clock, rollupLimit: 2 });
    expect((await DAYS(id)).map(([day]) => day)).toEqual(["08", "09"]);
  });

  it("skips certificate monitors", async () => {
    const id = await insertMonitor(project, { type: "certificate", created_at: "2027-03-01T00:00:00.000Z" });
    await run();
    expect(await rows(id)).toEqual([]);
  });
});

describe("retention", () => {
  it("deletes checks and pings after 30 days and roll-ups after 400, and never recounts a day it has emptied", async () => {
    const id = await site("2025-01-01T00:00:00.000Z");
    const job = await insertMonitor(project, callback());
    const [kept, gone] = ["2027-02-08T03:18:00.000Z", "2027-02-08T03:16:00.000Z"];
    for (const time of [kept, gone]) {
      await check(id, time);
      await insert("pings", { monitor_id: job, received_at: time });
    }
    const rollup = (day: string) => insert("daily_rollups", { monitor_id: id, day, checks: 1440, failures: 3, downtime_seconds: 60 });
    // 10 March 2027 less 400 days is 3 February 2026.
    for (const day of ["2026-02-02", "2026-02-03", "2027-02-08"]) await rollup(day);
    await run();
    expect(await count("checks")).toBe(1);
    expect(await count("pings")).toBe(1);
    const left = await rows(id);
    expect(left[0]).toMatchObject({ day: "2026-02-03" });
    expect(left[1]).toMatchObject({ day: "2027-02-08", checks: 1440 });
    // 9 February on: the first day whose raw rows are all inside the 30 days.
    expect(left[2]).toMatchObject({ day: "2027-02-09" });
    expect(left).toHaveLength(2 + 29);
  });

  it("keeps a pause for 30 days after it ended, and one that goes on for as long as it does", async () => {
    const id = await site("2025-01-01T00:00:00.000Z");
    const ends = ["2027-02-08T03:16:00.000Z", "2027-02-08T03:18:00.000Z", null];
    for (const [i, ended_at] of ends.entries()) await insert("pauses", { id: `pause-${i}`, monitor_id: id, started_at: "2026-01-01T00:00:00.000Z", ended_at });
    await run();
    expect((await env.DB.prepare("SELECT id FROM pauses ORDER BY id").all<{ id: string }>()).results.map((row) => row.id)).toEqual(["pause-1", "pause-2"]);
  });

  it("keeps the alert log for 400 days", async () => {
    const id = await site("2025-01-01T00:00:00.000Z");
    const channel_id = await insertChannel("email");
    for (const [step, created_at] of ["2026-02-03T03:16:00.000Z", "2026-02-03T03:18:00.000Z"].entries()) {
      await insert("alert_log", { id: `log-${step}`, monitor_id: id, subject: "x", event: "down", channel_id, step, created_at });
    }
    await run();
    expect((await log(`monitor_id = '${id}'`)).map((row) => row.step)).toEqual([1]);
  });
});

describe("roll-up arithmetic", () => {
  it("takes percentiles by nearest rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
  });
  it("subtracts one set of spans from another", () => {
    expect(uncovered([[0, 10], [20, 30]], [[5, 25]])).toBe(10);
    expect(uncovered([[0, 10]], [[20, 30]])).toBe(10);
    expect(uncovered([[0, 100]], [[50, 60], [10, 30], [20, 25], [20, 40]])).toBe(60);
    expect(uncovered([[10, 20]], [[0, 30]])).toBe(0);
  });
});
