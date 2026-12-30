import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App, BASENAME } from "../src/App";
import { attention, callback, http, item, mockApi, refuse, renderApp } from "./utils";
import { NOW } from "./setup";

const nav = async () => within(await screen.findByRole("navigation", { name: "Main" }));

describe("shell", () => {
  it("has four links under /admin, and marks the current one", async () => {
    mockApi();
    renderApp("/");
    const links = (await nav()).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Monitors", "/admin/"], ["Projects", "/admin/projects"], ["Alerts", "/admin/alerts"], ["Agents", "/admin/agents"],
    ]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null, null, null]);
    fireEvent.click(links[2]!);
    expect(await screen.findByRole("heading", { level: 1, name: "Alerts" })).toBeTruthy();
    expect((await nav()).getByRole("link", { name: "Alerts" }).getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("Alerts · Finch");
  });

  it("keeps the entry of a page further in current, with a link back", async () => {
    mockApi();
    for (const [path, title, entry] of [["/projects/new", "New project", "Projects"], ["/alerts/rules", "Edit rules", "Alerts"], ["/agents/new", "New agent", "Agents"]] as const) {
      const { unmount } = renderApp(path);
      expect(await screen.findByRole("heading", { level: 1, name: title })).toBeTruthy();
      expect((await nav()).getByRole("link", { name: entry }).getAttribute("aria-current")).toBe("page");
      expect(document.querySelector(".back-link")?.textContent).toBe(`← ${entry}`);
      unmount();
    }
  });

  it("gives a page without an entry a link back, and keeps Monitors current there", async () => {
    mockApi({ "GET /monitors/m1": { body: { monitor: http() } } });
    renderApp("/monitors/m1");
    await screen.findByRole("heading", { level: 1, name: "api.site.example" });
    expect(screen.getByRole("main").querySelector(".back-link")).toMatchObject({ textContent: "← Monitors" });
    expect(screen.getByRole("main").querySelector(".back-link")?.getAttribute("href")).toBe("/admin/");
    expect((await nav()).getByRole("link", { name: "Monitors" }).getAttribute("aria-current")).toBe("page");
  });

  it("has a page for an address that is none", async () => {
    mockApi();
    renderApp("/nowhere");
    expect(await screen.findByRole("heading", { level: 1, name: "Not found" })).toBeTruthy();
  });

  it("runs in the browser under its base path", async () => {
    expect(BASENAME).toBe("/admin/");
    mockApi({ "GET /monitors/m1": { body: { monitor: http() } } });
    window.history.replaceState(null, "", "/admin/monitors/m1");
    render(<App />);
    fireEvent.click(await screen.findByRole("link", { name: "Edit" }));
    await waitFor(() => expect(window.location.pathname).toBe("/admin/monitors/m1/edit"));
    expect(document.querySelector<HTMLImageElement>(".brand img")!.getAttribute("src")).toBe("/admin/finch-mark.svg");
    window.history.replaceState(null, "", "/");
  });
});

describe("signing in", () => {
  it("shows nothing but a way to sign in without an Access session", async () => {
    const { calls } = mockApi({ "GET /health": refuse(401, "Sign in through Cloudflare Access", "unauthorized") });
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "You are not signed in" })).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(calls.every((call) => call.path === "/health")).toBe(true);
  });

  it("keeps the screen and what is typed when the session ends, says so, and goes on after a new sign-in", async () => {
    let signedIn = true;
    const gate = (body: unknown) => () => (signedIn ? { body } : refuse(401, "Sign in through Cloudflare Access", "unauthorized"));
    mockApi({
      "GET /health": gate({ ok: true, email: "owner@finch.example" }),
      "GET /monitors/m1": gate({ monitor: http() }),
      "PATCH /monitors/m1": gate({ monitor: http() }),
    });
    renderApp("/monitors/m1/edit");
    const name = await screen.findByLabelText<HTMLInputElement>("Name");
    fireEvent.change(name, { target: { value: "half-written" } });
    signedIn = false;
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const link = await screen.findByRole("link", { name: "Sign in again" });
    expect(screen.getByText("You are signed out")).toBeTruthy();
    // In a new tab: a reload here would lose the form.
    expect([link.getAttribute("href"), link.getAttribute("target")]).toEqual(["/admin/", "_blank"]);
    expect(name.isConnected).toBe(true);
    expect(name.value).toBe("half-written");
    signedIn = true;
    fireEvent(window, new Event("visibilitychange"));
    await waitFor(() => expect(screen.queryByText("You are signed out")).toBeNull());
    expect(name.isConnected).toBe(true);
    expect(name.value).toBe("half-written");
  });

  it("puts what the API returns on the page as text, never as HTML", async () => {
    const name = '<img src=x onerror="alert(1)">';
    mockApi({ "GET /attention": { body: attention({ quiet: [item({ name })] }) } });
    vi.stubGlobal("alert", vi.fn());
    renderApp("/");
    expect(await screen.findByText(name, { exact: false })).toBeTruthy();
    expect(screen.getByRole("main").querySelector("img")).toBeNull();
  });
});

