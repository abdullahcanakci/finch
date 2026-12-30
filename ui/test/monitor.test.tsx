import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../src/api/types";
import { shortDate, time } from "../src/lib/format";
import { gridValue, lines } from "../src/screens/monitors/ResponseChart";
import { pingEvents } from "../src/screens/monitors/CallbackDetail";
import { alert, at, callback, cert, certificate, check, DAY, history, HOUR, http, incident, mockApi, refuse, renderApp, type RouteTable, rowsOf } from "./utils";

const MIN = 60_000;
const open = async (monitor: MonitorDetail, routes: RouteTable = {}) => {
  const api = mockApi({ ...routes, "GET /monitors/m1": { body: { monitor } } });
  renderApp("/monitors/m1");
  await screen.findByRole("heading", { level: 1, name: monitor.name });
  return api;
};
const openView = async (monitor: MonitorDetail, routes: RouteTable = {}) => {
  mockApi({ ...routes, "GET /monitors/m1": { body: { monitor } } });
  const view = renderApp("/monitors/m1");
  await screen.findByRole("heading", { level: 1, name: monitor.name });
  return view;
};
const section = (name: string) => screen.getByRole("region", { name });
const subtitle = () => document.querySelector(".page-titles p")!.textContent;
const facts = () => [...document.querySelectorAll(".fact")].map((fact) => [fact.querySelector("dd")!.textContent, fact.querySelector("dt")!.textContent]);
const button = (name: string | RegExp) => screen.getByRole("button", { name });

const down = () => http({ state: "down", state_since: at(-14 * MIN), consecutive_failures: 14, last_result: { ok: false, status: 503, error: "bad_status", duration_ms: 1210 }, incidents: [incident()] });

