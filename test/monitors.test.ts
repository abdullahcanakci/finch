import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentEvent } from "../src/services/incidents";
import { AGENT_MONITORS_PER_PROJECT, createMonitor, deleteMonitor, getMonitor, type HttpMonitor, listMonitors, rotateIngest, updateMonitor } from "../src/services/monitors";
import { TYPE_FIELDS } from "../src/services/monitor-fields";
import type { MonitorType } from "../src/services/monitor-rows";
import { pauseMonitor } from "../src/services/operate";
import { RESTART_FIELDS } from "../src/services/restart-fields";
import { recordPing } from "../src/services/callbacks";
import { runDueChecks } from "../src/services/checks";
import { agent, appError, count, dump, env, fakeClock, fakeFetch, insert, insertMonitor, insertProject, newId, now, owner, wipe } from "./helpers";

let project: string;
beforeEach(async () => {
  await wipe();
  project = await insertProject();
});

const http = (fields: Record<string, unknown> = {}) => ({ type: "http", name: "Site", url: "https://site.example/", project_id: project, ...fields });
const callback = (fields: Record<string, unknown> = {}) => ({ type: "callback", name: "Job", interval_seconds: 900, project_id: project, ...fields });
const refused = async (input: Record<string, unknown>) => (await appError(createMonitor(env, owner(), input))).status;

describe("creating monitors", () => {
  it("fills in the HTTP defaults, and is due at once", async () => {
    const clock = fakeClock();
    const monitor = await createMonitor(env, owner(), http(), clock);
    expect(monitor).toMatchObject({
      type: "http", state: "pending", method: "GET", interval_seconds: 60, expected_status: "200-299", body_contains: null, timeout_seconds: 10,
      failure_threshold: 2, watch_certificate: false, next_check_at: clock.iso(), last_result: null, is_public: false, public_name: null, deployment: null,
    });
  });

  it("validates HTTP fields", async () => {
    for (const fields of [
      { url: undefined }, { url: "site.example" }, { url: "ftp://site.example" }, { url: "javascript:alert(1)" }, { url: "https://user:pw@site.example" }, { url: "https://user@site.example" },
      { method: "DELETE" }, { method: "get" }, { interval_seconds: 30 }, { interval_seconds: 120 }, { interval_seconds: "60" }, { expected_status: "2xx" }, { expected_status: "" },
      { timeout_seconds: 0 }, { timeout_seconds: 31 }, { timeout_seconds: 1.5 }, { failure_threshold: 0 }, { failure_threshold: 11 }, { watch_certificate: "yes" },
      { method: "HEAD", body_contains: "x" }, { url: "http://site.example", watch_certificate: true }, { body_contains: "x".repeat(501) }, { name: "" }, { cron: "* * * * *" }, { is_public: 1 }, { type: "ping" },
    ]) {
      expect(await refused(http(fields)), JSON.stringify(fields)).toBe(400);
    }
    expect(await refused(http({ project_id: "nope" }))).toBe(404);
    expect(await count("monitors")).toBe(0);
  });

  it("takes an interval or a cron expression for a callback, and gives it an unguessable URL-safe id", async () => {
    const clock = fakeClock("2027-03-01T12:00:30.000Z");
    const interval = await createMonitor(env, owner(), callback(), clock);
    expect(interval).toMatchObject({ interval_seconds: 900, cron: null, grace_seconds: 300, next_expected_at: "2027-03-01T12:15:30.000Z" });
    const cron = await createMonitor(env, owner(), callback({ interval_seconds: undefined, cron: " 0  2 * * 1-5 ", grace_seconds: 0 }), clock);
    expect(cron).toMatchObject({ interval_seconds: null, cron: "0 2 * * 1-5", grace_seconds: 0, next_expected_at: "2027-03-02T02:00:00.000Z" });
    if (interval.type !== "callback" || cron.type !== "callback") throw new Error("not callbacks");
    // 32 base64url characters: 192 bits.
    expect(interval.ingest_path).toMatch(/^\/in\/[A-Za-z0-9_-]{32}$/);
    expect(cron.ingest_path).not.toBe(interval.ingest_path);
    for (const fields of [
      { interval_seconds: undefined }, { cron: "0 2 * * *" }, { interval_seconds: 59 }, { interval_seconds: undefined, cron: "nope" }, { interval_seconds: undefined, cron: "0 0 30 2 *" },
      { grace_seconds: -1 }, { grace_seconds: 604801 }, { url: "https://site.example" }, { ingest_id: "mine" },
    ]) {
      expect(await refused(callback(fields)), JSON.stringify(fields)).toBe(400);
    }
    const weekday = await appError(createMonitor(env, owner(), callback({ interval_seconds: undefined, cron: "0 0 * * 8" })));
    expect(weekday.message).toContain("0 and 7 are both Sunday");
  });

  it("stores a certificate monitor, says it is not checked, and the scheduler leaves it alone", async () => {
    const monitor = await createMonitor(env, owner(), { type: "certificate", name: "Cert", host: "WWW.Site.example", warning_days: [1, 30, 7, 7], project_id: project });
    expect(monitor).toMatchObject({ type: "certificate", state: "not_checked", host: "www.site.example", warning_days: [30, 7, 1], certificate: null });
    const { fetcher, calls } = fakeFetch();
    await runDueChecks(env, { fetcher });
    expect(calls).toHaveLength(0);
    expect((await getMonitor(env, owner(), monitor.id)).state).toBe("not_checked");
    for (const fields of [{ host: "https://site.example" }, { host: "site" }, { host: "a b.example" }, { host: "site.example", warning_days: [] }, { host: "site.example", warning_days: [0] }]) {
      expect(await refused({ type: "certificate", name: "Cert", project_id: project, ...fields })).toBe(400);
    }
  });
});