describe("going to another page", () => {
  it("moves the focus to its heading, not on the first one, and again when the heading came late", async () => {
    let answer = (_: unknown) => {};
    const body = { monitor: http() };
    mockApi();
    const { client } = renderApp("/");
    await screen.findByText("api.site.example");
    expect(document.activeElement).toBe(document.body);
    fireEvent.click((await nav()).getByRole("link", { name: "Alerts" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Alerts" })));
    fireEvent.click((await nav()).getByRole("link", { name: "Monitors" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Monitors" })));

    const waiting = new Promise((resolve) => (answer = resolve));
    const { fetchMock } = mockApi({ "GET /monitors/m1": { body } });
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/monitors/m1")) await waiting;
      return real(input, init);
    });
    fireEvent.click(screen.getByRole("link", { name: /api.site.example/ }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Monitor" })));
    answer(null);
    const late = await screen.findByRole("heading", { level: 1, name: "api.site.example" });
    await waitFor(() => expect(document.activeElement).toBe(late));

    // Not taken from somebody who is using the page.
    const pause = screen.getByRole("button", { name: "Pause" });
    pause.focus();
    client.setQueryData(["monitors", "m1"], http({ name: "renamed.site.example" }));
    await screen.findByRole("heading", { level: 1, name: "renamed.site.example" });
    expect(document.activeElement).toBe(pause);
  });
});

describe("toasts", () => {
  const toasts = () => [...document.querySelectorAll(".toast > span")].map((toast) => toast.textContent);
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  it("about an error stay until dismissed or the page is left, one at a time with other news", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    let broken = true;
    mockApi({
      "GET /monitors/m1": { body: { monitor: http() } },
      "POST /monitors/m1/pause": () => (broken ? refuse(500, "Something broke", "internal") : { body: { monitor: http() } }),
      "POST /monitors/m1/deployment": { body: { monitor: http() } },
    });
    renderApp("/monitors/m1");
    await screen.findByRole("heading", { level: 1, name: "api.site.example" });
    press("Pause");
    await waitFor(() => expect(toasts()).toEqual(["Something broke"]));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toasts()).toEqual(["Something broke"]);
    // Again: the same words are not stacked.
    press("Pause");
    await vi.advanceTimersByTimeAsync(100);
    expect(toasts()).toEqual(["Something broke"]);
    // News beside it, which goes by itself.
    press("Deployment mode");
    press("Start");
    await waitFor(() => expect(toasts()).toEqual(["Something broke", "Deploying for 10 minutes"]));
    broken = false;
    press("Pause");
    await waitFor(() => expect(toasts()).toEqual(["Something broke", "Paused"]));
    await vi.advanceTimersByTimeAsync(6000);
    expect(toasts()).toEqual(["Something broke"]);
    fireEvent.click(screen.getByRole("link", { name: "Alerts" }));
    await screen.findByRole("heading", { level: 1, name: "Alerts" });
    await waitFor(() => expect(toasts()).toEqual([]));
  });

  it("go when a dialog opens; one that comes while it is open can be reached", async () => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: vi.fn(async () => { throw new Error("no"); }) } }));
    mockApi({ "GET /monitors/m1": { body: { monitor: callback() } } });
    renderApp("/monitors/m1/edit");
    const copy = await screen.findByRole("button", { name: "Copy Ping URL" });
    fireEvent.click(copy);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    press("New URL");
    const dialog = screen.getByRole("alertdialog");
    expect(toasts()).toEqual([]);
    // Something slow from before ends in an error now.
    fireEvent.click(copy);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    expect(dismiss.closest("[inert]")).toBeNull();
    const last = within(dialog).getByRole("button", { name: "Make a new URL" });
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(dismiss);
    fireEvent.click(dismiss);
    expect(toasts()).toEqual([]);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("said on the way to another page are still there on it, and gone on the next", async () => {
    mockApi({ "GET /monitors/m1": { body: { monitor: http() } }, "PATCH /monitors/m1": { body: { monitor: http() } } });
    renderApp("/monitors/m1/edit");
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "renamed" } });
    press("Save changes");
    await screen.findByRole("heading", { level: 1, name: "api.site.example" });
    expect(toasts()).toEqual(["Changes saved"]);
    fireEvent.click(screen.getByRole("link", { name: "Agents" }));
    await screen.findByRole("heading", { level: 1, name: "Agents" });
    await waitFor(() => expect(toasts()).toEqual([]));
  });
});
