import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MonitorDetail } from "../src/api/types";
import { ApiRequestError } from "../src/api/client";
import { changesOf, formOf, restarts, serverErrors } from "../src/screens/monitors/form";
import { RESTART_FIELDS } from "../../src/services/restart-fields";
import { attention, callback, cert, http, mockApi, project, refuse, renderApp, type RouteTable, shop } from "./utils";

const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string | RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const title = (name: string) => screen.findByRole("heading", { level: 1, name });
/** The error linked to a field, as a screen reader finds it. */
const errorOf = (label: string | RegExp) =>
  (field(label).getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)).find((element) => element?.classList.contains("field-error"))?.textContent;

describe("New monitor", () => {
  const open = async (search = "", answer: RouteTable[string] = { status: 201, body: { monitor: http({ id: "m9" }) } }) => {
    const api = mockApi({ "POST /monitors": answer, "GET /monitors/m9": { body: { monitor: http({ id: "m9", name: "made" }) } } });
    renderApp(`/monitors/new${search}`);
    await title("New monitor");
    await screen.findByRole("option", { name: "Shop" });
    return api;
  };

  it("makes an HTTP monitor and goes to it", async () => {
    const { sent } = await open();
    expect(screen.getByText("Call a URL on a schedule and check the answer.")).toBeTruthy();
    expect(document.querySelector("details")!.open).toBe(false);
    type("Name", " api.site.example ");
    type("URL", "https://api.site.example/health");
    type("Check every", "300");
    type("Body contains", "ok");
    type("Timeout", "20");
    type("Open an incident after", "3");
    press("Create monitor");
    await title("made");
    expect(sent("POST").map((call) => [call.path, call.body])).toEqual([["/monitors", {
      type: "http", name: "api.site.example", project_id: "p1", is_public: false, public_name: null, url: "https://api.site.example/health", method: "GET",
      interval_seconds: 300, expected_status: "200-299", body_contains: "ok", watch_certificate: true, timeout_seconds: 20, failure_threshold: 3,
    }]]);
  });

  it("watches no certificate of an http:// site, and looks for no text in a HEAD answer", async () => {
    const { sent } = await open();
    type("Name", "a");
    type("Body contains", "ok");
    type("URL", "http://site.example/");
    expect(field(/certificate expires/).disabled).toBe(true);
    expect(field(/certificate expires/).checked).toBe(false);
    type("Method", "HEAD");
    expect(field("Body contains").disabled).toBe(true);
    press("Create monitor");
    await waitFor(() => expect(sent("POST")[0]?.body).toMatchObject({ method: "HEAD", body_contains: null, watch_certificate: false }));
  });

  it("makes a callback monitor with an interval, also one of its own", async () => {
    const { sent } = await open("?type=callback&project=p2");
    expect(field("Project").value).toBe("p2");
    expect(screen.getByText("Finch gives you the URL to ping once the monitor is created.")).toBeTruthy();
    type("Name", "nightly");
    type("Expect a ping every", "custom");
    expect([field("Expect a ping every, number").value, field("Expect a ping every, unit").value]).toEqual(["1", "86400"]);
    type("Expect a ping every, unit", "3600");
    type("Expect a ping every, number", "");
    press("Create monitor");
    expect(errorOf("Expect a ping every")).toBe("From 1 minute to 366 days, in whole numbers");
    expect(document.activeElement).toBe(field("Expect a ping every, number"));
    type("Expect a ping every, number", "36");
    type("Grace", "0");
    press("Create monitor");
    await waitFor(() => expect(sent("POST").map((call) => call.body)).toEqual([{ type: "callback", name: "nightly", project_id: "p2", is_public: false, public_name: null, interval_seconds: 129_600, grace_seconds: 0 }]));
  });

  it("takes a cron expression in UTC, and shows the API's objection under it", async () => {
    let valid = false;
    const { sent } = await open("?type=callback", () => (valid ? { status: 201, body: { monitor: http({ id: "m9" }) } } : refuse(400, '"99" is not a valid hour')));
    press("Cron expression");
    expect(screen.getByText(/In UTC/)).toBeTruthy();
    type("Name", "weekly");
    press("Create monitor");
    expect(errorOf("Expect a ping by cron")).toBe("Give a cron expression, e.g. 0 2 * * *");
    type("Expect a ping by cron", "0 99 * * *");
    expect(errorOf("Expect a ping by cron")).toBeUndefined();
    press("Create monitor");
    await waitFor(() => expect(errorOf("Expect a ping by cron")).toBe('"99" is not a valid hour'));
    expect(document.activeElement).toBe(field("Expect a ping by cron"));
    expect(screen.queryByRole("alert")).toBeNull();
    valid = true;
    type("Expect a ping by cron", "0 2 * * 1");
    press("Create monitor");
    await title("made");
    expect(sent("POST").at(-1)!.body).toEqual({ type: "callback", name: "weekly", project_id: "p1", is_public: false, public_name: null, cron: "0 2 * * 1", grace_seconds: 1800 });
  });

  it("makes a certificate monitor, with the alert rules' days or its own", async () => {
    const { sent } = await open("?type=certificate", refuse(400, "The host is a bare host name, e.g. www.site.example"));
    expect(await screen.findByRole("option", { name: "As in the alert rules: 14, 7 and 1 days before expiry" })).toBeTruthy();
    type("Name", "site");
    type("Host", "https://site.example");
    press("Create monitor");
    await waitFor(() => expect(errorOf("Host")).toBe("The host is a bare host name, e.g. www.site.example"));
    expect(sent("POST")[0]!.body).toMatchObject({ type: "certificate", host: "https://site.example", warning_days: null });
    type("Warn", "custom");
    type("Days before expiry", "21, x");
    press("Create monitor");
    expect(errorOf("Days before expiry")).toContain("whole numbers from 1 to 90");
    type("Days before expiry", "21, 3");
    press("Create monitor");
    await waitFor(() => expect(sent("POST").at(-1)!.body).toMatchObject({ warning_days: [21, 3] }));
  });

  it("switches the type without losing what was typed", async () => {
    await open();
    type("Name", "kept");
    type("URL", "https://kept.example/");
    press("Callback");
    expect(screen.getByRole("button", { name: "Callback" }).getAttribute("aria-pressed")).toBe("true");
    expect(field("Name").value).toBe("kept");
    expect(screen.queryByLabelText("URL")).toBeNull();
    press("HTTP");
    expect(field("URL").value).toBe("https://kept.example/");
  });

  it("asks for the name visitors see when it is to be on the status page", async () => {
    const { sent } = await open();
    type("Name", "api");
    type("URL", "https://api.site.example/");
    expect(screen.queryByLabelText("Name visitors see")).toBeNull();
    fireEvent.click(field("Show on this project's status page"));
    press("Create monitor");
    expect(errorOf("Name visitors see")).toContain("The status page shows this name");
    expect(sent("POST")).toHaveLength(0);
    type("Name visitors see", "API");
    press("Create monitor");
    await waitFor(() => expect(sent("POST")[0]?.body).toMatchObject({ is_public: true, public_name: "API" }));
  });

  it("has no choice of channels, and shows any other refusal at the foot, keeping the form", async () => {
    await open("", refuse(500, "Something broke", "internal"));
    expect(screen.queryByLabelText(/email|push/i)).toBeNull();
    type("Name", "api");
    type("URL", "https://api.site.example/");
    press("Create monitor");
    expect((await screen.findByRole("alert")).textContent).toBe("The monitor was not createdSomething broke");
    expect(field("Name").value).toBe("api");
  });

  it("starts in the oldest project, which is the default one", async () => {
    mockApi({ "GET /projects": { body: { projects: [shop, project({ name: "Zebra" })] } } });
    renderApp("/monitors/new");
    await screen.findByRole("option", { name: "Zebra" });
    expect(field("Project").value).toBe("p1");
  });
});