describe("changing monitors", () => {
  it("keeps what is not given, and never changes the type", async () => {
    const monitor = await createMonitor(env, owner(), http({ body_contains: "ok", public_name: "Shop" }));
    const updated = await updateMonitor(env, owner(), monitor.id, { name: "Renamed", timeout_seconds: 5 });
    expect(updated).toMatchObject({ name: "Renamed", timeout_seconds: 5, body_contains: "ok", public_name: "Shop", url: "https://site.example/" });
    expect((await updateMonitor(env, owner(), monitor.id, { body_contains: null, type: "http" }))).toMatchObject({ body_contains: null });
    expect((await appError(updateMonitor(env, owner(), monitor.id, { type: "callback" }))).status).toBe(400);
    expect((await appError(updateMonitor(env, owner(), monitor.id, { cron: "* * * * *" }))).status).toBe(400);
    expect((await appError(updateMonitor(env, owner(), "nope", { name: "x" }))).status).toBe(404);
  });

  it("needs a public name to be shown on the status page, whichever of the two is set, and an old one without can still be changed", async () => {
    for (const public_name of [undefined, null, "", "  "]) expect(await refused(http({ is_public: true, public_name })), String(public_name)).toBe(400);
    const monitor = await createMonitor(env, owner(), http({ is_public: true, public_name: " Shop " }));
    expect(monitor).toMatchObject({ is_public: true, public_name: "Shop" });
    const change = (id: string, input: Record<string, unknown>) => updateMonitor(env, owner(), id, input);
    expect((await appError(change(monitor.id, { public_name: null }))).message).toMatch(/^The public name is required/);
    expect(await change(monitor.id, { public_name: null, is_public: false })).toMatchObject({ is_public: false, public_name: null });
    expect((await appError(change(monitor.id, { is_public: true }))).status).toBe(400);
    expect(await change(monitor.id, { is_public: true, public_name: "Site" })).toMatchObject({ is_public: true, public_name: "Site" });

    const old = await insertMonitor(project, { is_public: 1, public_name: null, config: '{"url":"https://site.example/"}' });
    expect(await change(old, { name: "Renamed" })).toMatchObject({ name: "Renamed", is_public: true, public_name: null });
  });

  it("switches a callback between interval and cron", async () => {
    const monitor = await createMonitor(env, owner(), callback());
    expect(await updateMonitor(env, owner(), monitor.id, { cron: "0 2 * * *" })).toMatchObject({ cron: "0 2 * * *", interval_seconds: null, grace_seconds: 300 });
    expect(await updateMonitor(env, owner(), monitor.id, { interval_seconds: 60 })).toMatchObject({ cron: null, interval_seconds: 60 });
  });

  it("starts afresh on a new URL, closing the incident as changed; other settings leave the state", async () => {
    const clock = fakeClock();
    const events: IncidentEvent[] = [];
    const deps = { ...clock, fetcher: fakeFetch(() => new Response("", { status: 500 })).fetcher, onIncident: async (_: unknown, event: IncidentEvent) => void events.push(event) };
    const { id } = await createMonitor(env, owner(), http({ failure_threshold: 1, interval_seconds: 3600 }), deps);
    await runDueChecks(env, deps);
    expect(await updateMonitor(env, owner(), id, { timeout_seconds: 5 }, deps)).toMatchObject({ state: "down", consecutive_failures: 1, next_check_at: clock.iso() });
    clock.advance(5);
    expect(await updateMonitor(env, owner(), id, { url: "https://other.example/" }, deps)).toMatchObject({
      state: "pending", consecutive_failures: 0, last_result: null, next_check_at: clock.iso(),
    });
    expect(events.map((event) => [event.kind, event.kind === "closed" && event.reason])).toEqual([["opened", false], ["closed", "changed"]]);
    expect(await count("incidents", "closed_at IS NULL")).toBe(0);
  });

  it("starts afresh for the fields in RESTART_FIELDS and for no other", async () => {
    const other: Record<string, unknown> = {
      url: "https://other.example/", method: "HEAD", expected_status: "204", body_contains: "ok", timeout_seconds: 5, failure_threshold: 5, watch_certificate: true,
      cron: "0 2 * * *", grace_seconds: 1, host: "other.example", warning_days: [3],
    };
    const made = { http: http(), callback: callback(), certificate: { type: "certificate", name: "Cert", host: "site.example", project_id: project } };
    for (const [type, fields] of Object.entries(TYPE_FIELDS)) {
      const restarts = RESTART_FIELDS[type as MonitorType];
      for (const field of fields) {
        const { id } = await createMonitor(env, owner(), made[type as MonitorType]);
        await insert("incidents", { id: newId(), monitor_id: id, opened_at: now(), cause: "x" });
        await updateMonitor(env, owner(), id, { [field]: field === "interval_seconds" ? 3600 : other[field] });
        expect(await count("incidents", "monitor_id = ? AND close_reason = 'changed'", id), `${type}.${field}`).toBe(restarts.includes(field) ? 1 : 0);
      }
      expect(fields).toEqual(expect.arrayContaining([...restarts]));
    }
  });

  it("refuses an edit based on what someone else has changed meanwhile", async () => {
    const clock = fakeClock();
    const { id } = await createMonitor(env, owner(), http(), clock);
    const outcomes = await Promise.allSettled([
      updateMonitor(env, owner(), id, { url: "https://other.example/" }, clock),
      updateMonitor(env, owner(), id, { name: "Renamed" }, clock),
    ]);
    // Both read the same version; only one can be written, and the other says so.
    const refusals = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
    expect(refusals).toMatchObject([{ status: 409, code: "conflict" }]);
    const monitor = await getMonitor(env, owner(), id);
    expect([monitor.name, (monitor as HttpMonitor).url].filter((value) => value === "Renamed" || value === "https://other.example/")).toHaveLength(1);
    // One after the other, in the same millisecond, is no conflict.
    await updateMonitor(env, owner(), id, { name: "A" }, clock);
    await updateMonitor(env, owner(), id, { name: "B" }, clock);
  });

  it("a refused edit leaves the incident open", async () => {
    const clock = fakeClock();
    const deps = { ...clock, fetcher: fakeFetch(() => new Response("", { status: 500 })).fetcher };
    const { id } = await createMonitor(env, owner(), http({ failure_threshold: 1 }), deps);
    await runDueChecks(env, deps);
    const batch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce((async (statements: D1PreparedStatement[]) => {
      await env.DB.prepare("UPDATE monitors SET name = 'Theirs', updated_at = '2027-03-01T12:00:09.000Z' WHERE id = ?").bind(id).run();
      return batch(statements);
    }) as typeof env.DB.batch);
    expect((await appError(updateMonitor(env, owner(), id, { url: "https://other.example/" }, deps))).status).toBe(409);
    spy.mockRestore();
    expect(await getMonitor(env, owner(), id)).toMatchObject({ name: "Theirs", state: "down", url: "https://site.example/", incidents: [{ closed_at: null }] });
  });

  it("does not wake a paused monitor", async () => {
    const { id } = await createMonitor(env, owner(), http());
    await pauseMonitor(env, owner(), id);
    expect(await updateMonitor(env, owner(), id, { url: "https://other.example/" })).toMatchObject({ state: "paused", next_check_at: null });
    expect(await updateMonitor(env, owner(), id, { interval_seconds: 300 })).toMatchObject({ state: "paused", next_check_at: null });
  });

  it("rotates an ingest id: the old one stops recording", async () => {
    const monitor = await createMonitor(env, owner(), callback());
    const rotated = await rotateIngest(env, owner(), monitor.id);
    if (monitor.type !== "callback" || rotated.type !== "callback") throw new Error("not callbacks");
    expect(rotated.ingest_path).not.toBe(monitor.ingest_path);
    await recordPing(env, monitor.ingest_path!.slice(4));
    expect(await count("pings")).toBe(0);
    await recordPing(env, rotated.ingest_path!.slice(4));
    expect(await count("pings")).toBe(1);
    expect((await appError(rotateIngest(env, owner(), (await createMonitor(env, owner(), http())).id))).status).toBe(400);
  });

  it("deletes a monitor with its history", async () => {
    const { id } = await createMonitor(env, owner(), http());
    await runDueChecks(env, { fetcher: fakeFetch().fetcher });
    expect(await count("checks")).toBe(1);
    await deleteMonitor(env, owner(), id);
    expect((await appError(getMonitor(env, owner(), id))).status).toBe(404);
    expect(await count("checks")).toBe(0);
  });
});

