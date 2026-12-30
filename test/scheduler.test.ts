import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUDGET_MS, claimOne, CONCURRENCY, type FinishedCheck, recordResult, runDueChecks } from "../src/services/checks";
import { acknowledgeIncident, type IncidentEvent, listIncidents } from "../src/services/incidents";
import { sweepAlerts } from "../src/services/alerts";
import { createMonitor, getMonitor, updateMonitor } from "../src/services/monitors";
import { checkNow, pauseMonitor, resumeMonitor } from "../src/services/operate";
import { updateAlertRules } from "../src/services/rules";
import { alertWorld, insertChannel, log, wipeAlerts } from "./alert-helpers";
import { appError, count, env, fakeClock, fakeFetch, insertProject, owner } from "./helpers";

let project: string;
beforeEach(async () => {
  await wipeAlerts();
  project = await insertProject();
});

type Clock = ReturnType<typeof fakeClock>;
const site = async (clock: Clock, fields: Record<string, unknown> = {}) =>
  (await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", project_id: project, ...fields }, clock)).id;
const view = (id: string, clock: Clock) => getMonitor(env, owner(), id, clock);

/** Deps whose target answers `status`, and the incident events seen. */
function world(clock: Clock) {
  const events: IncidentEvent[] = [];
  const state = { status: 200, events, kinds: () => events.map((event) => event.kind) };
  const { fetcher, calls } = fakeFetch(() => new Response("", { status: state.status }));
  const deps = { ...clock, fetcher, onIncident: async (_: unknown, event: IncidentEvent) => void events.push(event) };
  const minute = async () => {
    clock.advance(60);
    return runDueChecks(env, deps);
  };
  return Object.assign(state, { deps, calls, minute });
}

describe("incidents", () => {
  it("an HTTP monitor goes down after two failures, not one, and recovers on the first pass", async () => {
    const clock = fakeClock();
    const w = world(clock);
    const id = await site(clock);
    await runDueChecks(env, w.deps);
    expect(await view(id, clock)).toMatchObject({ state: "up", state_since: clock.iso(), last_result: { ok: true, status: 200 } });

    w.status = 500;
    await w.minute();
    expect(await view(id, clock)).toMatchObject({ state: "up", consecutive_failures: 1, incidents: [] });
    await w.minute();
    const openedAt = clock.iso();
    expect(await view(id, clock)).toMatchObject({ state: "down", state_since: openedAt, incidents: [{ opened_at: openedAt, closed_at: null, cause: "HTTP 500" }] });
    await w.minute();
    expect(await count("incidents")).toBe(1);

    w.status = 200;
    await w.minute();
    expect(await view(id, clock)).toMatchObject({ state: "up", consecutive_failures: 0, incidents: [{ opened_at: openedAt, closed_at: clock.iso() }] });
    expect(w.kinds()).toEqual(["opened", "closed"]);
    expect(w.events[1]).toMatchObject({ reason: "recovered" });
  });

  it("a pass between two failures starts the count again", async () => {
    const clock = fakeClock();
    const w = world(clock);
    await site(clock);
    for (const status of [500, 200, 500, 200, 500]) {
      w.status = status;
      await w.minute();
    }
    expect(await count("incidents")).toBe(0);
  });

  it("alerts again about what is still open by the alert rules, whatever the monitor's own interval", async () => {
    const w = alertWorld();
    await insertChannel("email");
    await updateAlertRules(env, owner(), { down_repeat_minutes: 5 });
    w.status = 500;
    await site(w.clock, { interval_seconds: 3600, failure_threshold: 1 });
    await w.minute(16);
    expect(await count("checks")).toBe(1);
    expect((await log()).map((row) => [row.event, row.step, row.status])).toEqual([0, 1, 2, 3].map((step) => ["down", step, "sent"]));
  });

  it("can be acknowledged while open; the first time counts", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    await site(clock, { failure_threshold: 1 });
    await w.minute();
    const [incident] = await listIncidents(env, owner(), { open: true });
    const at = clock.iso();
    expect(await acknowledgeIncident(env, owner(), incident!.id, clock)).toEqual({ ...incident, acknowledged_at: at });
    clock.advance(60);
    expect((await acknowledgeIncident(env, owner(), incident!.id, clock)).acknowledged_at).toBe(at);
    w.status = 200;
    await w.minute();
    expect((await appError(acknowledgeIncident(env, owner(), incident!.id, clock))).status).toBe(409);
    expect((await appError(acknowledgeIncident(env, owner(), "nope", clock))).status).toBe(404);
    expect(await listIncidents(env, owner(), { open: true })).toEqual([]);
    expect(await listIncidents(env, owner(), { open: false })).toHaveLength(1);
  });

  it("a failing hook does not stop the monitoring", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const id = await site(clock, { failure_threshold: 1 });
    clock.advance(60);
    await runDueChecks(env, { ...w.deps, onIncident: async () => { throw new Error("mail is down"); } });
    expect((await view(id, clock)).state).toBe("down");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("the schedule", () => {
  it("checks a one-minute monitor every minute though the trigger's timing wobbles", async () => {
    const clock = fakeClock("2027-03-01T12:00:00.500Z");
    const w = world(clock);
    const id = await site(clock);
    for (const second of ["12:00:00.900", "12:01:00.200", "12:02:01.700", "12:03:00.000"]) {
      clock.set(`2027-03-01T${second}Z`);
      await runDueChecks(env, w.deps);
    }
    expect(w.calls).toHaveLength(4);
    // The exact shape toISOString() writes: due times are compared as text.
    expect(await view(id, clock)).toMatchObject({ next_check_at: "2027-03-01T12:04:00.000Z" });
  });

  it("two overlapping runs open one incident and never run the same due check twice", async () => {
    const clock = fakeClock();
    const w = world(clock);
    for (let i = 0; i < 10; i++) await site(clock, { url: `https://site${i}.example/`, failure_threshold: 1 });
    // No answer until both runs have started checks, so they truly overlap.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { fetcher, calls } = fakeFetch(async () => {
      if (calls.length === 2 * CONCURRENCY || calls.length === 10) release();
      await gate;
      return new Response("", { status: 500 });
    });
    const deps = { ...w.deps, fetcher };
    const [a, b] = await Promise.all([runDueChecks(env, deps), runDueChecks(env, deps)]);
    expect([a.checked > 0, b.checked > 0]).toEqual([true, true]);
    expect(a.checked + b.checked).toBe(10);
    expect(new Set(calls.map((call) => call.url)).size).toBe(10);
    expect(calls).toHaveLength(10);
    expect(await count("checks")).toBe(10);
    expect(await count("incidents")).toBe(10);
    expect(w.kinds().filter((kind) => kind === "opened")).toHaveLength(10);
  });

  it("two results for one monitor at once open one incident", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const id = await site(clock, { failure_threshold: 1 });
    await Promise.all([runDueChecks(env, w.deps), checkNow(env, owner(), id, w.deps), checkNow(env, owner(), id, w.deps)]);
    expect(await count("incidents")).toBe(1);
    expect(w.kinds().filter((kind) => kind === "opened")).toHaveLength(1);
  });

  it("with every target timing out, a run stops within its budget and the next run picks up the rest", async () => {
    const clock = fakeClock();
    const total = 40;
    // Each due a second after the one before, and created in an order that is neither first nor last.
    const urls = Array.from({ length: total }, (_, i) => `https://site${i}.example/`);
    for (const i of urls.keys()) {
      const age = (i * 7) % total;
      clock.set(new Date(Date.parse("2027-03-01T11:58:00.000Z") + age * 1000).toISOString());
      await site(clock, { url: urls[age], interval_seconds: 3600 });
    }
    clock.set("2027-03-01T12:00:00.000Z");
    // Six checks wait side by side; when all lanes are waiting (or no more come), their 10 s pass at once.
    let waiting: (() => void)[] = [];
    let mostAtOnce = 0;
    const pass = () => {
      if (!waiting.length) return;
      clock.advance(10);
      for (const wake of waiting.splice(0)) wake();
    };
    const { fetcher, calls } = fakeFetch(
      () =>
        new Promise<Response>((_, reject) => {
          waiting.push(() => reject(new DOMException("The operation was aborted", "AbortError")));
          mostAtOnce = Math.max(mostAtOnce, waiting.length);
          if (waiting.length === CONCURRENCY || calls.length === total) pass();
        }),
    );
    const deps = { ...clock, fetcher };
    const started = clock.now();
    const first = await runDueChecks(env, deps);
    expect(first.outOfTime).toBe(true);
    // Starts at 0, 10, 20, 30 and 40 s: 30 checks, over in 50 s.
    expect(first.checked).toBe(30);
    expect(clock.now() - started).toBeLessThanOrEqual(BUDGET_MS + 10_000);
    expect(mostAtOnce).toBe(CONCURRENCY);
    expect(await count("checks", "error = 'timeout'")).toBe(30);
    // Hourly monitors: had the rest been claimed and dropped, they would not be due for an hour.
    clock.set("2027-03-01T12:01:00.000Z");
    const second = await runDueChecks(env, deps);
    expect(second).toEqual({ checked: total - 30, outOfTime: false });
    expect(new Set(calls.map((call) => call.url)).size).toBe(total);
    expect(calls).toHaveLength(total);
    // The longest overdue first, so what one run leaves is what the next begins with.
    const checkedUrls = calls.map((call) => call.url);
    expect(checkedUrls.slice(0, 30).sort()).toEqual(urls.slice(0, 30).sort());
    expect(checkedUrls.slice(30).sort()).toEqual(urls.slice(30).sort());
  });

  it("shares its lanes between projects: one full of dead targets does not hold up another's checks", async () => {
    const clock = fakeClock();
    // 100 that never answer, all due before the 20 healthy ones of another project.
    for (let i = 0; i < 100; i++) await site(clock, { url: `https://dead${i}.example/`, timeout_seconds: 30 });
    clock.advance(1);
    const other = await insertProject();
    const healthy = Array.from({ length: 20 }, (_, i) => `https://healthy${i}.example/`);
    for (const url of healthy) await createMonitor(env, owner(), { type: "http", name: "Healthy", url, project_id: other }, clock);
    clock.advance(1);
    const started = clock.now();
    const at = new Map<string, number>();
    let waiting: (() => void)[] = [];
    const { fetcher } = fakeFetch((url) => {
      at.set(url, clock.now() - started);
      if (healthy.includes(url)) return new Response("ok");
      return new Promise<Response>((_, reject) => {
        waiting.push(() => reject(new DOMException("The operation was aborted", "AbortError")));
        if (waiting.length < CONCURRENCY) return;
        clock.advance(30);
        for (const wake of waiting.splice(0)) wake();
      });
    });
    const summary = await runDueChecks(env, { ...clock, fetcher });
    expect(healthy.map((url) => at.get(url))).toEqual(healthy.map(() => 0));
    // The slow project loses nothing by it: all six lanes are its own once the other wants none.
    expect(summary).toEqual({ checked: 32, outOfTime: true });
  });

  it("checks nothing twice within one run, however long it takes", async () => {
    const clock = fakeClock();
    await site(clock);
    const { fetcher, calls } = fakeFetch(() => (clock.advance(20), new Response("")));
    await runDueChecks(env, { ...clock, fetcher });
    expect(calls).toHaveLength(1);
  });

  it("writes each result in its own transaction, and survives a monitor deleted while it was being checked", async () => {
    const clock = fakeClock();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(await site(clock, { url: `https://site${i}.example/` }));
    const batch = vi.spyOn(env.DB, "batch");
    const { fetcher } = fakeFetch(async (url) => {
      if (url === "https://site3.example/") await env.DB.prepare("DELETE FROM monitors WHERE id = ?").bind(ids[3]).run();
      return new Response("");
    });
    await runDueChecks(env, { ...clock, fetcher });
    // One per check, and the sweep for alerts that are due.
    expect(batch.mock.calls.length).toBe(26);
    batch.mockRestore();
    expect(await count("checks")).toBe(24);
    expect(await count("monitors", "state = 'up'")).toBe(24);
  });

  it("does not let a check that was under way decide about a monitor since paused or pointed elsewhere", async () => {
    const clock = fakeClock();
    const [paused, moved] = [await site(clock, { url: "https://a.example/", failure_threshold: 1 }), await site(clock, { url: "https://b.example/", failure_threshold: 1 })];
    const { fetcher } = fakeFetch(async (url) => {
      // Time passes, so the moved monitor is due after this run and not again within it.
      clock.advance(1);
      if (url === "https://a.example/") await pauseMonitor(env, owner(), paused, clock);
      else await updateMonitor(env, owner(), moved, { url: "https://c.example/" }, clock);
      return new Response("", { status: 500 });
    });
    await runDueChecks(env, { ...clock, fetcher });
    expect(await count("incidents")).toBe(0);
    expect(await view(paused, clock)).toMatchObject({ state: "paused", last_result: null });
    expect(await view(moved, clock)).toMatchObject({ state: "pending", consecutive_failures: 0, last_result: null });
  });

  it("keeps a stored certificate expiry when a check reports", async () => {
    const clock = fakeClock();
    const w = world(clock);
    const id = await site(clock);
    await env.DB.prepare("UPDATE monitors SET certificate = ?, certificate_expires_at = ? WHERE id = ?")
      .bind('{"state":"read","checked_at":"2027-03-01T03:17:00.000Z","issuer":"Test CA","names":[]}', "2027-04-01T00:00:00.000Z", id).run();
    await w.minute();
    expect(await view(id, clock)).toMatchObject({ certificate: { state: "valid", expires_at: "2027-04-01T00:00:00.000Z", issuer: "Test CA" }, last_result: { ok: true, status: 200 } });
  });
});

