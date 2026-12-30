import { beforeEach, describe, expect, it } from "vitest";
import { runDueChecks } from "../src/services/checks";
import type { IncidentEvent } from "../src/services/incidents";
import { recordPing } from "../src/services/callbacks";
import { createMonitor, getMonitor } from "../src/services/monitors";
import { checkNow, endMonitorDeployment, endProjectDeployment, startMonitorDeployment, startProjectDeployment } from "../src/services/operate";
import { runDailyRollup } from "../src/services/rollups";
import { appError, count, env, fakeClock, fakeFetch, insertProject, owner, wipe } from "./helpers";

let project: string;
beforeEach(async () => {
  await wipe();
  project = await insertProject();
});

async function failing(fields: Record<string, unknown> = {}) {
  const clock = fakeClock();
  const events: string[] = [];
  const deps = {
    ...clock,
    fetcher: fakeFetch(() => new Response("", { status: 502 })).fetcher,
    onIncident: async (_: unknown, event: IncidentEvent) => void events.push(event.kind),
  };
  const add = async (projectId = project) =>
    (await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", project_id: projectId, ...fields }, deps)).id;
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await runDueChecks(env, deps);
      clock.advance(60);
    }
  };
  return { clock, deps, events, add, minutes, view: (id: string) => getMonitor(env, owner(), id, deps) };
}