describe("an HTTP monitor", () => {
  it("that is up says so, without a Now section", async () => {
    await open(http());
    expect(subtitle()).toBe("Up for 9 days. GET /health every minute.");
    expect(screen.queryByRole("region", { name: "Now" })).toBeNull();
    await waitFor(() => expect(facts()).toEqual([["99.91%", "uptime, 30 days"], ["212 ms", "median, last 6 hours"], ["–", "certificate, not watched"]]));
  });

  it("that is down shows the incident, who was told, and the reminders to come", async () => {
    await open(down(), {
      "GET /alerts\\?incident_id=i1": {
        body: { alerts: [alert(), alert({ id: "a2", channel: { id: "c2", kind: "webpush" } })] },
      },
    });
    expect(subtitle()).toBe("Down for 14 minutes. GET /health every minute.");
    await screen.findByText("Email and web push sent");
    await screen.findByText("Repeats every 30 min");
    await screen.findByText("ops@site.example · 2 devices");
    expect(rowsOf(section("Now"))).toEqual([
      ["Down", "503 Service Unavailable", "14 failed checks in a row", "14 min", `since ${time(at(-14 * MIN))}`],
      ["Alerted", "Email and web push sent", "ops@site.example · 2 devices", time(at(-13 * MIN)), "first alert"],
      ["", "Repeats every 30 min", "Until you acknowledge it", "", ""],
    ]);
  });

  it("tells apart the channels of the latest round that did not get through", async () => {
    await open(down(), {
      "GET /alerts\\?incident_id=i1": {
        body: { alerts: [
          alert({ id: "a3", step: 1, channel: { id: "c2", kind: "webpush" }, status: "failed", sent_at: null, error: "No device took it" }),
          alert({ id: "a4", step: 1 }),
          alert({ id: "a1", step: 0, created_at: at(-40 * MIN) }),
        ] },
      },
    });
    await screen.findByText("ops@site.example");
    expect(rowsOf(section("Now")).slice(1, 3)).toEqual([
      ["Not sent", "Web push could not be sent", "No device took it", time(at(-13 * MIN)), "reminder 1"],
      ["Alerted", "Email sent", "ops@site.example", time(at(-13 * MIN)), "reminder 1"],
    ]);
  });

  it("says when nobody was told because there is no channel", async () => {
    await open(down(), { "GET /channels": { body: { channels: [], kinds: [] } } });
    expect(await screen.findByText("No alert channel is set up, so nobody was told")).toBeTruthy();
  });

  it("can be acknowledged", async () => {
    let monitor = down();
    const { sent } = mockApi({
      "GET /monitors/m1": () => ({ body: { monitor } }),
      "POST /incidents/i1/acknowledge": () => {
        const acknowledged = incident({ acknowledged_at: at(0) });
        monitor = { ...monitor, incidents: [acknowledged] };
        return { body: { incident: acknowledged } };
      }
    });
    renderApp("/monitors/m1");
    fireEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("No reminders until it recovers")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    expect(sent("POST").map((call) => call.path)).toEqual(["/incidents/i1/acknowledge"]);
  });

  it("that flaps says so, also while it is up", async () => {
    await open(http({ flapping: true }));
    expect(rowsOf(section("Now"))).toEqual([["Flapping", "It keeps going down and coming back", "One alert until it settles, not one each time", "", ""]]);
  });

  it("draws the response times, and has them as a table", async () => {
    const { calls } = await open(down(), {
      "GET /monitors/m1/history.*": { body: { history: history({ outages: [{ from: at(-14 * MIN), to: null }], outages_total: 1 }) } },
    });
    const chart = await screen.findByRole("img", { name: "Response time over the last 6 hours. Median 212 ms. 1 outage." });
    expect(chart.querySelectorAll("polyline")).toHaveLength(1);
    expect(chart.querySelectorAll("rect")).toHaveLength(1);
    expect(within(chart).getByText(`Down since ${time(at(-14 * MIN))}`)).toBeTruthy();
    fireEvent.pointerMove(chart, { clientX: 730 });
    expect(document.querySelector(".chart-readout")!.textContent).toContain(`No answer in time at ${time(at(-3 * MIN))}, 3 of 3 failed`);
    fireEvent.pointerLeave(chart);

    fireEvent.click(button("Table"));
    expect(screen.queryByRole("img", { name: /^Response time/ })).toBeNull();
    expect(screen.getAllByRole("row").map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ["From", "Median", "Failed"], [time(at(-3 * MIN)), "–", "3 of 3"], [time(at(-6 * MIN)), "224 ms", "1 of 3"], [time(at(-9 * MIN)), "200 ms", "0 of 3"],
    ]);

    fireEvent.click(button("24 h"));
    await waitFor(() => expect(calls.at(-1)!.path).toBe("/monitors/m1/history?hours=24"));
    expect(calls.filter((call) => call.path.includes("history")).map((call) => call.path)).toEqual(["/monitors/m1/history?hours=6", "/monitors/m1/history?hours=24"]);
  });

  it("has times below a day's chart, whose window is a little longer than a day, and dates below a week's", async () => {
    for (const [from, words] of [[at(-DAY - 15 * MIN), time], [at(-7 * DAY), shortDate]] as const) {
      const { unmount } = await openView(http(), { "GET /monitors/m1/history.*": { body: { history: history({ from }) } } });
      await screen.findByRole("img", { name: /^Response time/ });
      const labels = [...document.querySelectorAll(".chart-labels text")].slice(2).map((label) => label.textContent);
      expect(labels[0]).toBe(words(from));
      expect(labels[2]).toBe(words(at(0)));
      unmount();
    }
  });

  it("cuts a long path in the line under its title", async () => {
    await open(http({ url: `https://api.site.example/${"long/".repeat(40)}?token=1` }));
    expect(subtitle()).toBe("Up for 9 days. GET /long/long/long/long/long/long/… every minute.");
  });

  it("counts every outage, also those the list was cut by", async () => {
    await open(http(), { "GET /monitors/m1/history.*": { body: { history: history({ outages: [{ from: at(-14 * MIN), to: null }], outages_total: 230 }) } } });
    const chart = await screen.findByRole("img", { name: "Response time over the last 6 hours. Median 212 ms. 230 outages." });
    expect(chart.querySelectorAll(".chart-outage")).toHaveLength(1);
  });

  it("lists recent checks and past incidents, the older ones behind a line", async () => {
    const checks = Array.from({ length: 12 }, (_, index) => check({ checked_at: at(-index * MIN) }));
    checks[0] = check({ checked_at: at(0), ok: false, status: null, error: "timeout", duration_ms: 10_000, colo: null, deploying: true });
    await open(http({ checks, incidents: [incident({ opened_at: at(-12 * DAY), closed_at: at(-12 * DAY + 22 * MIN), close_reason: "recovered" }), incident({ id: "i2", opened_at: at(-20 * DAY), closed_at: at(-20 * DAY + 3 * HOUR), close_reason: "paused" })] }));
    const rows = rowsOf(section("Recent checks"));
    expect(rows).toHaveLength(10);
    expect(rows.slice(0, 2)).toEqual([[time(at(0)), "Timed out", "Failed · while deploying", "10.0 s", ""], [time(at(-MIN)), "200 OK", "Passed · from IST", "182 ms", ""]]);
    fireEvent.click(button("2 earlier"));
    expect(rowsOf(screen.getByRole("list", { name: "Earlier checks" }))).toHaveLength(2);
    expect(rowsOf(section("Past incidents")).map((row) => row.slice(0, 3))).toEqual([
      [shortDate(at(-12 * DAY)), "Down for 22 minutes", "HTTP 503"], [shortDate(at(-20 * DAY)), "Down for 3 hours", "HTTP 503, ended by a pause"],
    ]);
  });

  it("checks now, and says what came of it", async () => {
    const { sent } = await open(http(), { "POST /monitors/m1/check": { body: { monitor: http(), check: check({ ok: false, status: 502, error: "bad_status", duration_ms: 90 }) } } });
    fireEvent.click(button("Check now"));
    expect(await screen.findByText("502 Bad Gateway in 90 ms")).toBeTruthy();
    expect(sent("POST")).toHaveLength(1);
  });

  it("pauses and resumes; while paused there is nothing to check or deploy", async () => {
    let monitor = http();
    const { sent } = mockApi({
      "GET /monitors/m1": () => ({ body: { monitor } }),
      "POST /monitors/m1/(pause|resume)": (_, [, what]) => {
        monitor = http(what === "pause" ? { state: "paused", state_since: at(0) } : {});
        return { body: { monitor } };
      }
    });
    renderApp("/monitors/m1");
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    const resume = await screen.findByRole("button", { name: "Resume" });
    expect(subtitle()).toBe("Paused for less than a minute. GET /health every minute.");
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Deployment mode" })).toBeNull();
    fireEvent.click(resume);
    await screen.findByRole("button", { name: "Pause" });
    expect(sent("POST").map((call) => call.path)).toEqual(["/monitors/m1/pause", "/monitors/m1/resume"]);
  });

  it("shows the certificate it also watches: expiring, Cloudflare's, or unreadable", async () => {
    const states: [Parameters<typeof certificate>[0], string[], string[]][] = [
      [{}, ["Expiring", "in 12 days"], ["12 days", "certificate left"]],
      [{ state: "cloudflare", expires_at: null, starts_at: null, read_at: null }, ["Cloudflare", ""], ["Cloudflare", "certificate"]],
      [{ state: "unreadable", expires_at: null, starts_at: null, read_at: null, reason: "tls13_only" }, ["Unreadable", time(at(-5 * HOUR))], ["Unknown", "certificate, unreadable"]],
      [{ state: "expired", expires_at: at(-2 * DAY) }, ["Expired", "2 days ago"], ["Expired", "certificate"]],
    ];
    for (const [over, row, fact] of states) {
      await open(http({ watch_certificate: true, certificate: certificate(over) }));
      const [found] = rowsOf(section("Certificate"));
      expect([found![0], found![3]]).toEqual(row);
      expect(facts()[2]).toEqual(fact);
      cleanup();
    }
  });
});

