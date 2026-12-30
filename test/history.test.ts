import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAttention } from "../src/services/attention";
import { getHistory, MAX_OUTAGES } from "../src/services/history";
import { getMonitor } from "../src/services/monitors";
import { json } from "./api-helpers";
import { appError, callback, env, fakeClock, insert, insertMonitor, insertProject, newId, owner, wipe } from "./helpers";

const clock = fakeClock();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(clock.now() + offsetMs).toISOString();

let project: string;
beforeEach(async () => {
  await wipe();
  project = await insertProject();
});

const CONFIG = JSON.stringify({ url: "https://site.example/", failure_threshold: 2 });
const site = (row: Record<string, unknown> = {}) =>
  insertMonitor(project, { type: "http", interval_seconds: 60, config: CONFIG, state: "up", created_at: at(-90 * DAY), last_checked_at: at(0), ...row });
const incident = (monitor_id: string, from: number, to: number | null) =>
  insert("incidents", { id: newId(), monitor_id, opened_at: at(from), closed_at: to === null ? null : at(to), close_reason: to === null ? null : "recovered", cause: "HTTP 503" });
const check = (monitor_id: string, offset: number, duration_ms: number, ok = 1) => insert("checks", { monitor_id, checked_at: at(offset), ok, status_code: ok ? 200 : 503, duration_ms });

describe("uptime", () => {
  const detail = async (id: string) => getMonitor(env, owner(), id, clock);
  const day = async (id: string) => (await getAttention(env, owner(), {}, clock)).quiet.concat((await getAttention(env, owner(), {}, clock)).now).find((item) => item.monitor_id === id)!.uptime_24h;

  it("is the share of the time no incident was open, over 30 days and over 24 hours", async () => {
    const id = await site();
    expect((await detail(id)).uptime_30d).toBe(1);
    expect(await day(id)).toBe(1);
    await incident(id, -40 * DAY, -20 * DAY); // 10 of its days are in the window
    await incident(id, -2 * HOUR, -HOUR);
    expect((await detail(id)).uptime_30d).toBeCloseTo(1 - (10 * 24 + 1) / 720, 8);
    expect(await day(id)).toBeCloseTo(23 / 24, 8);
  });

  it("counts an open incident up to now, and a young monitor from when it was made", async () => {
    const id = await site({ created_at: at(-4 * HOUR), state: "down" });
    await incident(id, -HOUR, null);
    expect((await detail(id)).uptime_30d).toBeCloseTo(0.75, 8);
    expect(await day(id)).toBeCloseTo(0.75, 8);
  });

  it("leaves out deployment windows, the monitor's and its project's", async () => {
    const id = await site({ created_at: at(-4 * HOUR) });
    await incident(id, -2 * HOUR, -HOUR);
    await insert("deployments", { id: newId(), monitor_id: id, started_at: at(-2 * HOUR), ends_at: at(-1.5 * HOUR) });
    await insert("deployments", { id: newId(), project_id: project, started_at: at(-4 * HOUR), ends_at: at(-3.5 * HOUR) });
    expect((await detail(id)).uptime_30d).toBeCloseTo(1 - 0.5 / 3, 8);
  });

  it("leaves out the time it was paused, and is unknown when that is all there is", async () => {
    const id = await site({ created_at: at(-4 * HOUR) });
    await incident(id, -2 * HOUR, -HOUR);
    await insert("pauses", { id: newId(), monitor_id: id, started_at: at(-4 * HOUR), ended_at: at(-2 * HOUR) });
    expect((await detail(id)).uptime_30d).toBeCloseTo(0.5, 8);
    await env.DB.prepare("UPDATE pauses SET ended_at = NULL").run();
    expect((await detail(id)).uptime_30d).toBeNull();
  });

  it("of a callback counts from its first ping", async () => {
    const id = await insertMonitor(project, callback({ created_at: at(-90 * DAY), last_checked_at: at(0), first_ping_at: at(-4 * HOUR) }));
    await incident(id, -10 * DAY, -4 * HOUR);
    await incident(id, -HOUR, null);
    expect((await detail(id)).uptime_30d).toBeCloseTo(0.75, 8);
  });

  it("is unknown before the first check, and for a certificate", async () => {
    const id = await site({ last_checked_at: null, state: "pending" });
    expect((await detail(id)).uptime_30d).toBeNull();
    const certificate = await insertMonitor(project, { type: "certificate", config: '{"host":"www.site.example"}', last_checked_at: at(0) });
    expect(await detail(certificate)).toMatchObject({ uptime_30d: null, pings_30d: null });
  });

  it("counts a callback's pings of 30 days, and those that were late", async () => {
    const id = await insertMonitor(project, callback({ created_at: at(-90 * DAY), last_checked_at: at(0) }));
    for (const offset of [-31 * DAY, -2 * DAY, -DAY, 0]) await insert("pings", { monitor_id: id, received_at: at(offset) });
    await incident(id, -35 * DAY, -34 * DAY);
    await incident(id, -3 * DAY, -2 * DAY);
    expect((await detail(id)).pings_30d).toEqual({ received: 3, missed: 1 });
  });
});

