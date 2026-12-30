import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { MAX_AGE, statusPage } from "../src/public/status";
import { headline, percent } from "../src/public/status-words";
import { getMonitor } from "../src/services/monitors";
import { pauseMonitor, resumeMonitor, startMonitorDeployment } from "../src/services/operate";
import { createProject, getProject, updateProject } from "../src/services/projects";
import { runDailyRollup } from "../src/services/rollups";
import { dayLevel, getStatusPage, INCIDENTS_MAX, overallState, previewStatusPage, type PublicState, type StatusPage, UNNAMED, UPDATES_MAX } from "../src/services/status-page";
import { postStatusUpdate } from "../src/services/status-updates";
import { call, json, ORIGIN } from "./api-helpers";
import { agent, appError, callback, env, fakeClock, insert, insertMonitor, insertProject, newId, owner, wipe } from "./helpers";

/** The page's only link: Finch's own site, in the footer. */
const FOOTER_LINK = '<a href="https://finch.od2.studio" rel="noopener">Powered by Finch</a>';

const START = "2027-03-10T12:00:00.000Z";
const clock = fakeClock(START);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (offset: number) => new Date(clock.now() + offset).toISOString();
const day = (daysAgo: number) => at(-daysAgo * DAY).slice(0, 10);

let slug: string;
let project: string;
beforeEach(async () => {
  clock.set(START);
  await wipe();
  slug = `page-${newId()}`;
  project = await insertProject({ slug, name: "Example", status_public: 1, status_title: "Example status" });
});

const site = async (public_name: string | null, row: Record<string, unknown> = {}) => {
  const all: Record<string, unknown> = {
    type: "http", interval_seconds: 60, config: '{"url":"https://www.site.example/","failure_threshold":2}',
    is_public: 1, public_name, state: "up", created_at: at(-200 * DAY), last_checked_at: at(-MIN), ...row,
  };
  const id = await insertMonitor(project, all);
  if (all.last_checked_at) await check(id, all.last_checked_at as string);
  return id;
};
const check = (monitor_id: string, checked_at: string) => insert("checks", { monitor_id, checked_at, ok: 1, status_code: 200, duration_ms: 100 });
const pause = (monitor_id: string, from: number, to: number | null) =>
  insert("pauses", { id: newId(), monitor_id, started_at: at(from), ended_at: to === null ? null : at(to) });
const rollup = (monitor_id: string, daysAgo: number, row: Record<string, unknown> = {}) =>
  insert("daily_rollups", { monitor_id, day: day(daysAgo), checks: 1440, failures: 0, downtime_seconds: 0, ...row });
const incident = async (monitor_id: string, from: number, to: number | null, row: Record<string, unknown> = {}) => {
  const id = newId();
  await insert("incidents", { id, monitor_id, opened_at: at(from), closed_at: to === null ? null : at(to), close_reason: to === null ? null : "recovered", cause: "HTTP 503", ...row });
  return id;
};
const update = (incident_id: string, offset: number, body: string, stage = "investigating") =>
  insert("incident_updates", { id: newId(), incident_id, stage, body, created_at: at(offset) });

const page = async (): Promise<StatusPage> => (await getStatusPage(env, slug, clock))!;
const get = (path: string, init: RequestInit = {}, on: Env = env) => statusPage(new Request(`${ORIGIN}${path}`, init), on, undefined, { ...clock, cache: null });
const text = async (suffix = "") => (await get(`/status/${slug}${suffix}`)).text();
const all = async () => ({ html: await text(), json: await text(".json"), feed: await text("/feed.xml") });