describe("deployment mode", () => {
  it("starts for ten minutes, or as many as asked, up to 60", async () => {
    const { sent } = await open(http(), { "POST /monitors/m1/deployment": { body: { monitor: http() } } });
    // Off, it is one quiet line at the foot of the screen, under no heading.
    expect(screen.queryByRole("heading", { name: "Deployment mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    fireEvent.click(button("Deployment mode"));
    const minutes = screen.getByLabelText("minutes") as HTMLInputElement;
    expect(minutes.value).toBe("10");
    fireEvent.change(minutes, { target: { value: "61" } });
    fireEvent.click(button("Start"));
    expect((await screen.findByRole("alert")).textContent).toBe("Between 1 and 60 minutes");
    expect(minutes.getAttribute("aria-invalid")).toBe("true");
    expect(sent("POST")).toHaveLength(0);
    fireEvent.change(minutes, { target: { value: "45" } });
    fireEvent.click(button("Start"));
    await waitFor(() => expect(sent("POST").map((call) => [call.path, call.body])).toEqual([["/monitors/m1/deployment", { minutes: 45 }]]));
  });

  it("shows until when, and ends early", async () => {
    const { sent } = await open(callback({ deployment: { until: at(25 * MIN), scope: "monitor" } }), { "DELETE /monitors/m1/deployment": { body: { monitor: callback() } } });
    const until = `Deploying until ${time(at(25 * MIN))}`;
    expect(subtitle()).toBe(`${until}. Up for 9 days. Expected every 24 hours.`);
    expect(rowsOf(section("Deployment mode"))[0]!.slice(0, 3)).toEqual(["Deploying", until, "Ends in 25 min, for this monitor"]);
    fireEvent.click(button("End now"));
    await waitFor(() => expect(sent("DELETE").map((call) => call.path)).toEqual(["/monitors/m1/deployment"]));
  });

  it("of the whole project says so, and ends for the project", async () => {
    const { sent } = await open(cert({ deployment: { until: at(25 * MIN), scope: "project" } }), { "DELETE /projects/p1/deployment": { body: { project: {} } } });
    expect(rowsOf(section("Deployment mode"))[0]![2]).toBe("Ends in 25 min, for the whole project");
    fireEvent.click(button("End for project"));
    await waitFor(() => expect(sent("DELETE").map((call) => call.path)).toEqual(["/projects/p1/deployment"]));
  });
});

describe("a callback monitor", () => {
  it("shows its URL to copy, its schedule and its pings", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    await open(callback());
    const url = `${window.location.origin}/in/abc123`;
    expect(screen.getByText(url)).toBeTruthy();
    fireEvent.click(button("Copy Ping URL"));
    expect(await screen.findByText("Ping URL copied")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(url);
    expect(facts()).toEqual([["24 h", "expected every"], ["30 min", "grace"], ["29", "pings in 30 days, 1 missed"]]);
    expect(rowsOf(section("Recent pings"))[0]).toEqual([shortDate(at(-9 * HOUR)), "Received", "24 hours after the last one", time(at(-9 * HOUR)), ""]);
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });

  it("rounds the time between two pings, which are never a day apart to the second", async () => {
    await open(callback({ pings: [at(-HOUR), at(-25 * HOUR + 20_000), at(-49 * HOUR + 5000), at(-49 * HOUR - 7 * MIN)], incidents: [incident({ opened_at: at(-30 * HOUR), closed_at: at(-25 * HOUR + 20_000), close_reason: "recovered", cause: "x" })] }));
    expect(rowsOf(section("Recent pings")).map((row) => row[2])).toEqual(["24 hours after the last one", "24 hours after the last one", "None came, grace included", "7 minutes after the last one", "First one on record"]);
  });

  it("without the right to see the URL shows the schedule only", async () => {
    await open(callback({ ingest_path: null, cron: "0 2 * * *", interval_seconds: null, pings: [] }));
    expect(screen.queryByText(/\/in\//)).toBeNull();
    expect(subtitle()).toContain("Expected by cron, 0 2 * * * UTC.");
    expect(facts()[0]).toEqual(["0 2 * * *", "cron schedule, UTC"]);
    expect(screen.getByText("No pings yet")).toBeTruthy();
  });

  it("that is late says since when, and which reminders come", async () => {
    await open(callback({ state: "late", state_since: at(-41 * MIN), next_expected_at: at(-71 * MIN), incidents: [incident({ opened_at: at(-41 * MIN), cause: "No callback in time" })] }));
    expect(subtitle()).toBe("Late by 41 minutes. Expected every 24 hours.");
    await screen.findByText("Repeats every 60 min").catch(() => screen.getByText("Repeats every 1 h"));
    const [row] = rowsOf(section("Now"));
    expect(row).toEqual(["Late", `No ping since ${time(at(-9 * HOUR))}`, `Due ${time(at(-71 * MIN))}, 30 min grace`, "41 min", "overdue"]);
  });

  it("puts missed pings among those that came, and marks the one that ended the wait", () => {
    const events = pingEvents({
      pings: [at(-HOUR), at(-20 * HOUR), at(-48 * HOUR)],
      incidents: [
        incident({ opened_at: at(-24 * HOUR), closed_at: at(-20 * HOUR), close_reason: "recovered" }),
        incident({ opened_at: at(-90 * HOUR), closed_at: at(-89 * HOUR), close_reason: "recovered" }),
      ],
    });
    expect(events.map(({ kind, gap }) => [kind, gap])).toEqual([["received", 19 * HOUR], ["late", 28 * HOUR], ["missed", null], ["received", null]]);
  });
});

describe("a certificate monitor", () => {
  it("shows the dates, names and issuer, and which warnings went out", async () => {
    await open(cert(), {
      "GET /alerts\\?monitor_id=m1.*": {
        body: { alerts: [
          alert({ event: "certificate", step: 14, incident_id: null, created_at: at(-2 * DAY), sent_at: at(-2 * DAY) }),
          // Of the certificate before this one.
          alert({ id: "old", event: "certificate", step: 7, incident_id: null, created_at: at(-85 * DAY), sent_at: at(-85 * DAY) }),
        ] },
      },
    });
    expect(subtitle()).toBe("Expires in 12 days. Checked once a day.");
    await screen.findByText("Email sent");
    const [state] = rowsOf(section("Now"));
    expect([state![0], state![2], state![3]]).toEqual(["Expiring", "Next warnings at 7 and 1 days", "in 12 days"]);
    expect(facts()[2]).toEqual(["90 days", "lifetime"]);
    expect(screen.getByText("www.site.example, site.example")).toBeTruthy();
    expect(screen.getByText("Example Issuing CA")).toBeTruthy();
    expect(rowsOf(section("Warnings")).map(([step, name, , day]) => [step, name, day])).toEqual([
      ["14 days", "Email sent", shortDate(at(-2 * DAY))], ["7 days", "Due", shortDate(at(5 * DAY))], ["1 day", "Due", shortDate(at(11 * DAY))], ["Expiry", "Due", shortDate(at(12 * DAY))],
    ]);
    expect(rowsOf(section("Warnings"))[1]![2]).toBe("In 5 days, if not renewed");
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });

  it("leaves out steps longer than half its lifetime", async () => {
    await open(cert({ warning_days: [30, 3], certificate: certificate({ starts_at: at(-5 * DAY), expires_at: at(5 * DAY) }) }));
    expect(rowsOf(section("Warnings")).map((row) => row[0])).toEqual(["3 days", "Expiry"]);
  });

  it("of Cloudflare says there is nothing to watch", async () => {
    await open(cert({ state: "cloudflare", certificate: certificate({ state: "cloudflare", expires_at: null, starts_at: null, read_at: null, issuer: null, names: [] }) }));
    expect(rowsOf(section("Now"))[0]!.slice(0, 3)).toEqual(["Cloudflare", "Cloudflare certificate", "Renewed by Cloudflare, nothing to watch"]);
    expect(screen.queryByRole("region", { name: "Warnings" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("that cannot be read says why, and that no warning will come", async () => {
    await open(cert({ state: "unreadable", certificate: certificate({ state: "unreadable", expires_at: null, starts_at: null, read_at: null, reason: "timeout" }) }));
    expect(subtitle()).toBe("The certificate could not be read, so its expiry is not known. Checked once a day.");
    expect(rowsOf(section("Now"))[0]!.slice(0, 3)).toEqual(["Unreadable", "The certificate could not be read", "No certificate in time. No warning will come"]);
  });
});

describe("a monitor's page", () => {
  it("says when there is no such monitor", async () => {
    mockApi({ "GET /monitors/m1": refuse(404, "No such monitor", "not_found") });
    renderApp("/monitors/m1");
    expect(await screen.findByRole("heading", { level: 1, name: "Monitor not found" })).toBeTruthy();
  });

  it("offers to try again when it cannot be loaded", async () => {
    mockApi({ "GET /monitors/m1": refuse(500, "Something broke", "internal") });
    renderApp("/monitors/m1");
    expect((await screen.findByRole("alert")).textContent).toContain("Something broke");
    expect(button("Try again")).toBeTruthy();
  });

  it("gives every moment in UTC too", async () => {
    await open(http());
    const [moment] = section("Recent checks").getElementsByTagName("time");
    expect([moment!.title, moment!.dateTime]).toEqual(["2026-12-29 10:54:40 UTC", at(-20_000)]);
  });
});

describe("the chart's parts", () => {
  it("picks a round gridline with room for the highest point above it", () => {
    expect([0, 90, 212, 500, 1210, 9999].map(gridValue)).toEqual([0.5, 50, 150, 250, 800, 5000]);
  });

  it("breaks the line where nothing passed and where nothing was checked", () => {
    const point = (minute: number, ms: number | null) => ({ at: at(minute * MIN), ms, checks: 1, failures: ms === null ? 1 : 0 });
    const found = lines([point(0, 1), point(1, 2), point(2, null), point(3, 4), point(5, 5), point(9, 6)], 60);
    expect(found.map((line) => line.map(({ ms }) => ms))).toEqual([[1, 2], [4, 5], [6]]);
  });
});