describe("listing monitors", () => {
  it("filters by project, type and state", async () => {
    const other = await insertProject();
    const site = await createMonitor(env, owner(), http({ name: "b" }));
    const job = await createMonitor(env, owner(), callback({ name: "a" }));
    const elsewhere = await createMonitor(env, owner(), http({ name: "c", project_id: other }));
    await pauseMonitor(env, owner(), elsewhere.id);
    const ids = async (filter: object) => (await listMonitors(env, owner(), filter)).map((monitor) => monitor.id);
    expect(await ids({})).toEqual([job.id, site.id, elsewhere.id]);
    expect(await ids({ project_id: project })).toEqual([job.id, site.id]);
    expect(await ids({ type: "http" })).toEqual([site.id, elsewhere.id]);
    expect(await ids({ state: "paused" })).toEqual([elsewhere.id]);
    expect(await ids({ state: "pending", type: "http" })).toEqual([site.id]);
    expect((await appError(listMonitors(env, owner(), { state: "nope" as never }))).status).toBe(400);
  });

  it("shows recent checks and incidents, and the ingest path only to who may manage", async () => {
    const clock = fakeClock();
    const deps = { ...clock, fetcher: fakeFetch(() => new Response("", { status: 500 })).fetcher };
    const site = (await createMonitor(env, owner(), http({ failure_threshold: 1 }), deps)) as HttpMonitor;
    const job = await createMonitor(env, owner(), callback(), deps);
    await runDueChecks(env, deps);
    const detail = await getMonitor(env, owner(), site.id, deps);
    expect(detail.checks).toEqual([{ checked_at: clock.iso(), ok: false, status: 500, error: "bad_status", duration_ms: 0, colo: null, deploying: false }]);
    expect(detail.incidents).toMatchObject([{ cause: "HTTP 500", closed_at: null }]);
    expect(await getMonitor(env, agent({ [project]: ["read"] }), job.id)).toMatchObject({ ingest_path: null });
    expect(await getMonitor(env, agent({ [project]: ["read", "manage"] }), job.id)).not.toMatchObject({ ingest_path: null });
  });
});