/** Makes `DB.batch` fail for one monitor's results, `times` times. The other calls go through. */
function rejectWrites(monitorId: string, times: number) {
  const real = env.DB.batch.bind(env.DB);
  const prepare = env.DB.prepare.bind(env.DB);
  const marked = new WeakSet<object>();
  let left = times;
  const spies = [
    vi.spyOn(console, "error").mockImplementation(() => {}),
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...args: unknown[]) => {
        const bound = bind(...args);
        if (sql.includes("INSERT INTO checks") && args[0] === monitorId) marked.add(bound);
        return bound;
      };
      return statement;
    }),
    vi.spyOn(env.DB, "batch").mockImplementation((async (statements: D1PreparedStatement[]) => {
      if (marked.has(statements[0]!) && left-- > 0) throw new Error("D1_ERROR: network connection lost");
      return real(statements);
    }) as typeof env.DB.batch),
  ];
  return () => spies.forEach((spy) => spy.mockRestore());
}

describe("when something fails", () => {
  it("a result that cannot be written leaves the monitor due again within two minutes, and harms no other", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const fields = { interval_seconds: 3600, failure_threshold: 1 };
    const broken = await site(clock, { ...fields, url: "https://broken.example/" });
    const others = [];
    for (let i = 0; i < 9; i++) others.push(await site(clock, { ...fields, url: `https://site${i}.example/` }));
    const job = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, grace_seconds: 0, project_id: project }, clock);
    clock.advance(60);
    const restore = rejectWrites(broken, Infinity);
    await expect(runDueChecks(env, w.deps)).rejects.toThrow("network connection lost");
    restore();
    for (const id of others) expect((await view(id, clock)).state).toBe("down");
    expect((await view(job.id, clock)).state).toBe("late");
    expect(w.kinds()).toEqual(Array(10).fill("opened"));
    expect(await view(broken, clock)).toMatchObject({ state: "pending", checks: [] });

    clock.advance(120);
    await runDueChecks(env, w.deps);
    expect(w.calls.filter((call) => call.url === "https://broken.example/")).toHaveLength(2);
    expect(await view(broken, clock)).toMatchObject({ state: "down", next_check_at: "2027-03-01T13:03:00.000Z" });
  });

  it("keeps a result whose first write failed", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const id = await site(clock, { interval_seconds: 3600, failure_threshold: 1 });
    const restore = rejectWrites(id, 1);
    await runDueChecks(env, w.deps);
    restore();
    expect(await view(id, clock)).toMatchObject({ state: "down", next_check_at: "2027-03-01T13:00:00.000Z", checks: [{ ok: false }] });
    expect(w.kinds()).toEqual(["opened"]);
  });

  it("a run that dies after claiming leaves the monitor due again in two minutes", async () => {
    const clock = fakeClock();
    const w = world(clock);
    const id = await site(clock, { interval_seconds: 3600 });
    await claimOne(env, id, clock.now());
    await w.minute();
    expect(w.calls).toHaveLength(0);
    await w.minute();
    expect(w.calls).toHaveLength(1);
    // Never longer than the interval itself.
    const often = await site(clock, { interval_seconds: 60 });
    expect((await claimOne(env, often, clock.now()))!.monitor.next_check_at).toBe("2027-03-01T12:03:00.000Z");
  });

  it("a lane that cannot claim does not stop the other lanes, the callbacks or the hook", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    for (let i = 0; i < 8; i++) await site(clock, { url: `https://site${i}.example/`, failure_threshold: 1 });
    const job = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, grace_seconds: 0, project_id: project }, clock);
    clock.advance(60);
    const prepare = env.DB.prepare.bind(env.DB);
    let broken = false;
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (!broken && sql.includes("next_check_at LIMIT 1")) {
        broken = true;
        throw new Error("D1 is overloaded");
      }
      return prepare(sql);
    });
    await expect(runDueChecks(env, w.deps)).rejects.toThrow("D1 is overloaded");
    spy.mockRestore();
    expect(await count("monitors", "state = 'down'")).toBe(8);
    expect((await view(job.id, clock)).state).toBe("late");
    expect(w.kinds()).toEqual(Array(9).fill("opened"));
  });
});