describe("what never appears", () => {
  it("in the page, its JSON or its feed", async () => {
    const secrets = ["internal-db.corp.example", "token=s3cr3t", "SECRET-NAME", "HTTP 599", "SECRET-ERROR", "UNLISTED", "OTHER-PROJECT", "OTHER-MONITOR", "AGENT-NAME", "INGEST-ID", "SECRET-CHANNEL", "INTERNAL-PROJECT"];
    const cause = "HTTP 599 SECRET-ERROR";
    const config = '{"url":"https://internal-db.corp.example/health?token=s3cr3t","failure_threshold":2}';
    await env.DB.prepare("UPDATE projects SET name = 'INTERNAL-PROJECT' WHERE id = ?").bind(project).run();
    const listed = await site("Database", { name: "SECRET-NAME internal-db.corp.example", config, state: "down", last_result: '{"ok":false,"status":599,"error":"SECRET-ERROR","duration_ms":1}' });
    const nameless = await site(null, { name: "SECRET-NAME", config });
    const unlisted = await site("UNLISTED", { is_public: 0, state: "down", config });
    const job = await insertMonitor(project, callback({ is_public: 1, public_name: "Backup", name: "SECRET-NAME", ingest_id: "INGEST-ID", state: "late", created_at: at(-DAY) }));
    const certificate = await insertMonitor(project, {
      type: "certificate", is_public: 1, public_name: "Certificate", name: "SECRET-NAME", config: '{"host":"internal-db.corp.example"}', certificate_expires_at: at(DAY),
      certificate: JSON.stringify({ state: "read", checked_at: at(0), read_at: at(0), starts_at: at(-DAY), issuer: "SECRET-NAME", names: ["internal-db.corp.example"] }),
    });
    await insert("channels", { id: "SECRET-CHANNEL", kind: "email", config: '{"to":"SECRET-CHANNEL@finch.example"}', created_at: at(0) });
    const elsewhere = await insertProject({ name: "OTHER-PROJECT", slug: `other-${newId()}`, status_public: 1 });
    const other = await insertMonitor(elsewhere, { name: "OTHER-MONITOR", public_name: "OTHER-MONITOR", is_public: 1, state: "down" });

    const ids = [project, listed, nameless, unlisted, job, certificate, elsewhere, other];
    for (const [monitor, body] of [[listed, "We are on it"], [unlisted, "UNLISTED text"], [other, "OTHER-MONITOR text"]] as const) {
      const id = await incident(monitor, -HOUR, null, { cause });
      const closed = await incident(monitor, -3 * HOUR, -2 * HOUR, { cause });
      const agentId = newId();
      const updateId = newId();
      await insert("incident_updates", { id: updateId, incident_id: id, stage: "identified", body, author_agent_id: agentId, author_name: "AGENT-NAME", created_at: at(-MIN) });
      ids.push(id, closed, agentId, updateId);
    }
    await insert("checks", { monitor_id: listed, checked_at: at(-MIN), ok: 0, status_code: 599, error: "SECRET-ERROR" });

    const forms = await all();
    for (const [form, body] of Object.entries(forms)) {
      expect(body, form).toContain("Database");
      expect(body, form).toContain("We are on it");
      for (const secret of [...secrets, ...ids]) expect(body, `${secret} in ${form}`).not.toContain(secret);
    }
    // No attribute that could carry an id. The one link is the footer's, to Finch's own site, the same on every page.
    expect(forms.html).not.toMatch(/\s(id|data-[a-z-]+)=/);
    expect(forms.html.match(/<a [^>]*>.*?<\/a>/g)).toEqual([FOOTER_LINK]);
  });

  it("a monitor's own name where it has no public one, or one of invisible characters only", async () => {
    await site(null, { name: "internal-db.corp.example" });
    await site("\u202e\u200b", { name: "internal-db.corp.example" });
    expect((await page()).services.map(({ name }) => name)).toEqual([UNNAMED, UNNAMED]);
    expect(await text()).not.toContain("internal-db");
  });
});

describe("the 404", () => {
  it("is the same to the byte for an unknown slug, a page that is not public and a malformed slug, in every form", async () => {
    const hidden = `hidden-${newId()}`;
    await insertProject({ slug: hidden, status_title: "Hidden", status_public: 0 });
    const slugs = ["unknown", hidden, "Not_A_Slug", "%3Cscript%3E", "a/b", `${slug}/`, slug.toUpperCase(), "x".repeat(5000), ".json"];
    const paths = ["/status", "/status/", ...slugs.flatMap((one) => ["", ".json", "/feed.xml"].map((suffix) => `/status/${one}${suffix}`))];
    const seen = new Set<string>();
    for (const path of paths) {
      const response = await get(path);
      seen.add(JSON.stringify([response.status, [...response.headers], await response.text()]));
      const head = await get(path, { method: "HEAD" });
      expect([head.status, await head.text()], path).toEqual([404, ""]);
      expect([...head.headers], path).toEqual([...response.headers]);
    }
    expect(seen.size).toBe(1);
    expect(JSON.parse([...seen][0]!)[0]).toBe(404);
    expect([...seen][0]).toContain('"no-store"');
    expect((await get(`/status/${slug}`)).status).toBe(200);
  });

  it("costs the same one query in each case", async () => {
    await insertProject({ slug: "hidden", status_public: 0 });
    for (const one of ["unknown", "hidden", "Not_A_Slug", "a/b"]) {
      const { db, queries } = counted();
      expect((await get(`/status/${one}`, {}, { ...env, DB: db })).status).toBe(404);
      expect(queries(), one).toEqual({ single: 1, batches: [] });
    }
  });
});

/** The database, with a count of what is asked of it. */
function counted() {
  let single = 0;
  const batches: number[] = [];
  const db = new Proxy(env.DB, {
    get(target, name) {
      if (name === "batch") return (list: D1PreparedStatement[]) => (batches.push(list.length), (single -= list.length), target.batch(list));
      if (name === "prepare") return (sql: string) => (single++, target.prepare(sql));
      return Reflect.get(target, name);
    },
  });
  return { db, queries: () => ({ single, batches }) };
}

describe("cost", () => {
  it("is five statements in two trips, for 3 monitors as for 60", async () => {
    const seen = [];
    for (const total of [3, 60]) {
      await env.DB.prepare("DELETE FROM monitors").run();
      for (let i = 0; i < total; i++) {
        const id = await site(`Service ${i}`);
        await rollup(id, 1);
        await update(await incident(id, -HOUR, null), -MIN, "Text");
      }
      const { db, queries } = counted();
      const response = await get(`/status/${slug}`, {}, { ...env, DB: db });
      expect((await response.text()).split("Service ").length).toBeGreaterThan(total);
      seen.push(queries());
    }
    expect(seen).toEqual([{ single: 1, batches: [4] }, { single: 1, batches: [4] }]);
  });
});

