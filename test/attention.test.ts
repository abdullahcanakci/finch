import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../src/auth/actor";
import { getAttention } from "../src/services/attention";
import { agent, appError, callback, env, fakeClock, insert, insertMonitor, insertProject, owner, wipe } from "./helpers";

const clock = fakeClock();
const DAY = 86_400_000;
const at = (offsetMs: number) => new Date(clock.now() + offsetMs).toISOString();
const MIN = 60_000;

let project: string;
beforeEach(async () => {
  await wipe();
  project = await insertProject({ name: "Shop", color: "#D9569E" });
});

const HTTP = JSON.stringify({ url: "https://site.example/", failure_threshold: 2 });
const http = (name: string, row: Record<string, unknown> = {}, projectId = project) =>
  insertMonitor(projectId, { type: "http", interval_seconds: 60, name, config: HTTP, state: "up", last_checked_at: at(-MIN), last_result: '{"ok":true,"status":200,"error":null,"duration_ms":120}', ...row });
/** A callback expected after `offset`, with 5 minutes of grace. */
const job = (name: string, offset: number, row: Record<string, unknown> = {}) =>
  insertMonitor(project, callback({ name, state: "up", next_check_at: at(offset + 5 * MIN), ...row }));
const incident = (monitor: string, opened: number, row: Record<string, unknown> = {}) =>
  insert("incidents", { id: `incident-${monitor}`, monitor_id: monitor, opened_at: at(opened), cause: "HTTP 503", ...row });
/** The columns of a certificate read an hour ago that expires after `offset`. */
const certificate = (offset: number, stored: Record<string, unknown> = {}) => ({
  certificate_expires_at: at(offset), certificate: JSON.stringify({ state: "read", checked_at: at(-60 * MIN), issuer: "Test CA", names: ["www.site.example"], ...stored }),
});
const names = (items: { name: string }[]) => items.map((item) => item.name);
const attention = (filter = {}, actor: Actor = owner()) => getAttention(env, actor, filter, clock);