describe("writing results", () => {
  it("writes each as it finishes, not when the slowest one does", async () => {
    const clock = fakeClock();
    const quick = await site(clock, { url: "https://quick.example/", failure_threshold: 1 });
    await site(clock, { url: "https://slow.example/" });
    let finish = () => {};
    const { fetcher } = fakeFetch((url) =>
      url === "https://slow.example/" ? new Promise<Response>((resolve) => (finish = () => resolve(new Response("")))) : new Response("", { status: 500 }),
    );
    const run = runDueChecks(env, { ...clock, fetcher });
    await vi.waitFor(async () => expect((await view(quick, clock)).state).toBe("down"));
    expect(await count("checks")).toBe(1);
    finish();
    await run;
    expect(await count("checks")).toBe(2);
  });

  it("does not take back the time an edit set while a check was running", async () => {
    const clock = fakeClock();
    const id = await site(clock, { interval_seconds: 3600 });
    const { fetcher } = fakeFetch(async () => {
      clock.advance(5);
      await updateMonitor(env, owner(), id, { timeout_seconds: 5 }, clock);
      return new Response("");
    });
    await runDueChecks(env, { ...clock, fetcher });
    expect(await view(id, clock)).toMatchObject({ state: "up", next_check_at: "2027-03-01T12:00:05.000Z" });
  });

  /** Results for one monitor, to be written in any order; `second` is when the check started. */
  async function results(threshold: number) {
    const clock = fakeClock();
    const id = await site(clock, { failure_threshold: threshold });
    const claim = (await claimOne(env, id, clock.now()))!;
    const result = (second: number, ok: boolean): FinishedCheck => ({
      ...claim,
      checkedAt: clock.now() + second * 1000,
      outcome: { ok, status: ok ? 200 : 500, error: ok ? null : "bad_status", duration_ms: 1, colo: null },
    });
    return { id, clock, write: (second: number, ok: boolean) => recordResult(env, result(second, ok)), now: () => view(id, clock) };
  }
  const at = (second: number) => `2027-03-01T12:00:${String(second).padStart(2, "0")}.000Z`;

  it("counts an older failure though a newer one was written first", async () => {
    const r = await results(2);
    await r.write(20, false);
    expect(await r.now()).toMatchObject({ consecutive_failures: 1, incidents: [] });
    expect(await r.write(10, false)).toMatchObject({ kind: "opened" });
    expect(await r.now()).toMatchObject({ state: "down", consecutive_failures: 2, last_checked_at: at(20), incidents: [{ opened_at: at(20) }] });
  });

  it("does not let a stale pass close an incident, nor a stale failure undo a pass", async () => {
    const r = await results(1);
    expect(await r.write(20, false)).toMatchObject({ kind: "opened" });
    expect(await r.write(10, true)).toBeNull();
    expect(await r.now()).toMatchObject({ state: "down", last_result: { ok: false }, last_checked_at: at(20), incidents: [{ closed_at: null }] });
    expect(await r.write(30, true)).toMatchObject({ kind: "closed", reason: "recovered" });
    expect(await r.write(25, false)).toBeNull();
    expect(await r.now()).toMatchObject({ state: "up", consecutive_failures: 0, last_result: { ok: true } });
    expect(await count("incidents")).toBe(1);
    expect(await count("checks")).toBe(4);
  });

  it("counts only the failures after a pass that is written late", async () => {
    const r = await results(3);
    await r.write(5, false);
    await r.write(20, false);
    await r.write(10, true);
    expect((await r.now())).toMatchObject({ consecutive_failures: 1, last_result: { ok: false } });
  });

  it("changes nothing when the same result is written twice", async () => {
    const r = await results(2);
    await r.write(10, false);
    const before = await r.now();
    await r.write(10, false);
    expect(await r.now()).toEqual(before);
  });
});