describe("escaping", () => {
  const NASTY = `<script>alert(1)</script> "double" 'single' & <img src=x onerror=alert(1)> [link](https://evil.example) https://evil.example`;
  const ESCAPED = "&lt;script&gt;alert(1)&lt;/script&gt; &quot;double&quot; &#39;single&#39; &amp; &lt;img";

  it("covers the title, the intro, public names and updates, as text and in attributes", async () => {
    for (const field of ["title", "intro", "name", "body"]) {
      await wipe();
      project = await insertProject({ slug, status_public: 1, status_title: field === "title" ? NASTY.slice(0, 120) : "T", status_intro: field === "intro" ? NASTY : null });
      const id = await site(field === "name" ? NASTY.slice(0, 100) : "N", { state: "down" });
      await update(await incident(id, -HOUR, null), -MIN, field === "body" ? NASTY : "B");
      const { html, feed } = await all();
      expect(html, field).toContain(ESCAPED);
      if (field !== "intro") expect(feed, field).toContain(ESCAPED);
      for (const form of [html, feed]) {
        expect(form.replace(FOOTER_LINK, ""), field).not.toMatch(/<script|<img|<a |javascript:/i);
        // Out of place, any of these would have ended an attribute.
        expect(form, field).not.toMatch(/"double"|'single'/);
        expect(form, field).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#39;)/);
      }
      if (field === "name") expect(html).toContain(`aria-label="${ESCAPED}`);
      if (field === "title") {
        expect(html).toContain(`<title>${ESCAPED}`);
        expect(html).toContain(`title="${ESCAPED}`);
      }
    }
  });

  it("keeps line breaks, removes control and bidirectional characters, and cuts what is too long", async () => {
    const id = await site("Na\u202eme\u0000", { state: "down" });
    const open = await incident(id, -HOUR, null);
    await update(open, -MIN, "One\r\n\n\n\nTwo\u202e\u0007 three");
    await update(open, -2 * MIN, "x".repeat(5000));
    await env.DB.prepare("UPDATE projects SET status_title = ?, status_intro = ?").bind("t".repeat(500), "i".repeat(5000)).run();
    const { title, intro, services, incidents } = await page();
    expect(services[0]!.name).toBe("Na me");
    expect(incidents[0]!.updates[0]!.body).toBe("One\n\nTwo three");
    expect(incidents[0]!.updates[1]!.body).toHaveLength(2000);
    expect(title).toHaveLength(120);
    expect(intro).toHaveLength(500);
    expect(await text()).toMatch(/class="text">One\n\nTwo three</);
    expect((await text()).match(/white-space:pre-line/)).not.toBeNull();
  });
});

describe("the overall state", () => {
  const cases: [states: PublicState[], expected: string][] = [
    [["operational", "operational"], "operational"],
    [["operational", "degraded"], "partial_outage"],
    [["degraded", "degraded"], "partial_outage"],
    [["operational", "operational", "down"], "partial_outage"],
    // Exactly half is not more than half.
    [["operational", "down"], "partial_outage"],
    [["operational", "down", "down"], "major_outage"],
    [["down"], "major_outage"],
    // Paused ones and those without data do not count...
    [["down", "maintenance", "no_data", "no_data"], "major_outage"],
    [["operational", "maintenance", "no_data"], "operational"],
    // ...unless there are no others.
    [["maintenance", "no_data"], "maintenance"],
    [["no_data"], "no_data"],
    [[], "no_data"],
  ];
  it.each(cases)("%j is %s", (states, expected) => expect(overallState(states)).toBe(expected));

  it("comes from shown monitors only, and is said in words with the affected service", async () => {
    await site("Web");
    await site("Hidden", { is_public: 0, state: "down" });
    expect(await page()).toMatchObject({ state: "operational", label: "All systems operational", last_checked_at: at(-MIN) });
    await site("API", { state: "down" });
    let now = await page();
    expect([now.label, headline(now)]).toEqual(["Partial outage", "API is down"]);
    await site("App", { state: "down" });
    now = await page();
    expect([now.label, headline(now)]).toEqual(["Major outage", "2 services are down"]);
    const html = await text();
    expect(html).toContain("Major outage");
    expect(html).toContain("2 services are down");
    expect(html).toContain(`<time datetime="${at(-MIN)}">10 Mar 2027, 11:59 UTC</time>`);
  });

  it("does not call everything operational when some of it is not watched", async () => {
    await site("Web");
    await site("Old", { paused: 1, state: "pending" });
    expect(await page()).toMatchObject({ state: "operational", label: "All monitored systems operational" });
  });

  it("says so when nothing is shown", async () => {
    expect(await page()).toMatchObject({ state: "no_data", label: "No data yet", services: [], last_checked_at: null });
    expect(await text()).toContain("No services are shown here yet.");
  });
});