describe("deployment mode", () => {
  it("records failures inside the window but opens nothing, and opens the incident after the window at the threshold", async () => {
    const w = await failing();
    const id = await w.add();
    expect(await startMonitorDeployment(env, owner(), id, undefined, w.deps)).toMatchObject({ deployment: { until: "2027-03-01T12:10:00.000Z", scope: "monitor" } });
    await w.minutes(10);
    expect(await count("checks", "ok = 0 AND deploying = 1")).toBe(10);
    expect(await w.view(id)).toMatchObject({ state: "pending", consecutive_failures: 0, deployment: null, incidents: [] });
    // 12:10: the window is over. The first failure counts one, the second opens the incident.
    await w.minutes(1);
    expect(await w.view(id)).toMatchObject({ consecutive_failures: 1, incidents: [] });
    await w.minutes(1);
    expect(await w.view(id)).toMatchObject({ state: "down", incidents: [{ opened_at: "2027-03-01T12:11:00.000Z" }] });
    expect(w.events).toEqual(["opened"]);
  });

  it("does not advance a count that had begun, and a pass inside the window still clears it", async () => {
    const w = await failing({ failure_threshold: 3 });
    const id = await w.add();
    await w.minutes(2);
    await startMonitorDeployment(env, owner(), id, 5, w.deps);
    await w.minutes(3);
    expect(await w.view(id)).toMatchObject({ consecutive_failures: 2 });
    await checkNow(env, owner(), id, { ...w.deps, fetcher: fakeFetch().fetcher });
    expect(await w.view(id)).toMatchObject({ consecutive_failures: 0, state: "up" });
  });

  it("ended early, normal rules resume at once", async () => {
    const w = await failing({ failure_threshold: 1 });
    const id = await w.add();
    await startMonitorDeployment(env, owner(), id, 60, w.deps);
    await w.minutes(2);
    expect(await count("incidents")).toBe(0);
    expect(await endMonitorDeployment(env, owner(), id, w.deps)).toMatchObject({ deployment: null });
    await w.minutes(1);
    expect(await count("incidents")).toBe(1);
  });

  it("on a project covers all its monitors, and only them", async () => {
    const w = await failing({ failure_threshold: 1 });
    const other = await insertProject();
    const [a, b, outside] = [await w.add(), await w.add(), await w.add(other)];
    expect(await startProjectDeployment(env, owner(), project, 30, w.deps)).toMatchObject({ deploying_until: "2027-03-01T12:30:00.000Z" });
    await w.minutes(2);
    expect(await w.view(a)).toMatchObject({ incidents: [], deployment: { scope: "project", until: "2027-03-01T12:30:00.000Z" } });
    expect(await w.view(b)).toMatchObject({ incidents: [] });
    expect((await w.view(outside)).state).toBe("down");
    // Ending the monitor's own does not end the project's.
    expect(await endMonitorDeployment(env, owner(), a, w.deps)).toMatchObject({ deployment: { scope: "project" } });
    expect(await endProjectDeployment(env, owner(), project, w.deps)).toMatchObject({ deploying_until: null });
    await w.minutes(1);
    expect(await count("incidents")).toBe(3);
  });

  it("is capped at 60 minutes, monitor and project alike", async () => {
    const w = await failing();
    const id = await w.add();
    for (const minutes of [61, 1000, 0, -1, 1.5, "10", true]) {
      expect((await appError(startMonitorDeployment(env, owner(), id, minutes, w.deps))).status, String(minutes)).toBe(400);
      expect((await appError(startProjectDeployment(env, owner(), project, minutes, w.deps))).status, String(minutes)).toBe(400);
    }
    expect(await w.view(id)).toMatchObject({ deployment: null });
    expect(await startMonitorDeployment(env, owner(), id, 60, w.deps)).toMatchObject({ deployment: { until: "2027-03-01T13:00:00.000Z" } });
    // Starting again counts from now; it does not add up.
    expect(await startMonitorDeployment(env, owner(), id, 60, w.deps)).toMatchObject({ deployment: { until: "2027-03-01T13:00:00.000Z" } });
  });

  it("covers a check that was under way when it started", async () => {
    const w = await failing({ failure_threshold: 1 });
    const id = await w.add();
    const { fetcher } = fakeFetch(async () => {
      w.clock.advance(5);
      await startMonitorDeployment(env, owner(), id, 10, w.deps);
      return new Response("", { status: 502 });
    });
    await runDueChecks(env, { ...w.deps, fetcher });
    expect(await count("incidents")).toBe(0);
    expect(await count("checks", "deploying = 1")).toBe(1);
  });

  it("an incident already open stays open, quietly", async () => {
    const w = await failing({ failure_threshold: 1 });
    const id = await w.add();
    await w.minutes(1);
    await startMonitorDeployment(env, owner(), id, 10, w.deps);
    await w.minutes(3);
    expect(w.events).toEqual(["opened"]);
    expect((await w.view(id)).state).toBe("down");
  });

  it("holds back a late callback until it ends", async () => {
    const w = await failing();
    const { id } = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, grace_seconds: 0, project_id: project }, w.deps);
    await startProjectDeployment(env, owner(), project, 5, w.deps);
    await w.minutes(5);
    expect(await count("incidents")).toBe(0);
    await w.minutes(1);
    expect(await w.view(id)).toMatchObject({ state: "late", incidents: [{ opened_at: "2027-03-01T12:05:00.000Z" }] });
  });

  it("is left out of the roll-up: its checks, and its part of an incident's downtime", async () => {
    const w = await failing({ failure_threshold: 1 });
    const id = await w.add();
    await w.minutes(5); // 12:00 to 12:04, down since 12:00
    await startMonitorDeployment(env, owner(), id, 10, w.deps); // 12:05 to 12:15
    await w.minutes(15); // 12:05 to 12:19
    await checkNow(env, owner(), id, { ...w.deps, fetcher: fakeFetch().fetcher }); // up at 12:20
    w.clock.set("2027-03-02T03:17:00.000Z");
    await runDailyRollup(env, w.deps);
    const row = await env.DB.prepare("SELECT * FROM daily_rollups WHERE monitor_id = ?").bind(id).first();
    // 21 checks, 10 of them deploying. 20 minutes down, 10 of them deploying.
    expect(row).toMatchObject({ day: "2027-03-01", checks: 11, failures: 10, downtime_seconds: 600 });
  });

  it("a monitor's own window that is over does not hide its project's", async () => {
    const w = await failing({ failure_threshold: 1 });
    const id = await w.add();
    await startMonitorDeployment(env, owner(), id, 1, w.deps);
    await startProjectDeployment(env, owner(), project, 30, w.deps);
    const job = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, grace_seconds: 0, project_id: project }, w.deps);
    await startMonitorDeployment(env, owner(), job.id, 1, w.deps);
    w.clock.advance(120);
    await w.minutes(3);
    expect(await count("checks", "deploying = 0")).toBe(0);
    expect(await count("incidents")).toBe(0);
    for (const monitor of [id, job.id]) expect(await w.view(monitor)).toMatchObject({ deployment: { scope: "project" } });
  });

  it("covers a monitor added to the project while it is on", async () => {
    const w = await failing({ failure_threshold: 1 });
    await startProjectDeployment(env, owner(), project, 10, w.deps);
    w.clock.advance(60);
    const id = await w.add();
    await w.minutes(3);
    expect(await w.view(id)).toMatchObject({ state: "pending", incidents: [], deployment: { scope: "project" } });
    await w.minutes(8);
    expect((await w.view(id)).state).toBe("down");
  });

  for (const scope of ["monitor", "project"] as const) {
    it(`an hourly monitor still failing when a ${scope}'s window ends is checked then, and every minute until it is settled`, async () => {
      for (const early of [false, true]) {
        await wipe();
        project = await insertProject();
        const w = await failing({ interval_seconds: 3600 });
        const id = await w.add();
        if (scope === "monitor") await startMonitorDeployment(env, owner(), id, 10, w.deps);
        else await startProjectDeployment(env, owner(), project, 10, w.deps);
        await w.minutes(early ? 4 : 10);
        expect(await count("checks")).toBe(1);
        if (early) await (scope === "monitor" ? endMonitorDeployment(env, owner(), id, w.deps) : endProjectDeployment(env, owner(), project, w.deps));
        const ended = w.clock.iso();
        await w.minutes(2);
        const seen = await w.view(id);
        expect(seen.checks.filter((check) => !check.deploying)).toHaveLength(2);
        expect(seen.checks[1]).toMatchObject({ checked_at: ended });
        // Two failures, the threshold: open one minute after the mode ended.
        expect(seen).toMatchObject({ state: "down", incidents: [{ closed_at: null }] });
        // Settled: back to once an hour.
        await w.minutes(30);
        expect(await count("checks")).toBe(3);
      }
    });
  }

  it("follows the end of the last window when it moves", async () => {
    const w = await failing({ interval_seconds: 3600 });
    const id = await w.add();
    await startProjectDeployment(env, owner(), project, 40, w.deps);
    await startMonitorDeployment(env, owner(), id, 5, w.deps);
    await w.minutes(10);
    expect(await w.view(id)).toMatchObject({ next_check_at: "2027-03-01T12:40:00.000Z" });
    await startProjectDeployment(env, owner(), project, 10, w.deps);
    expect(await w.view(id)).toMatchObject({ next_check_at: "2027-03-01T12:20:00.000Z" });
  });

  it("does not hurry a monitor that passed, or one that failed before any window", async () => {
    const w = await failing({ interval_seconds: 3600 });
    const id = await w.add();
    await startMonitorDeployment(env, owner(), id, 10, w.deps);
    await runDueChecks(env, { ...w.deps, fetcher: fakeFetch().fetcher });
    const other = await w.add(await insertProject());
    await w.minutes(20);
    for (const monitor of [id, other]) expect((await w.view(monitor)).checks).toHaveLength(1);
  });

  it("takes exactly its own minutes off the downtime, for an hourly monitor and a callback alike", async () => {
    const w = await failing({ interval_seconds: 3600, failure_threshold: 1 });
    const id = await w.add();
    const job = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, grace_seconds: 0, project_id: project }, w.deps);
    const to = async (time: string) => {
      w.clock.set(`2027-03-01T${time}:00.000Z`);
      await runDueChecks(env, w.deps);
    };
    await to("12:00");
    await recordPing(env, (job as { ingest_path: string }).ingest_path.slice("/in/".length), w.deps);
    await to("12:01"); // the callback is late from here
    await to("13:00");
    // Ten minutes in all, though the windows of monitor and project overlap and one is ended early.
    await startProjectDeployment(env, owner(), project, 8, w.deps);
    w.clock.advance(300);
    for (const monitor of [id, job.id]) await startMonitorDeployment(env, owner(), monitor, 30, w.deps);
    w.clock.advance(300);
    for (const monitor of [id, job.id]) await endMonitorDeployment(env, owner(), monitor, w.deps);
    await to("14:00");
    w.clock.set("2027-03-01T15:00:00.000Z");
    await checkNow(env, owner(), id, { ...w.deps, fetcher: fakeFetch().fetcher });
    await env.DB.prepare("UPDATE incidents SET closed_at = ?, close_reason = 'recovered' WHERE monitor_id = ?").bind(w.clock.iso(), job.id).run();
    w.clock.set("2027-03-02T03:17:00.000Z");
    await runDailyRollup(env, w.deps);
    const downtime = async (monitor: string) => (await env.DB.prepare("SELECT downtime_seconds AS n FROM daily_rollups WHERE monitor_id = ?").bind(monitor).first<{ n: number }>())!.n / 60;
    expect(await downtime(id)).toBe(180 - 10);
    expect(await downtime(job.id)).toBe(179 - 10);
  });
});