describe("the attention list", () => {
  it("puts down and late first: unacknowledged before acknowledged, then the most recent", async () => {
    await incident(await http("old", { state: "down" }), -90 * MIN);
    await incident(await http("new", { state: "down" }), -5 * MIN);
    await incident(await http("handled", { state: "down" }), -1 * MIN, { acknowledged_at: at(0) });
    await incident(await job("late job", -40 * MIN, { state: "late" }), -30 * MIN, { cause: "No callback in time" });
    const list = await attention();
    expect(names(list.now)).toEqual(["new", "late job", "old", "handled"]);
    expect(list.now[0]).toMatchObject({
      project: { id: project, name: "Shop", color: "#D9569E" }, type: "http", state: "down", detail: "HTTP 503", time: at(-5 * MIN), time_label: "Down since", incident: { acknowledged_at: null },
    });
    expect(list.now[1]).toMatchObject({ state: "late", detail: "No callback in time", time_label: "Late since" });
    expect([list.coming_up, list.quiet, list.paused]).toEqual([[], [], []]);
  });

  it("lists certificates that expire within 30 days as coming up, reports the rest, and keeps waiting jobs quiet", async () => {
    await job("in a day", DAY);
    await job("in an hour", 60 * MIN);
    await job("within grace", -2 * MIN);
    await job("day 30", 30 * DAY);
    await job("just beyond", 30 * DAY + 1000, { interval_seconds: null, cron: "0 0 1 5 *" });
    await insertMonitor(project, { type: "certificate", name: "cert", config: '{"host":"www.site.example"}', ...certificate(20 * DAY) });
    await insertMonitor(project, { type: "certificate", name: "far cert", config: '{"host":"www.site.example"}', ...certificate(200 * DAY) });
    const list = await attention();
    expect(names(list.coming_up)).toEqual(["cert"]);
    expect(list.coming_up[0]).toMatchObject({ time: at(20 * DAY), time_label: "Expires", about: "certificate" });
    expect(list.later.count).toBe(1);
    expect(names(list.later.items)).toEqual(["far cert"]);
    // A job that is not late only waits for its next ping, however near or far: by name.
    expect(names(list.quiet)).toEqual(["day 30", "in a day", "in an hour", "just beyond", "within grace"]);
    expect(list.quiet[2]).toMatchObject({ time: at(60 * MIN), time_label: "Expected", detail: "Every 15 minutes", about: "monitor" });
    expect(list.quiet[3]!.detail).toBe("Cron 0 0 1 5 * UTC");
  });

  it("gives an HTTP monitor its own row and one for its certificate", async () => {
    await http("both", { last_result: JSON.stringify({ ok: true, status: 200, duration_ms: 80 }), ...certificate(30 * DAY) });
    const list = await attention();
    expect(list.quiet).toMatchObject([{ name: "both", about: "monitor", detail: "HTTP 200 in 80 ms" }]);
    expect(list.coming_up).toMatchObject([{ name: "both", about: "certificate" }]);
  });

  it("shows a certificate's state: expiring and expired by date, Cloudflare's own quietly, an unreadable one with the reason", async () => {
    const cert = (name: string, row: Record<string, unknown>) => insertMonitor(project, { type: "certificate", name, config: '{"host":"www.site.example"}', ...row });
    await cert("gone", certificate(-DAY));
    await cert("soon", certificate(3 * DAY));
    await cert("doubtful", certificate(30 * DAY, { state: "unreadable", reason: "timeout" }));
    await cert("on cloudflare", { certificate: JSON.stringify({ state: "cloudflare", checked_at: at(0) }) });
    await cert("tls 1.3", { certificate: JSON.stringify({ state: "unreadable", reason: "tls13_only", checked_at: at(0) }) });
    const list = await attention();
    expect(list.now).toEqual([]);
    expect(list.coming_up.map((item) => [item.name, item.state, item.time_label, item.detail])).toEqual([
      ["gone", "expired", "Expired", "Certificate"],
      ["soon", "expiring", "Expires", "Certificate"],
      ["doubtful", "unreadable", "Expires", "Certificate, from an earlier look: No certificate in time"],
    ]);
    expect(list.quiet.map((item) => [item.name, item.state, item.detail])).toEqual([
      ["on cloudflare", "cloudflare", "www.site.example: Cloudflare certificate"],
    ]);
    // Not healthy, only unknown: nothing will ever warn about it.
    expect(list.unreadable.map((item) => [item.name, item.state, item.detail])).toEqual([
      ["tls 1.3", "unreadable", "www.site.example: The server speaks only TLS 1.3, which hides its certificate"],
    ]);
  });

  it("lists the certificate of an HTTP monitor that was never readable besides the monitor itself", async () => {
    await http("site", { certificate: JSON.stringify({ state: "unreadable", reason: "timeout", checked_at: at(0) }) });
    const list = await attention();
    expect(list.quiet).toMatchObject([{ name: "site", about: "monitor" }]);
    expect(list.unreadable).toMatchObject([{ name: "site", about: "certificate", time_label: "Last tried" }]);
  });

  it("keeps the healthy quiet, deployments first and visible, and says what is known", async () => {
    await http("b healthy");
    await http("a new", { state: "pending", last_checked_at: null, last_result: null });
    await http("c wobbly", { consecutive_failures: 1, last_result: '{"ok":false,"status":null,"error":"timeout","duration_ms":10000}' });
    await http("z deploying", { deploying_until: at(5 * MIN) });
    await job("y job", -60 * MIN, { deploying_until: at(3 * MIN) });
    await insertMonitor(project, { type: "certificate", name: "d cert", config: '{"host":"www.site.example"}' });
    const list = await attention();
    expect(names(list.quiet)).toEqual(["y job", "z deploying", "a new", "b healthy", "c wobbly", "d cert"]);
    expect(list.quiet[1]).toMatchObject({ deployment: { until: at(5 * MIN), scope: "monitor" }, time: at(5 * MIN), time_label: "Deploying until" });
    expect(list.quiet.slice(2).map((item) => item.detail)).toEqual([
      "Waiting for its first check", "HTTP 200 in 120 ms", "Timed out, failure 1 of 2", "www.site.example: not checked yet",
    ]);
    expect(list.quiet[5]!.state).toBe("not_checked");
    expect(list.coming_up).toEqual([]);
    expect(list.last_checked_at).toBe(at(-MIN));
  });

  it("keeps an incident that was open before the deployment in now", async () => {
    await incident(await http("down", { state: "down", deploying_until: at(5 * MIN) }), -MIN);
    const list = await attention();
    expect(list.now).toMatchObject([{ name: "down", deployment: { scope: "monitor" } }]);
    expect(list.quiet).toEqual([]);
  });

  it("shows paused monitors only under paused", async () => {
    await http("paused", { paused: 1, state: "pending", state_since: at(-DAY), ...certificate(DAY) });
    const list = await attention();
    expect(list.paused).toMatchObject([{ name: "paused", state: "paused", time: at(-DAY), time_label: "Paused since" }]);
    expect([list.now, list.coming_up, list.quiet]).toEqual([[], [], []]);
  });

  it("filters by project, shows an agent only what it may read, and takes one query", async () => {
    const other = await insertProject();
    await http("mine");
    await http("theirs", {}, other);
    expect(names((await attention()).quiet)).toEqual(["mine", "theirs"]);
    expect(names((await attention({ project_id: other })).quiet)).toEqual(["theirs"]);
    const reader = agent({ [project]: ["read"], [other]: ["operate"] });
    expect(names((await attention({}, reader)).quiet)).toEqual(["mine"]);
    expect((await appError(attention({ project_id: other }, reader))).status).toBe(403);
    const prepare = vi.spyOn(env.DB, "prepare");
    await attention();
    expect(prepare).toHaveBeenCalledOnce();
    prepare.mockRestore();
  });
});