describe("states by type", () => {
  const stateOf = async () => (await page()).services[0]!.state;

  it("a late callback is degraded, not down", async () => {
    const id = await insertMonitor(project, callback({ is_public: 1, public_name: "Backup", state: "late" }));
    await incident(id, -HOUR, null, { cause: "No callback in time" });
    const now = await page();
    expect(now).toMatchObject({ state: "partial_outage", services: [{ state: "degraded" }], incidents: [{ impact: "degraded" }] });
    const html = await text();
    expect(html).toContain("Backup is degraded");
    expect(html).not.toMatch(/callback|late\b/i);
  });

  it("an expiring certificate is operational, an expired one degraded, an unreadable one what is known of it", async () => {
    const look = (state: string, expires: number | null) =>
      ({ certificate: JSON.stringify({ state, checked_at: at(0), read_at: at(0), starts_at: at(-80 * DAY) }), certificate_expires_at: expires === null ? null : at(expires) });
    for (const [row, expected] of [
      [look("read", 60 * DAY), "operational"],
      [look("read", DAY), "operational"],
      [look("read", -1), "degraded"],
      [look("cloudflare", null), "operational"],
      [look("unreadable", DAY), "operational"],
      [look("unreadable", -DAY), "no_data"],
      [look("unreadable", null), "no_data"],
      [{}, "no_data"],
      [{ ...look("read", -1), paused: 1 }, "maintenance"],
    ] as const) {
      await env.DB.prepare("DELETE FROM monitors").run();
      await insertMonitor(project, { type: "certificate", config: '{"host":"www.site.example"}', is_public: 1, public_name: "Certificate", ...row });
      expect(await stateOf(), JSON.stringify(row)).toBe(expected);
    }
    expect((await page()).services[0]).toMatchObject({ uptime_90d: null, days: [] });
    expect(await text()).not.toMatch(/expir|class="bar"/i);
  });

  it("deployment mode shows nothing: the last real state stays", async () => {
    const id = await site("Web");
    const before = await text();
    await startMonitorDeployment(env, owner(), id, 10, clock);
    expect(await text()).toBe(before);
    expect(await stateOf()).toBe("operational");
  });
});

