import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Attention } from "../src/api/types";
import { time } from "../src/lib/format";
import { NOW } from "./setup";
import { at, attention, DAY, HOUR, item, mockApi, refuse, renderApp, rowsOf } from "./utils";

const MIN = 60_000;
const p2 = { id: "p2", name: "Shop", color: "#D9569E" as const };
const certificateRow = (over = {}) => item({ about: "certificate", certificate_state: "valid", uptime_24h: null, detail: "Certificate", time: at(71 * DAY), time_label: "Expires", ...over });

const full = attention({
  now: [
    item({ monitor_id: "down", name: "api.site.example", state: "down", detail: "HTTP 503", incident: { id: "i1", acknowledged_at: null }, time: at(-14 * MIN), time_label: "Down since" }),
    item({ monitor_id: "late", name: "nightly-backup", type: "callback", state: "late", uptime_24h: null, detail: "No callback in time", incident: { id: "i2", acknowledged_at: at(0) }, time: at(-41 * MIN), time_label: "Late since", project: p2 }),
  ],
  coming_up: [
    certificateRow({ monitor_id: "web", name: "www.site.example", certificate_state: "expiring", state: "up", time: at(12 * DAY) }),
    certificateRow({ monitor_id: "cert", name: "old.site.example", type: "certificate", certificate_state: "unreadable", state: "unreadable", time: at(20 * DAY), detail: "Certificate, from an earlier look: timed out" }),
  ],
  later: { count: 1, items: [certificateRow({ monitor_id: "later", name: "shop.site.example", type: "certificate", project: p2 })] },
  unreadable: [item({ monitor_id: "mail", name: "mail.site.example", type: "certificate", about: "certificate", state: "unreadable", certificate_state: "unreadable", uptime_24h: null, detail: "mail.site.example: Could not connect", time: at(-2 * HOUR), time_label: "Last tried" })],
  quiet: [
    item({ monitor_id: "dep", name: "docs.site.example", deployment: { until: at(30 * MIN), scope: "project" }, time: at(30 * MIN), time_label: "Deploying until" }),
    item({ monitor_id: "web", name: "www.site.example", uptime_24h: 0.99724 }),
    item({ monitor_id: "flap", name: "flaky.site.example", flapping: true, uptime_24h: null, project: p2 }),
    item({ monitor_id: "cf", name: "cdn.site.example", type: "certificate", state: "cloudflare", uptime_24h: null, detail: "cdn.site.example: Cloudflare certificate", time: at(-5 * HOUR) }),
    item({ monitor_id: "sync", name: "invoice-sync", type: "callback", uptime_24h: null, detail: "Every 15 minutes", time: at(11 * MIN), time_label: "Expected", project: p2 }),
  ],
  paused: [item({ monitor_id: "off", name: "staging.site.example", state: "paused", detail: "Not checked while paused", time: at(-2 * DAY), time_label: "Paused since" })],
});

const open = async (list: Attention = full, path = "/") => {
  const api = mockApi({ "GET /attention": { body: list } });
  renderApp(path);
  await screen.findByText(/^(Checked|Updated) |Pick the first/);
  return api;
};
const section = (name: string | RegExp) => screen.getByRole("region", { name });