describe("the incident hook and the rows behind it", () => {
  it("is called after the run's checks, so a slow one costs none", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    for (let i = 0; i < 15; i++) await site(clock, { url: `https://site${i}.example/`, failure_threshold: 1 });
    const seen: number[] = [];
    await runDueChecks(env, { ...w.deps, onIncident: async () => { seen.push(w.calls.length); clock.advance(60); } });
    expect(seen).toEqual(Array(15).fill(15));
  });

  it("loses nothing when the hook always throws: alerts come from the rows", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = alertWorld();
    await insertChannel("email");
    const { clock } = w;
    const deps = { ...w.deps, onIncident: async () => { throw new Error("mail is down"); } };
    w.status = 500;
    const [recovered, paused, open] = [await site(clock, { failure_threshold: 1 }), await site(clock, { failure_threshold: 1 }), await site(clock, { failure_threshold: 1, interval_seconds: 3600 })];
    const told = async (event: string) => (await log(`event = '${event}'`)).map((row) => row.monitor_id).sort();
    await runDueChecks(w.env, deps);
    expect(await told("down")).toEqual([recovered, paused, open].sort());
    clock.advance(60);
    w.status = 200;
    await pauseMonitor(w.env, owner(), paused, deps);
    await runDueChecks(w.env, deps);
    expect(await told("recovered")).toEqual([recovered]);
    // A recovery nobody was told about is made up for within a day; after that it is no news.
    await env.DB.prepare("DELETE FROM alert_log WHERE event = 'recovered'").run();
    clock.advance(86_000);
    await sweepAlerts(w.env, deps);
    expect(await told("recovered")).toEqual([recovered]);
    await env.DB.prepare("DELETE FROM alert_log WHERE event = 'recovered'").run();
    clock.advance(401);
    await sweepAlerts(w.env, deps);
    expect(await told("recovered")).toEqual([]);
    quiet.mockRestore();
  });

  it("does not keep the caller of an operation waiting when it can be deferred", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const id = await site(clock, { failure_threshold: 1 });
    const deferred: Promise<unknown>[] = [];
    let finish = () => {};
    const deps = { ...w.deps, defer: (work: Promise<unknown>) => void deferred.push(work), onIncident: () => new Promise<void>((resolve) => (finish = resolve)) };
    expect((await checkNow(env, owner(), id, deps)).monitor.state).toBe("down");
    expect(deferred).toHaveLength(1);
    finish();
    await deferred[0];
  });
});