describe("days", () => {
  it("are coloured by one rule", () => {
    const whole = 86_400;
    expect(dayLevel(0, whole)).toBe("good");
    expect(dayLevel(1, whole)).toBe("minor");
    expect(dayLevel(864, whole)).toBe("minor");
    expect(dayLevel(865, whole)).toBe("major");
    expect(dayLevel(whole, whole)).toBe("major");
    expect(dayLevel(0, 0)).toBe("none");
  });

  it("are 90, today last, from the roll-ups, and one without data differs from a good one", async () => {
    const id = await site("Web");
    await rollup(id, 90, { downtime_seconds: 86_400 }); // one too old
    await rollup(id, 89);
    await rollup(id, 3, { downtime_seconds: 864, failures: 14 });
    await rollup(id, 2, { downtime_seconds: 8640, failures: 144 });
    await rollup(id, 1, { checks: 0 });
    const { days } = (await page()).services[0]!;
    expect(days).toHaveLength(90);
    expect(days[0]).toEqual({ day: day(89), uptime: 1, level: "good" });
    expect(days.slice(-5)).toEqual([
      { day: day(4), uptime: null, level: "none" },
      { day: day(3), uptime: 0.99, level: "minor" },
      { day: day(2), uptime: 0.9, level: "major" },
      { day: day(1), uptime: null, level: "none" },
      { day: day(0), uptime: 1, level: "good" },
    ]);
    const html = await text();
    for (const said of ["8 Mar 2027: 90.00%, outage", "7 Mar 2027: 99.00%, some downtime", "9 Mar 2027: no data", "10 Mar 2027: 100%, no downtime"]) {
      expect(html).toContain(`title="${said}"><span class="hide">${said}</span>`);
    }
    expect(html.match(/<li class="none"/g)).toHaveLength(86);
  });

  it("count today, and yesterday until its roll-up is there, from the incidents", async () => {
    const id = await site("Web");
    await incident(id, -13 * HOUR, -11 * HOUR); // an hour on each side of midnight
    await check(id, at(-DAY));
    const last = async () => (await page()).services[0]!.days.slice(-3).map(({ uptime }) => uptime);
    expect(await last()).toEqual([null, 0.9583, 0.9166]);
    await rollup(id, 1, { downtime_seconds: 3600 });
    expect(await last()).toEqual([null, 0.9583, 0.9166]);
    // Not checked since before today: nobody knows.
    await env.DB.prepare("DELETE FROM incidents").run();
    await env.DB.prepare("UPDATE monitors SET last_checked_at = ?").bind(at(-20 * HOUR)).run();
    await env.DB.prepare("DELETE FROM checks WHERE checked_at > ?").bind(at(-20 * HOUR)).run();
    expect((await last())[2]).toBeNull();
  });

  it("of a callback are judged by its misses, not by how often it is called", async () => {
    const id = await insertMonitor(project, callback({ is_public: 1, public_name: "Weekly", state: "up", created_at: at(-10 * DAY), first_ping_at: at(-10 * DAY), last_checked_at: at(-3 * DAY) }));
    for (let ago = 1; ago <= 10; ago++) await rollup(id, ago, { checks: 0, downtime_seconds: ago === 5 ? 43_200 : 0, watched_seconds: ago === 10 ? 43_200 : 86_400 });
    const service = (await page()).services[0]!;
    expect(service.days.filter(({ level }) => level === "good")).toHaveLength(10);
    // 10 days, the first and today half of one each.
    expect(service.uptime_90d).toBe(0.95);
  });

  it("make the uptime of 90 days, over those with data, rounded down", async () => {
    const id = await site("Web");
    for (let ago = 1; ago <= 9; ago++) await rollup(id, ago);
    expect((await page()).services[0]!.uptime_90d).toBe(1);
    await env.DB.prepare("UPDATE daily_rollups SET downtime_seconds = 1 WHERE day = ?").bind(day(4)).run();
    expect((await page()).services[0]!.uptime_90d).toBe(0.9999);
    expect(percent(0.9999)).toBe("99.99%");
    expect(percent(1)).toBe("100%");
    await env.DB.prepare("UPDATE daily_rollups SET downtime_seconds = 43200 WHERE day = ?").bind(day(4)).run();
    // Half a day of nine and a half.
    expect((await page()).services[0]!.uptime_90d).toBe(0.9473);
  });

  const job = (row: Record<string, unknown> = {}) =>
    insertMonitor(project, callback({ is_public: 1, public_name: "Backup", state: "up", created_at: at(-10 * DAY), first_ping_at: at(-10 * DAY), last_checked_at: at(-MIN), ...row }));
  const levels = async (n: number) => (await page()).services[0]!.days.slice(-n).map(({ level }) => level);

  it("of a callback have no data before its first ping ever", async () => {
    const id = await job({ first_ping_at: null, last_checked_at: null, state: "pending" });
    expect(await levels(3)).toEqual(["none", "none", "none"]);
    expect((await page()).services[0]!.uptime_90d).toBeNull();
    await env.DB.prepare("UPDATE monitors SET first_ping_at = ?1, last_checked_at = ?1 WHERE id = ?2").bind(at(-13 * HOUR), id).run();
    expect(await levels(3)).toEqual(["none", "good", "good"]);
    await runDailyRollup(env, clock);
    expect(await levels(3)).toEqual(["none", "good", "good"]);
  });

  it("have no data when paused all through, whatever the type, and leave them out of the uptime", async () => {
    for (const make of [() => site("Web", { created_at: at(-10 * DAY) }), () => job()]) {
      await env.DB.prepare("DELETE FROM monitors").run();
      const id = await make();
      for (const ago of [1, 2, 3, 4]) await check(id, at(-ago * DAY));
      // Yesterday and the day before, and today up to now; an hour down four days ago.
      await pause(id, -2.5 * DAY, null);
      await env.DB.prepare("UPDATE monitors SET paused = 1").run();
      await incident(id, -4 * DAY, -4 * DAY + HOUR);
      expect(await levels(3)).toEqual(["none", "none", "none"]);
      await runDailyRollup(env, clock);
      expect(await levels(5)).toEqual(["major", "good", "none", "none", "none"]);
      await env.DB.prepare("DELETE FROM pauses").run();
      expect((await levels(1))[0], "without the pause it would show").toBe("good");
    }
  });

  it("have the same colour before the roll-up has run and after, for every kind of day", async () => {
    const yesterday = [-36 * HOUR, -12 * HOUR] as const;
    const kinds: Record<string, () => Promise<unknown>> = {
      "http, checked": async () => check(await site("Web"), at(-DAY)),
      "http, checked today only": () => site("Web"),
      "http, checked in deployment mode only": async () => insert("checks", { monitor_id: await site("Web"), checked_at: at(-DAY), ok: 1, deploying: 1 }),
      "http, paused all day": async () => pause(await site("Web"), ...yesterday),
      "http, paused half the day": async () => {
        const id = await site("Web");
        await check(id, at(-DAY));
        await pause(id, -36 * HOUR, -DAY);
        await incident(id, -20 * HOUR, -20 * HOUR + 10 * MIN);
      },
      "http, down without a check": async () => incident(await site("Web"), -20 * HOUR, -18 * HOUR),
      "callback, no ping that day": () => job({ last_checked_at: at(-3 * DAY) }),
      "callback, never called": () => job({ first_ping_at: null, last_checked_at: null }),
      "callback, first called today": () => job({ first_ping_at: at(-HOUR) }),
      "callback, paused all day": async () => pause(await job(), ...yesterday),
      "callback, late": async () => incident(await job(), -20 * HOUR, -18 * HOUR),
    };
    const seen: Record<string, string> = {};
    for (const [kind, make] of Object.entries(kinds)) {
      await env.DB.prepare("DELETE FROM monitors").run();
      await make();
      const before = (await page()).services[0]!.days.at(-2)!;
      await runDailyRollup(env, clock);
      expect((await page()).services[0]!.days.at(-2), kind).toEqual(before);
      seen[kind] = before.level;
    }
    expect(Object.values(seen)).toEqual(["good", "none", "none", "none", "minor", "major", "good", "none", "none", "none", "major"]);
  });

  it("yesterday goes by a check made yesterday, not by one since", async () => {
    const id = await site("Web");
    expect(await levels(2)).toEqual(["none", "good"]);
    await check(id, at(-12 * HOUR - 1));
    expect(await levels(2)).toEqual(["good", "good"]);
  });

  it("never get a better colour as the day goes on", async () => {
    const id = await site("Web");
    clock.set("2027-03-10T00:20:00.000Z");
    await check(id, at(-15 * MIN));
    const down = await incident(id, -10 * MIN, null);
    const colour = async () => (await levels(1))[0];
    expect(await colour()).toBe("minor");
    // The percentage is still out of the time so far.
    expect((await page()).services[0]!.days.at(-1)!.uptime).toBe(0.5);
    await env.DB.prepare("UPDATE incidents SET closed_at = ?, close_reason = 'recovered' WHERE id = ?").bind(at(0), down).run();
    for (const time of ["00:21", "06:00", "23:59"]) {
      clock.set(`2027-03-10T${time}:00.000Z`);
      expect(await colour(), time).toBe("minor");
    }
    await incident(id, -5 * MIN, 0);
    expect(await colour()).toBe("major");
  });

  it("today of a callback that is paused all day has no data, and of one paused since noon has", async () => {
    const id = await job();
    clock.set("2027-03-09T23:59:00.000Z");
    await pauseMonitor(env, owner(), id, clock);
    clock.set(START);
    expect(await levels(2)).toEqual(["good", "none"]);
    await resumeMonitor(env, owner(), id, clock);
    clock.advance(3600);
    expect((await page()).services[0]!.days.at(-1)).toMatchObject({ uptime: 1, level: "good" });
    await pauseMonitor(env, owner(), id, clock);
    clock.advance(3600);
    expect(await levels(1)).toEqual(["good"]);
  });

  it("add up to the uptime the panel shows, over deployment mode, pauses, incidents and the first ping", async () => {
    for (const type of ["http", "callback"]) {
      await env.DB.prepare("DELETE FROM monitors").run();
      const created_at = at(-9 * DAY);
      const id = type === "http" ? await site("Web", { created_at }) : await job({ created_at, first_ping_at: at(-8.25 * DAY) });
      for (let ago = 1; ago <= 9; ago++) await check(id, at(-ago * DAY));
      await incident(id, -8.5 * DAY, -8 * DAY);
      await incident(id, -6 * DAY, -6 * DAY + 5 * HOUR);
      await insert("deployments", { id: newId(), monitor_id: id, started_at: at(-6 * DAY + HOUR), ends_at: at(-6 * DAY + 2 * HOUR) });
      await insert("deployments", { id: newId(), project_id: project, started_at: at(-3 * HOUR), ends_at: at(-2 * HOUR) });
      await pause(id, -4 * DAY, -2 * DAY + HOUR);
      await incident(id, -2.5 * HOUR, -1.5 * HOUR);
      const uptimes = async () => {
        const [shown, panel] = [(await page()).services[0]!.uptime_90d!, (await getMonitor(env, owner(), id, clock)).uptime_30d!];
        expect(shown, type).toBe(Math.floor(panel * 1e4) / 1e4);
        return shown;
      };
      await runDailyRollup(env, clock);
      // Hours: all there are, less the pause and two hours of deployment mode.
      const [watched, down] = type === "http" ? [9 * 24 - 49 - 2, 12 + 4 + 0.5] : [8.25 * 24 - 49 - 2, 6 + 4 + 0.5];
      expect(await uptimes()).toBe(Math.floor((1 - down / watched) * 1e4) / 1e4);
    }
  });

  it("do not count minutes in deployment mode, today or once rolled up", async () => {
    const id = await site("Web", { created_at: at(-2 * DAY - 12 * HOUR) });
    for (const start of [-DAY, -2 * HOUR]) {
      await insert("checks", { monitor_id: id, checked_at: at(start), ok: 1 });
      await incident(id, start, start + HOUR);
      await insert("deployments", { id: newId(), ...(start === -DAY ? { project_id: project } : { monitor_id: id }), started_at: at(start), ends_at: at(start + HOUR) });
    }
    expect((await page()).services[0]!.uptime_90d).toBe(1);
    await runDailyRollup(env, clock);
    const { uptime_90d, days } = (await page()).services[0]!;
    expect(uptime_90d).toBe(1);
    expect(days.slice(-2).map(({ level }) => level)).toEqual(["good", "good"]);
    // Without the windows it would show.
    await env.DB.prepare("DELETE FROM deployments").run();
    expect((await page()).services[0]!.days.at(-1)!.level).toBe("major");
  });
});