describe("dashboard", () => {
  it("shows the groups in the order they deserve attention", async () => {
    await open();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Monitors");
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Now", "Coming up, next 30 days", "Certificates Finch cannot read", "Quiet", "Paused, 1 ▸"]);
    expect(rowsOf(section("Now"))).toEqual([
      ["Down", "api.site.exampleExample", "HTTP 503", "14 min", `since ${time(at(-14 * MIN))}`],
      ["Late", "nightly-backupShop", "Acknowledged · No callback in time", "41 min", "overdue"],
    ]);
    const [web, old] = rowsOf(section("Coming up, next 30 days"));
    // The expiry is of the certificate, whatever state the monitor itself is in.
    expect([web![0], web![1], web![3], web![4]]).toEqual(["Expiring", "www.site.example certificateExample", "in 12 days", "expires"]);
    expect(web![2]).toMatch(/^Valid to .*2027$/);
    expect(old!.slice(0, 2)).toEqual(["Unreadable", "old.site.exampleExample"]);
    expect(old![2]).toMatch(/^Valid to .*2027, when it could last be read$/);
    expect(rowsOf(section("Certificates Finch cannot read"))).toEqual([["Unreadable", "mail.site.exampleExample", "Could not connect", time(at(-2 * HOUR)), "last tried"]]);
    expect(rowsOf(section("Quiet")).map(([chip, name, , value, label]) => [chip, name, value, label])).toEqual([
      ["Deploying", "docs.site.exampleExample", "30 min", "left"],
      ["Up", "www.site.exampleExample", "99.72%", "24 hours"],
      ["Flapping", "flaky.site.exampleShop", "–", "24 hours"],
      ["Cloudflare", "cdn.site.exampleExample", time(at(-5 * HOUR)), "checked"],
      // A job that is not late waits here for its next ping.
      ["Up", "invoice-syncShop", "in 11 min", "next ping"],
      ["Valid", "shop.site.exampleShop", expect.any(String), "expires"],
    ]);
  });

  it("says until when it deploys, and names a certificate's host only when the row does not", async () => {
    await open(attention({
      unreadable: [item({ monitor_id: "shop", name: "Shop API", about: "certificate", certificate_state: "unreadable", uptime_24h: null, detail: "api.shop.example: could not connect", time: at(-HOUR), time_label: "Last tried" })],
      quiet: full.quiet,
    }));
    expect(rowsOf(section("Certificates Finch cannot read"))[0]![2]).toBe("api.shop.example: could not connect");
    expect(rowsOf(section("Quiet")).map(([, , detail]) => detail)).toEqual([`Deploying until ${time(at(30 * MIN))}`, "HTTP 200 in 182 ms", "HTTP 200 in 182 ms", "Cloudflare certificate", "Every 15 minutes"]);
  });

  it("links every row to its monitor, and has one filled button", async () => {
    await open();
    expect(within(section("Now")).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/admin/monitors/down", "/admin/monitors/late"]);
    expect([...document.querySelectorAll(".btn-filled")].map((button) => [button.textContent, button.getAttribute("href")])).toEqual([["New monitor", "/admin/monitors/new"]]);
  });

  it("says how long ago it checked, each second anew", async () => {
    await open();
    expect(screen.getByText("Checked 20 seconds ago")).toBeTruthy();
    vi.setSystemTime(NOW + 5000);
    expect(await screen.findByText("Checked 25 seconds ago", undefined, { timeout: 2500 })).toBeTruthy();
  });

  it("keeps what is more than 30 days away under Quiet, and hides Coming up when nothing is that near", async () => {
    await open(attention({
      later: { count: 2, items: [...full.later.items, certificateRow({ monitor_id: "web", name: "www.site.example", time: at(58 * DAY) })] },
      quiet: [full.quiet[1]!],
    }));
    expect(screen.queryByRole("region", { name: /^Coming up/ })).toBeNull();
    // The far-off certificate of an HTTP monitor has no row: the monitor has its own.
    expect(rowsOf(section("Quiet")).map(([chip, name]) => [chip, name])).toEqual([["Up", "www.site.exampleExample"], ["Valid", "shop.site.exampleShop"]]);
  });

  it("remembers in this browser whether Paused is open", async () => {
    await open();
    const toggle = () => screen.getByRole("button", { name: /^Paused, 1/ });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link", { name: /staging/ })).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByRole("link", { name: /staging/ })).toBeTruthy();
    cleanup();
    await open();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(rowsOf(section(/^Paused/))[0]!.slice(0, 3)).toEqual(["Paused", "staging.site.exampleExample", "Not checked while paused"]);
    fireEvent.click(toggle());
    expect(localStorage.getItem("finch.section.paused")).toBe("0");
  });

  it("works without localStorage", async () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, clear: () => {} });
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Paused, 1/ }));
    expect(screen.getByRole("link", { name: /staging/ })).toBeTruthy();
  });

  it("filters by project without asking again, and keeps the choice in the address", async () => {
    const { calls } = await open();
    const pills = within(screen.getByRole("group", { name: "Project" }));
    expect(pills.getAllByRole("button").map((pill) => [pill.textContent, pill.getAttribute("aria-pressed")])).toEqual([["All projects", "true"], ["Example", "false"], ["Shop", "false"]]);
    fireEvent.click(pills.getByRole("button", { name: "Shop" }));
    expect(rowsOf(section("Now")).map((row) => row[1])).toEqual(["nightly-backupShop"]);
    expect(rowsOf(section("Quiet")).map((row) => row[1])).toEqual(["flaky.site.exampleShop", "invoice-syncShop", "shop.site.exampleShop"]);
    expect(screen.queryByRole("region", { name: "Certificates Finch cannot read" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Paused/ })).toBeNull();
    expect(screen.getByRole("link", { name: "New monitor" }).getAttribute("href")).toBe("/admin/monitors/new?project=p2");
    expect(calls.filter((call) => call.path.startsWith("/attention"))).toHaveLength(1);
    fireEvent.click(pills.getByRole("button", { name: "All projects" }));
    expect(rowsOf(section("Now"))).toHaveLength(2);
  });

  it("starts filtered from a link, and ignores a project it does not know", async () => {
    await open(full, "/?project=p2");
    expect(rowsOf(section("Now"))).toHaveLength(1);
    cleanup();
    await open(full, "/?project=gone");
    expect(rowsOf(section("Now"))).toHaveLength(2);
  });

  it("has no pills for a single project, and no empty groups when all is well", async () => {
    await open(attention({ quiet: [item()] }));
    expect(screen.queryByRole("group", { name: "Project" })).toBeNull();
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Quiet"]);
  });

  it("offers the three types when there is nothing to watch yet", async () => {
    await open(attention({ last_checked_at: null }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No monitors yet");
    expect(within(section("Add a monitor")).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/admin/monitors/new?type=http", "/admin/monitors/new?type=callback", "/admin/monitors/new?type=certificate"]);
  });

  it("loads, fails, and tries again", async () => {
    let broken = true;
    mockApi({ "GET /attention": () => (broken ? refuse(500, "Something broke", "internal") : { body: full }) });
    renderApp("/");
    expect(await screen.findByText("Loading monitors")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain("Something broke");
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Now" })).toBeTruthy();
  });

  it("keeps the last answer when a refresh fails, and says so", async () => {
    let broken = false;
    mockApi({ "GET /attention": () => (broken ? refuse(500, "Something broke", "internal") : { body: full }) });
    renderApp("/");
    await screen.findByRole("region", { name: "Now" });
    broken = true;
    vi.setSystemTime(NOW + 60_000);
    // Coming back to the tab asks again.
    act(() => { document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
    expect((await screen.findByRole("alert")).textContent).toContain("This page is not up to date");
    expect(rowsOf(section("Now"))).toHaveLength(2);
  });
});