describe("pause, resume and check now", () => {
  it("does not check while paused, and is due at once on resume", async () => {
    const clock = fakeClock();
    const w = world(clock);
    const id = await site(clock);
    expect(await pauseMonitor(env, owner(), id, w.deps)).toMatchObject({ state: "paused", next_check_at: null });
    await w.minute();
    expect(w.calls).toHaveLength(0);
    expect(await resumeMonitor(env, owner(), id, w.deps)).toMatchObject({ state: "pending", next_check_at: clock.iso() });
    await w.minute();
    expect(w.calls).toHaveLength(1);
    const before = await view(id, clock);
    // Resuming what is not paused changes nothing.
    clock.advance(10);
    await resumeMonitor(env, owner(), id, w.deps);
    expect(await view(id, clock)).toEqual(before);
  });

  it("pausing closes an open incident, as paused and not as recovered", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 500;
    const id = await site(clock, { failure_threshold: 1 });
    await w.minute();
    await pauseMonitor(env, owner(), id, w.deps);
    expect(await count("incidents", "closed_at IS NULL")).toBe(0);
    expect(w.events.at(-1)).toMatchObject({ kind: "closed", reason: "paused" });
    const { state_since } = await view(id, clock);
    clock.advance(60);
    await pauseMonitor(env, owner(), id, w.deps);
    expect((await view(id, clock)).state_since).toBe(state_since);
  });

  it("check now counts like any other check and takes the place of the scheduled one", async () => {
    const clock = fakeClock();
    const w = world(clock);
    w.status = 503;
    const id = await site(clock);
    const { check, monitor } = await checkNow(env, owner(), id, { ...w.deps, colo: "IST" });
    expect(check).toEqual({ checked_at: clock.iso(), ok: false, status: 503, error: "bad_status", duration_ms: 0, colo: "IST", deploying: false });
    expect(monitor).toMatchObject({ state: "pending", consecutive_failures: 1 });
    await runDueChecks(env, w.deps);
    expect(w.calls).toHaveLength(1);
    clock.advance(1);
    expect((await checkNow(env, owner(), id, w.deps)).monitor.state).toBe("down");
    expect((await view(id, clock)).checks.map((row) => row.colo)).toEqual([null, "IST"]);
    await pauseMonitor(env, owner(), id, w.deps);
    expect((await appError(checkNow(env, owner(), id, w.deps))).status).toBe(409);
    const job = await createMonitor(env, owner(), { type: "callback", name: "Job", interval_seconds: 60, project_id: project });
    expect((await appError(checkNow(env, owner(), job.id, w.deps))).status).toBe(400);
  });
});