describe("incidents", () => {
  it("come open first, then closed, each newest first, with their updates newest first", async () => {
    const [a, b] = [await site("A", { state: "down" }), await site("B")];
    const open = await incident(a, -5 * DAY, null);
    await incident(b, -HOUR, -MIN);
    await incident(b, -2 * DAY, -2 * DAY + 22 * MIN);
    await update(open, -3 * MIN, "First", "investigating");
    await update(open, -MIN, "Third", "monitoring");
    await update(open, -2 * MIN, "Second", "identified");
    const { incidents } = await page();
    expect(incidents.map(({ service, status, opened_at }) => [service, status, opened_at])).toEqual([["A", "open", at(-5 * DAY)], ["B", "resolved", at(-HOUR)], ["B", "resolved", at(-2 * DAY)]]);
    expect(incidents[0]!.updates.map(({ body }) => body)).toEqual(["Third", "Second", "First"]);
    const section = (await text()).split("<h2>Incidents</h2>")[1]!;
    const order = ["A is down", "Third", "Second", "First", "B was down", "Resolved after 22 minutes"].map((part) => section.indexOf(part));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order).not.toContain(-1);
    expect(section).toContain(`<time datetime="${at(-MIN)}">10 Mar 2027, 11:59 UTC</time></span> <strong>Monitoring.</strong>`);
  });

  it("are there for 14 days after they closed", async () => {
    const id = await site("Web");
    await incident(id, -20 * DAY, -14 * DAY - 1);
    expect((await page()).incidents).toEqual([]);
    expect(await text()).toContain("No incidents in the last 14 days");
    await incident(id, -20 * DAY, -14 * DAY);
    expect((await page()).incidents).toHaveLength(1);
    expect(await text()).not.toContain("No incidents");
  });

  it("that ended by pausing or an edit are not called resolved", async () => {
    const id = await site("Web");
    await incident(id, -2 * HOUR, -HOUR, { close_reason: "paused" });
    expect((await page()).incidents[0]!.status).toBe("closed");
    expect(await text()).toContain("Closed after 60 minutes");
  });

  it("are limited, and the page says how many are left out", async () => {
    const id = await site("Web", { state: "down" });
    const open = await incident(id, -30 * DAY, null);
    for (let i = 0; i < INCIDENTS_MAX + 3; i++) await incident(id, -(i + 2) * HOUR, -(i + 2) * HOUR + MIN);
    for (let i = 0; i < UPDATES_MAX + 1; i++) await update(open, -i * MIN, `Text ${i}`);
    const now = await page();
    expect(now.incidents).toHaveLength(INCIDENTS_MAX + 1);
    expect(now.incidents[0]).toMatchObject({ status: "open", more_updates: 1 });
    expect(now.incidents[0]!.updates).toHaveLength(UPDATES_MAX);
    expect(now.more_incidents).toBe(3);
    const html = await text();
    expect(html).toContain("1 earlier update is not shown.");
    expect(html).toContain("3 more in the last 14 days are not shown.");
  });

  it("show an update as soon as it is posted", async () => {
    const id = await incident(await site("Web", { state: "down" }), -HOUR, null);
    await postStatusUpdate(env, agent({ [project]: ["status"] }, "AGENT-NAME"), id, { stage: "identified", body: "A failover did not complete." }, clock);
    const html = await text();
    expect(html).toContain("A failover did not complete.");
    expect(html).not.toContain("AGENT-NAME");
  });
});