describe("Edit monitor", () => {
  const open = async (monitor: MonitorDetail, routes: RouteTable = {}) => {
    const api = mockApi({ ...routes, "GET /monitors/m1": { body: { monitor } } });
    renderApp("/monitors/m1/edit");
    await title(`Edit ${monitor.name}`);
    await screen.findByRole("option", { name: "Shop" });
    return api;
  };

  it("sends only what changed, and goes back to the monitor", async () => {
    const { sent } = await open(http({ is_public: true, public_name: "API" }), { "PATCH /monitors/m1": { body: { monitor: http() } } });
    expect(screen.getByText("HTTP monitor. The type cannot be changed.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Monitor type" })).toBeNull();
    expect(document.querySelector(".back-link")!.getAttribute("href")).toBe("/admin/monitors/m1");
    expect(field("Name visitors see").value).toBe("API");
    type("Name", "renamed");
    type("Project", "p2");
    expect(screen.queryByText(/starts this monitor afresh/)).toBeNull();
    press("Save changes");
    await title("api.site.example");
    expect(sent("PATCH").map((call) => [call.path, call.body])).toEqual([["/monitors/m1", { name: "renamed", project_id: "p2" }]]);
  });

  it("sends nothing when nothing changed", async () => {
    const { sent } = await open(cert({ warning_days: [21, 3] }));
    expect(field("Days before expiry").value).toBe("21, 3");
    press("Save changes");
    await title("www.site.example");
    expect(sent("PATCH")).toHaveLength(0);
  });

  it("keeps a stored value that is not among the choices", async () => {
    await open(http({ timeout_seconds: 17, failure_threshold: 7 }));
    expect([field("Timeout").value, field("Open an incident after").value]).toEqual(["17", "7"]);
  });

  it("changes an interval to a cron expression, with a word about starting afresh", async () => {
    const { sent } = await open(callback({ grace_seconds: 420 }), { "PATCH /monitors/m1": { body: { monitor: callback() } } });
    expect([field("Grace").value, field("Grace, number").value, field("Grace, unit").value]).toEqual(["custom", "7", "60"]);
    press("Cron expression");
    type("Expect a ping by cron", "0 2 * * *");
    expect(screen.getByRole("note").textContent).toContain("starts this monitor afresh");
    press("Save changes");
    await waitFor(() => expect(sent("PATCH")[0]?.body).toEqual({ cron: "0 2 * * *" }));
  });

  it("on a 409 keeps the form, says so, and loads the latest when asked", async () => {
    let monitor = http();
    mockApi({
      "GET /monitors/m1": () => ({ body: { monitor } }),
      "PATCH /monitors/m1": refuse(409, "This monitor was changed meanwhile. Look at it again and repeat the change", "conflict")
    });
    renderApp("/monitors/m1/edit");
    await title("Edit api.site.example");
    type("Name", "mine");
    monitor = http({ name: "theirs" });
    press("Save changes");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Somebody else changed this monitor");
    expect(alert.textContent).toContain("This monitor was changed meanwhile");
    expect(field("Name").value).toBe("mine");
    press("Load the latest");
    await title("Edit theirs");
    expect(field("Name").value).toBe("theirs");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("deletes only after a confirmation that says what goes", async () => {
    let gone = false;
    const { sent } = await open(http({ is_public: true, public_name: "API" }), {
      "DELETE /monitors/m1": () => { gone = true; return { status: 204 }; },
      "GET /attention": () => (gone ? { body: attention() } : undefined),
    });
    press("Delete monitor");
    let dialog = screen.getByRole("alertdialog", { name: "Delete api.site.example?" });
    expect(dialog.textContent).toContain("Its checks, response times and incidents are removed for good, and it leaves the status page.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent("DELETE")).toHaveLength(0);
    press("Delete monitor");
    dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete monitor" }));
    await title("No monitors yet");
    expect(screen.getByText("api.site.example deleted")).toBeTruthy();
    expect(sent("DELETE").map((call) => call.path)).toEqual(["/monitors/m1"]);
  });

  it("leaves the project's own list too once it is deleted", async () => {
    let gone = false;
    const { calls } = mockApi({
      "GET /monitors/m1": () => (gone ? refuse(404, "No such monitor", "not_found") : { body: { monitor: http() } }),
      "DELETE /monitors/m1": () => { gone = true; return { status: 204 }; },
    });
    const { client } = renderApp("/monitors/m1/edit");
    client.setQueryData(["monitors", "of", "p1"], [http()]);
    const asked = () => calls.filter(({ method, path }) => method === "GET" && path === "/monitors/m1").length;
    await title("Edit api.site.example");
    const before = asked();
    press("Delete monitor");
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete monitor" }));
    await title("Monitors");
    expect(client.getQueryState(["monitors", "of", "p1"])?.isInvalidated).toBe(true);
    expect(asked()).toBe(before);
  });

  it("says why a certificate cannot be watched", async () => {
    await open(http({ url: "http://api.site.example/", watch_certificate: false }));
    const box = field("Also warn before this site's certificate expires");
    expect(box.disabled).toBe(true);
    expect(document.getElementById(box.getAttribute("aria-describedby")!)!.textContent).toBe("Only an https:// address has a certificate");
    type("URL", "https://api.site.example/");
    expect(box.disabled).toBe(false);
    expect(screen.queryByText("Only an https:// address has a certificate")).toBeNull();
  });

  it("stays, with the reason, when it could not be deleted", async () => {
    await open(http(), { "DELETE /monitors/m1": refuse(500, "Something broke", "internal") });
    press("Delete monitor");
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete monitor" }));
    expect((await within(screen.getByRole("alertdialog")).findByRole("alert")).textContent).toBe("Something broke");
  });

  it("makes a new ping URL after a warning, without touching the form", async () => {
    let monitor = callback();
    const { sent } = mockApi({
      "GET /monitors/m1": () => ({ body: { monitor } }),
      "POST /monitors/m1/rotate-ingest": () => { monitor = callback({ ingest_path: "/in/new456" }); return { body: { monitor } }; }
    });
    renderApp("/monitors/m1/edit");
    await title("Edit nightly-backup");
    type("Name", "typed");
    press("New URL");
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("The old one stops counting at once");
    expect(sent("POST")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a new URL" }));
    expect(await screen.findByText(`${window.location.origin}/in/new456`)).toBeTruthy();
    expect(field("Name").value).toBe("typed");
  });

  it("says when there is no such monitor", async () => {
    mockApi({ "GET /monitors/m1": refuse(404, "No such monitor", "not_found") });
    renderApp("/monitors/m1/edit");
    await title("Monitor not found");
  });
});

describe("starting afresh", () => {
  it("is announced for the fields the service starts a monitor afresh for, and no other", () => {
    const edits = {
      http: [http(), { url: "https://other.example/", method: "HEAD", http_interval: 300, expected_status: "204", body_contains: "ok", watch_certificate: true, timeout_seconds: 5, failure_threshold: 5, name: "x", is_public: true }],
      callback: [callback(), { callback_interval: 3600, grace_seconds: 300, name: "x" }],
      certificate: [cert(), { host: "other.example", warning_days: "30,14,7", name: "x" }],
    } as const;
    for (const [type, [monitor, change]] of Object.entries(edits) as [keyof typeof edits, (typeof edits)[keyof typeof edits]][]) {
      const before = formOf(monitor);
      for (const [field, value] of Object.entries(change)) {
        const changes = changesOf(before, { ...before, [field]: value });
        expect(Object.keys(changes), field).not.toEqual([]);
        expect(restarts(changes, type), `${type}.${field}`).toBe(Object.keys(changes).some((key) => RESTART_FIELDS[type].includes(key)));
      }
    }
    const before = formOf(callback());
    expect(restarts(changesOf(before, { ...before, schedule: "cron", cron: "0 2 * * *" }), "callback")).toBe(true);
    expect(restarts(changesOf(before, { ...before, grace_seconds: 300 }), "callback")).toBe(false);
  });
});

describe("the API's objections", () => {
  /* The sentences of src/services/monitor-fields.ts and src/lib/cron.ts. One that is not known goes to the foot of the form. */
  it("go under the field they are about", () => {
    const about = (message: string, kind: "http" | "callback" | "certificate" = "http") => Object.keys(serverErrors(new ApiRequestError(400, "bad_request", message), kind) ?? {})[0];
    expect(about("The name is required")).toBe("name");
    expect(about("The public name is longer than 100 characters")).toBe("public_name");
    expect(about("Not a URL. It looks like https://www.site.example/health")).toBe("url");
    expect(about("The URL cannot carry a user name or password")).toBe("url");
    expect(about('Expected status is a list of codes or ranges, e.g. "200-299" or "200, 204, 301"')).toBe("expected_status");
    expect(about("A HEAD request has no body to look for text in")).toBe("body_contains");
    expect(about("A certificate is watched by host name, not by IP address")).toBe("watch_certificate");
    expect(about("A certificate is watched by host name, not by IP address", "certificate")).toBe("host");
    expect(about("This cron expression names a date that never comes", "callback")).toBe("cron");
    expect(about("project_id is wrong")).toBeUndefined();
    expect(serverErrors(new ApiRequestError(409, "conflict", "The name is taken"), "http")).toBeNull();
  });
});