const CONFIG = '{"url":"https://site.example/","method":"GET","expected_status":"200-299","body_contains":null,"timeout_seconds":10,"failure_threshold":2,"watch_certificate":false}';

describe("an agent that moves a monitor", () => {
  it("gains nothing by it: every permission it has in the new project it must have in the old", async () => {
    const [from, to] = [await insertProject(), await insertProject()];
    const id = await insertMonitor(from, { config: CONFIG });
    for (const gained of ["read", "operate", "status"] as const) {
      const mover = agent({ [from]: ["manage"], [to]: ["manage", gained] });
      const before = await dump();
      const refused = await appError(updateMonitor(env, mover, id, { project_id: to }));
      expect([refused.status, refused.message]).toEqual([403, expect.stringContaining(`(${gained})`)]);
      expect(await dump()).toBe(before);
    }
    // The same or less in the new project is fine, and the owner may do as they like.
    expect(await updateMonitor(env, agent({ [from]: ["manage", "read"], [to]: ["manage"] }), id, { project_id: to })).toEqual({ id, ok: true });
    expect((await updateMonitor(env, owner(), id, { project_id: from })).project_id).toBe(from);
  });
});

describe("the limit on monitors an agent may add to a project", () => {
  const fill = (project: string, monitors: number) =>
    env.DB.batch(Array.from({ length: monitors }, () => env.DB.prepare("INSERT INTO monitors (id, project_id, type, interval_seconds, name, created_at, updated_at) VALUES (?, ?, 'http', 60, 'x', ?, ?)").bind(newId(), project, now(), now())));
  const site = (project: string) => ({ type: "http", name: "Site", url: "https://site.example", project_id: project });

  it("holds in a burst, per project, and not for the owner", async () => {
    const [full, other] = [await insertProject(), await insertProject()];
    await fill(full, AGENT_MONITORS_PER_PROJECT - 2);
    const maker = agent({ [full]: ["manage"], [other]: ["manage"] });
    const made = await Promise.allSettled(Array.from({ length: 8 }, () => createMonitor(env, maker, site(full))));
    expect(made.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
    expect(await count("monitors", "project_id = ?", full)).toBe(AGENT_MONITORS_PER_PROJECT);
    const refused = await appError(createMonitor(env, maker, site(full)));
    expect([refused.status, refused.message]).toEqual([409, expect.stringContaining("100 monitors")]);
    await createMonitor(env, maker, site(other));
    await createMonitor(env, owner(), site(full));
  });

  it("is not passed by moving monitors in, and a refused move changes nothing", async () => {
    const [full, other] = [await insertProject(), await insertProject()];
    await fill(full, AGENT_MONITORS_PER_PROJECT);
    const id = await insertMonitor(other, { config: CONFIG });
    await insert("incidents", { id: newId(), monitor_id: id, opened_at: now(), cause: "HTTP 500" });
    const mover = agent({ [full]: ["manage"], [other]: ["manage"] });
    const before = await dump();
    expect((await appError(updateMonitor(env, mover, id, { project_id: full, url: "https://new.example" }))).message).toContain("100 monitors");
    expect(await dump()).toBe(before);
    // What is there already can still be changed.
    const { id: inside } = (await env.DB.prepare("SELECT id FROM monitors WHERE project_id = ? LIMIT 1").bind(full).first<{ id: string }>())!;
    await updateMonitor(env, mover, inside, { name: "Renamed", url: "https://site.example" });
    await updateMonitor(env, owner(), id, { project_id: full });
  });
});