describe("the three forms", () => {
  it("the JSON is the object the page is made of", async () => {
    const id = await site("Web", { state: "down" });
    await rollup(id, 1, { downtime_seconds: 600 });
    await update(await incident(id, -HOUR, null), -MIN, "On it");
    const response = await get(`/status/${slug}.json`);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=30");
    const data = (await response.json()) as StatusPage;
    expect(data).toEqual(await page());
    const html = await text();
    for (const fact of [data.title, data.label, headline(data), data.services[0]!.name, percent(data.services[0]!.uptime_90d!), data.incidents[0]!.opened_at, data.incidents[0]!.updates[0]!.body]) {
      expect(html).toContain(fact);
    }
    for (const { uptime, level } of data.services[0]!.days) if (uptime !== null) expect(html).toContain(`<li class="${level}" title="`);
  });

  it("the feed has an entry per incident that keeps its id and says when it changed", async () => {
    const id = await incident(await site("Web", { state: "down" }), -HOUR, null);
    const response = await get(`/status/${slug}/feed.xml`);
    expect(response.headers.get("Content-Type")).toBe("application/atom+xml; charset=utf-8");
    const before = await response.text();
    const entryId = /<entry><id>([^<]+)</.exec(before)![1]!;
    expect(entryId).toMatch(/^tag:finch\.example,2026:incident\/[0-9a-f]{20}$/);
    expect(before).toContain(`<updated>${at(-HOUR)}</updated>`);
    await update(id, -MIN, "On it", "identified");
    const after = await text("/feed.xml");
    expect(after).toContain(entryId);
    expect(after).toContain(`<updated>${at(-MIN)}</updated>`);
    expect(after).toContain("10 Mar 2027, 11:59 UTC, Identified: On it");
    // Every element that opens closes, in order.
    const open: string[] = [];
    for (const [, close, name, self] of after.replace(/<\?.*?\?>/, "").matchAll(/<(\/?)([a-z]+)[^>]*?(\/?)>/g)) {
      if (close) expect(open.pop()).toBe(name);
      else if (!self) open.push(name!);
    }
    expect(open).toEqual([]);
  });
});