describe("the attention list, for the dashboard", () => {
  it("tells how a certificate is apart from the HTTP monitor that watches it, and marks a flapping one", async () => {
    const read = { certificate: JSON.stringify({ state: "read", checked_at: at(0) }) };
    await site({ name: "both", state: "down", flapping_id: "x", ...read, certificate_expires_at: at(3 * DAY) });
    await site({ name: "fine", ...read, certificate_expires_at: at(25 * DAY) });
    const list = await getAttention(env, owner(), {}, clock);
    expect(list.coming_up.map((item) => [item.name, item.about, item.state, item.certificate_state, item.uptime_24h])).toEqual([
      ["both", "certificate", "down", "expiring", null],
      ["fine", "certificate", "up", "valid", null],
    ]);
    expect(list.quiet.map((item) => [item.name, item.certificate_state, item.flapping, item.uptime_24h])).toEqual([["both", null, true, 1], ["fine", null, false, 1]]);
  });
});

describe("response times", () => {
  it("gives the median of each step, its failures, and the outages in the window", async () => {
    const id = await site();
    for (const [offset, ms, ok] of [[-7 * HOUR, 9000, 1], [-HOUR, 100, 1], [-HOUR + MIN, 300, 1], [-HOUR + 2 * MIN, 200, 1], [-9 * MIN, 5000, 0], [-3 * MIN, 400, 1]] as const) await check(id, offset, ms, ok);
    await incident(id, -30 * HOUR, -29 * HOUR);
    await incident(id, -9 * MIN, -3 * MIN);
    const history = await getHistory(env, owner(), id, 6, clock);
    expect(history).toEqual({
      from: at(-6 * HOUR), to: at(0), step_seconds: 180, median_ms: 200,
      points: [
        { at: at(-HOUR), ms: 200, checks: 3, failures: 0 },
        { at: at(-9 * MIN), ms: null, checks: 1, failures: 1 },
        { at: at(-3 * MIN), ms: 400, checks: 1, failures: 0 },
      ],
      outages: [{ from: at(-9 * MIN), to: at(-3 * MIN) }],
      outages_total: 1,
    });
  });

  it("gives the latest outages only, oldest first, and says how many there were", async () => {
    const id = await site();
    const started = (i: number) => at(-(i + 1) * 10 * MIN);
    await env.DB.batch(Array.from({ length: MAX_OUTAGES + 30 }, (_, i) =>
      env.DB.prepare("INSERT INTO incidents (id, monitor_id, opened_at, closed_at, close_reason, cause) VALUES (?, ?, ?, ?, 'recovered', 'x')").bind(newId(), id, started(i), at(-(i + 1) * 10 * MIN + MIN))));
    const batch = vi.spyOn(env.DB, "batch");
    const history = await getHistory(env, owner(), id, 168, clock);
    // Limited by the query, not after loading them all.
    expect((await batch.mock.results[0]!.value)[1].results).toHaveLength(MAX_OUTAGES);
    batch.mockRestore();
    expect(history.outages_total).toBe(MAX_OUTAGES + 30);
    expect(history.outages).toHaveLength(MAX_OUTAGES);
    expect([history.outages[0]!.from, history.outages.at(-1)!.from]).toEqual([started(MAX_OUTAGES - 1), started(0)]);
  });

  it("never has a step shorter than the monitor's interval", async () => {
    expect((await getHistory(env, owner(), await site({ interval_seconds: 3600 }), 1, clock)).step_seconds).toBe(3600);
    expect((await getHistory(env, owner(), await site(), 1, clock)).step_seconds).toBe(60);
  });

  it("refuses another window, and a monitor without response times", async () => {
    expect((await appError(getHistory(env, owner(), await site(), 5, clock))).message).toBe("hours is one of 1, 6, 24, 168");
    expect((await appError(getHistory(env, owner(), await insertMonitor(project, callback()), 6, clock))).status).toBe(400);
  });

  it("is served by the panel's API, for six hours unless told otherwise", async () => {
    const id = await site();
    const six = await json(`/admin/api/monitors/${id}/history`);
    expect(six).toMatchObject({ status: 200, body: { history: { step_seconds: 180, points: [], median_ms: null } } });
    expect((await json(`/admin/api/monitors/${id}/history?hours=24`)).body.history.step_seconds).toBe(720);
    expect((await json(`/admin/api/monitors/${id}/history?hours=x`)).status).toBe(400);
  });
});