describe("over HTTP", () => {
  it("has a policy without scripts whose hash is that of the page's one style", async () => {
    await site("Web");
    const response = await get(`/status/${slug}`);
    const html = await response.text();
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    expect(styles).toHaveLength(1);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(styles[0]![1]));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(response.headers.get("Content-Security-Policy")).toBe(
      `default-src 'none'; style-src 'sha256-${hash}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    // The hash does not cover style attributes, and nothing is loaded.
    expect(html).not.toMatch(/\sstyle=|<script|\ssrc=|@import|url\(/);
    expect([...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href!.slice(0, 8))).toEqual(["data:ima", "/status/", "https://"]);
    expect(html.split("<a ")).toHaveLength(2);
    expect(html).toContain(FOOTER_LINK);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=30", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
    });
    // So that a public page can be found.
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
  });

  it("answers HEAD without a body, and refuses other methods", async () => {
    await site("Web");
    for (const suffix of ["", ".json", "/feed.xml"]) {
      const [head, full] = [await get(`/status/${slug}${suffix}`, { method: "HEAD" }), await get(`/status/${slug}${suffix}`)];
      expect([head.status, await head.text(), [...head.headers]]).toEqual([200, "", [...full.headers]]);
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
        const refused = await get(`/status/${slug}${suffix}`, { method });
        expect([refused.status, refused.headers.get("Allow")]).toEqual([405, "GET, HEAD"]);
      }
    }
    expect((await get("/status/unknown", { method: "POST" })).status).toBe(405);
  });

  it("answers 304 to who has this version, and not when the page has changed or is gone", async () => {
    const id = await site("Web");
    const etag = (await get(`/status/${slug}`)).headers.get("ETag")!;
    const again = (value = etag) => get(`/status/${slug}`, { headers: { "If-None-Match": value } });
    clock.advance(5);
    for (const value of [etag, `W/${etag}`, `"x", ${etag}`]) {
      const response = await again(value);
      expect([response.status, await response.text(), response.headers.get("ETag")]).toEqual([304, "", etag]);
    }
    await env.DB.prepare("UPDATE monitors SET state = 'down' WHERE id = ?").bind(id).run();
    expect((await again()).status).toBe(200);
    await env.DB.prepare("UPDATE projects SET status_public = 0").run();
    expect((await again()).status).toBe(404);
    expect((await again("*")).status).toBe(404);
  });

  it("stops a page made non-public within 30 seconds, Finch's cache and the browser's together", async () => {
    await site("Web");
    const cached = (path = `/status/${slug}`, init: RequestInit = {}) => statusPage(new Request(`${ORIGIN}${path}`, init), env, undefined, clock);
    const fresh = await cached();
    expect(fresh.headers.get("Cache-Control")).toBe("public, max-age=30");
    const body = await fresh.text();
    await env.DB.prepare("UPDATE projects SET status_public = 0").run();
    clock.advance(20);
    // A query string makes no copy of its own.
    const hit = await cached(`/status/${slug}?x=1`);
    expect([hit.status, await hit.text()]).toEqual([200, body]);
    expect(hit.headers.get("Cache-Control")).toBe("public, max-age=10");
    expect([...hit.headers.keys()]).toEqual([...fresh.headers.keys()]);
    expect((await cached(undefined, { headers: { "If-None-Match": fresh.headers.get("ETag")! } })).status).toBe(304);
    expect(await (await cached(undefined, { method: "HEAD" })).text()).toBe("");
    clock.advance(MAX_AGE - 20);
    expect((await cached()).status).toBe(404);
    // And a page is there at once when it is made public: a 404 is not kept.
    await env.DB.prepare("UPDATE projects SET status_public = 1").run();
    expect((await cached()).status).toBe(200);
  });

  it("says that it is unavailable when the database fails, and nothing else", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const DB = { prepare: () => { throw new Error("D1 SECRET"); } } as unknown as D1Database;
    const response = await get(`/status/${slug}`, {}, { ...env, DB });
    expect([response.status, response.headers.get("Cache-Control")]).toEqual([503, "no-store"]);
    expect(await response.text()).not.toContain("SECRET");
    logged.mockRestore();
  });
});

describe("the owner's side", () => {
  it("previews the page before it is public, for the owner only", async () => {
    await site("Web");
    await env.DB.prepare("UPDATE projects SET status_public = 0").run();
    const { status, body } = await json(`/admin/api/projects/${project}/status-page`);
    expect(status).toBe(200);
    expect(body.page).toMatchObject({ title: "Example status", services: [{ name: "Web" }] });
    expect((await call(`/admin/api/projects/${project}/status-page`, { auth: false })).status).toBe(401);
    expect((await json(`/admin/api/projects/${newId()}/status-page`)).status).toBe(404);
    expect((await appError(previewStatusPage(env, agent({ [project]: ["read", "operate", "manage", "status"] }), project))).status).toBe(403);
    expect((await call(`/status/${slug}`, { auth: false })).status).toBe(404);
  });

  it("sets an intro of up to 500 characters, which agents do not get with the project", async () => {
    const made = await createProject(env, owner(), { name: "Intro", status_intro: "One\nTwo" });
    expect(made.status_intro).toBe("One\nTwo");
    expect((await updateProject(env, owner(), made.id, { name: "Same" })).status_intro).toBe("One\nTwo");
    expect((await updateProject(env, owner(), made.id, { status_intro: null })).status_intro).toBeNull();
    expect((await appError(updateProject(env, owner(), made.id, { status_intro: "x".repeat(501) }))).status).toBe(400);
    expect(await getProject(env, agent({ [made.id]: ["read"] }), made.id)).not.toHaveProperty("status_intro");
  });

  it("uses the project's name when the page has no title", async () => {
    await env.DB.prepare("UPDATE projects SET status_title = NULL").run();
    expect((await page()).title).toBe("Example");
  });
});
