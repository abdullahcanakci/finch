import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Monitor, StatusPage, StatusUpdate } from "../src/api/types";
import { time } from "../src/lib/format";
import { at, attention, DAY, HOUR, http, incident, item, mockApi, project, refuse, renderApp, type RouteTable, rowsOf, shop } from "./utils";

const MIN = 60_000;
const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const section = (name: string | RegExp) => screen.getByRole("region", { name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("projects", () => {
  it("each show their worst state, their monitors and their status page", async () => {
    const inShop = { project: { id: "p2", name: "Shop", color: "#D9569E" } } as const;
    mockApi({
      "GET /projects": { body: { projects: [project({ status_public: true }), shop, project({ id: "p3", name: "Empty", slug: "empty" })] } },
      "GET /attention": {
        body: attention({
          now: [item({ monitor_id: "m2", state: "down", incident: { id: "i1", opened_at: at(-14 * MIN), acknowledged_at: null } as never })],
          coming_up: [item({ about: "certificate", certificate_state: "expiring" }), item({ ...inShop, monitor_id: "m9", type: "certificate", about: "certificate", certificate_state: "expiring" })],
          quiet: [item()],
        }),
      },
    });
    renderApp("/projects");
    await screen.findByText("3 projects");
    expect(rowsOf(section("3 projects")).map((row) => row.map((part) => part.trim()))).toEqual([
      ["1 down", "Example", "Public at /status/example", "2", "monitors"],
      ["1 expiring", "Shop", "No public status page", "1", "monitor"],
      ["Empty", "Empty", "No public status page", "0", "monitors"],
    ]);
    expect(screen.getByRole("link", { name: "New project" }).getAttribute("href")).toBe("/admin/projects/new");
  });

  it("have an empty and an error state", async () => {
    mockApi({ "GET /projects": { body: { projects: [] } }, "GET /attention": { body: attention() } });
    const { unmount } = renderApp("/projects");
    expect(await screen.findByText("No projects yet")).toBeTruthy();
    unmount();
    mockApi({ "GET /projects": refuse(500, "Something went wrong", "internal") });
    renderApp("/projects");
    expect(await screen.findByText("Something went wrong", { exact: false })).toBeTruthy();
  });

  it("are created, with the API's word on a slug under its field", async () => {
    let taken = true;
    const { sent } = mockApi({
      "POST /projects": () => (taken ? refuse(409, "Another project uses this slug", "conflict") : { body: { project: project({ id: "p9", name: "Blog", slug: "blog" }) } }),
      "GET /projects": () => ({ body: { projects: taken ? [project(), shop] : [project(), shop, project({ id: "p9", name: "Blog", slug: "blog" })] } }),
    });
    renderApp("/projects/new");
    await heading("New project");
    fireEvent.click(button("Create project"));
    expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Give it a name")).toBeTruthy();
    expect(sent("POST")).toHaveLength(0);
    type("Name", " Blog ");
    type("Slug", "shop");
    fireEvent.click(screen.getByRole("radio", { name: "Plum" }));
    fireEvent.click(button("Create project"));
    expect(await screen.findByText("Another project uses this slug")).toBeTruthy();
    expect(screen.getByLabelText("Slug").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(screen.getByLabelText("Slug"));
    taken = false;
    type("Slug", "");
    fireEvent.click(button("Create project"));
    await heading("Blog");
    expect(sent("POST").map(({ body }) => body)).toEqual([{ name: "Blog", slug: "shop", color: "#8C2F6B" }, { name: "Blog", color: "#8C2F6B" }]);
  });
});

const open = async (over: Parameters<typeof project>[0] = {}, routes: RouteTable = {}) => {
  let current = project(over);
  const api = mockApi({
    ...routes, // first, so that they are asked first; and last, so that they win
    "GET /projects": () => ({ body: { projects: [current, shop] } }),
    "PATCH /projects/p1": ({ body }) => ({ body: { project: (current = { ...current, ...(body as object) }) } }),
    "POST /projects/p1/deployment": () => ({ body: { project: (current = { ...current, deploying_until: at(10 * MIN) }) } }),
    "DELETE /projects/p1/deployment": () => ({ body: { project: (current = { ...current, deploying_until: null }) } }),
    ...routes,
  });
  renderApp("/projects/p1");
  await heading(current.name);
  await screen.findByRole("group", { name: "Channels this project uses" }).catch(() => undefined);
  return api;
};

describe("a project", () => {
  it("lists only its monitors, in the dashboard's groups, without naming itself in each", async () => {
    await open({}, {
      "GET /attention": { body: attention({ quiet: [item(), item({ monitor_id: "m5", name: "shop.example", project: { id: "p2", name: "Shop", color: "#D9569E" } })], paused: [item({ monitor_id: "m6", name: "old.example", state: "paused" })] }) },
    });
    const quiet = await screen.findByRole("region", { name: "Quiet" });
    expect(within(quiet).getAllByRole("listitem")).toHaveLength(1);
    expect(quiet.textContent).toContain("api.site.example");
    expect(quiet.textContent).not.toContain("Example,");
    expect(screen.queryByText("shop.example")).toBeNull();
    expect(screen.getByText("2 monitors.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add monitor" }).getAttribute("href")).toBe("/admin/monitors/new?project=p1");
  });

  it("says when there is none by that id", async () => {
    mockApi();
    renderApp("/projects/nope");
    await heading("Project not found");
  });

  it("uses all channels, chosen ones or none, as saved here", async () => {
    const { sent } = await open();
    const pick = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
    expect((await screen.findByRole("button", { name: "All channels" })).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Save channels" })).toBeNull();

    await pick("Chosen");
    fireEvent.click(button("Save channels"));
    expect(screen.getByRole("alert").textContent).toBe("Tick at least one channel, or choose None");
    expect(sent("PATCH")).toHaveLength(0);
    fireEvent.click(screen.getByRole("checkbox", { name: "Email" }));
    fireEvent.click(button("Save channels"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save channels" })).toBeNull());
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Email" }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Web push" }).checked).toBe(false);

    await pick("None");
    expect(screen.getByText("Nobody is told when something in this project goes wrong.")).toBeTruthy();
    fireEvent.click(button("Save channels"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save channels" })).toBeNull());
    await pick("All channels");
    fireEvent.click(button("Save channels"));
    await waitFor(() => expect(sent("PATCH").map(({ body }) => body)).toEqual([{ channel_ids: ["c1"] }, { channel_ids: [] }, { channel_ids: null }]));
  });

  it("goes into deployment mode and out of it", async () => {
    const { sent } = await open();
    const mode = () => within(section("Deployment mode"));
    expect(mode().getByLabelText<HTMLInputElement>("minutes").value).toBe("10");
    type("minutes", "61");
    fireEvent.click(mode().getByRole("button", { name: "Start" }));
    expect(mode().getByRole("alert").textContent).toBe("Between 1 and 60 minutes");
    type("minutes", "10");
    fireEvent.click(mode().getByRole("button", { name: "Start" }));
    expect(await mode().findByText(`Deploying until ${time(at(10 * MIN))}`)).toBeTruthy();
    expect(sent("POST")).toMatchObject([{ path: "/projects/p1/deployment", body: { minutes: 10 } }]);
    fireEvent.click(mode().getByRole("button", { name: "End now" }));
    expect(await mode().findByRole("button", { name: "Start" })).toBeTruthy();
    expect(sent("DELETE")).toMatchObject([{ path: "/projects/p1/deployment" }]);
  });

  it("is renamed by sending only what changed, and is deleted after a question that says what goes", async () => {
    let answer = refuse(409, "This project still has monitors. Move or delete them first", "conflict");
    const { sent } = await open({ status_public: true }, { "DELETE /projects/p1": () => answer });
    fireEvent.click(screen.getByRole("link", { name: "Edit" }));
    await heading("Edit Example");
    type("Slug", "sample");
    expect(screen.getByText("The status page moves", { exact: false })).toBeTruthy();
    fireEvent.click(button("Save changes"));
    await heading("Example");
    expect(sent("PATCH").map(({ body }) => body)).toEqual([{ slug: "sample" }]);

    fireEvent.click(screen.getByRole("link", { name: "Edit" }));
    await heading("Edit Example");
    fireEvent.click(button("Delete project"));
    const dialog = within(screen.getByRole("alertdialog", { name: "Delete Example?" }));
    expect(dialog.getByText("Its status page at /status/sample", { exact: false })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Delete project" }));
    expect(await dialog.findByText("This project still has monitors. Move or delete them first", { exact: false })).toBeTruthy();
    answer = refuse(409, "This is the only project, and there is always one. Rename it, or create another one first", "conflict");
    fireEvent.click(dialog.getByRole("button", { name: "Delete project" }));
    expect(await dialog.findByText("This is the only project", { exact: false })).toBeTruthy();
    expect(screen.getByText("A project can be deleted once it has no monitors, unless it is the only one.")).toBeTruthy();
    answer = { status: 204 };
    fireEvent.click(dialog.getByRole("button", { name: "Delete project" }));
    await heading("Projects");
  });
});

describe("the status page setup", () => {
  const { checks: _c, pings: _p, incidents: _i, uptime_30d: _u, pings_30d: _d, ...plain } = http();
  const monitor = (over: Partial<Monitor>): Monitor => ({ ...plain, ...over }) as Monitor;
  const setup = async (over: Parameters<typeof project>[0] = {}, routes: RouteTable = {}) => {
    let current = project(over);
    let monitors = [monitor({ is_public: true, public_name: "API" }), monitor({ id: "m2", name: "internal.site.example" })];
    const api = mockApi({
      ...routes,
      "GET /projects": () => ({ body: { projects: [current, shop] } }),
      "GET /monitors\\?project_id=p1": () => ({ body: { monitors } }),
      "GET /incidents.*": { body: { incidents: [] } },
      "GET /projects/p1/status-page": () => ({
        body: { page: { title: current.status_title ?? current.name, intro: current.status_intro ?? null, state: "operational", label: "All systems operational", last_checked_at: null, incidents: [], more_incidents: 0,
          services: monitors.filter((one) => one.is_public).map((one) => ({ name: one.public_name, state: "operational", uptime_90d: 0.9991, days: [] })) } },
      }),
      "PATCH /projects/p1": ({ body }) => ({ body: { project: (current = { ...current, ...(body as object) }) } }),
      "PATCH /monitors/(.+)": ({ body }, [, id]) => {
        monitors = monitors.map((one) => (one.id === id ? ({ ...one, ...(body as object) } as Monitor) : one));
        return { body: { monitor: monitors.find((one) => one.id === id) } };
      },
      ...routes,
    });
    renderApp("/projects/p1/status");
    await heading("Status page");
    await screen.findByText("Page");
    return api;
  };
  const changes = (api: Awaited<ReturnType<typeof setup>>) => api.sent("PATCH").map(({ path, body }) => [path, body]);

  it("publishes the page last, with the monitors and their public names in place", async () => {
    const api = await setup();
    expect(screen.getByText("Not public. It would be at")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open" })).toBeNull();
    expect(button("Save changes")).toMatchObject({ disabled: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Anyone with the address can see this page" }));
    type("Page title", "Example status");
    type("Intro", "We are\nwatching.");
    fireEvent.click(screen.getByRole("checkbox", { name: "Show internal.site.example" }));
    fireEvent.click(button("Save changes"));
    // Its own name is never offered as the public one.
    expect(screen.getByText("The name visitors see. Its own is never shown")).toBeTruthy();
    expect(changes(api)).toEqual([]);
    type("Public name for internal.site.example", "Back office");
    fireEvent.click(button("Save changes"));
    const link = await screen.findByRole("link", { name: "Open" });
    expect(link.getAttribute("href")).toBe(`${window.location.origin}/status/example`);
    expect(changes(api)).toEqual([
      ["/monitors/m2", { is_public: true, public_name: "Back office" }],
      ["/projects/p1", { status_public: true, status_title: "Example status", status_intro: "We are\nwatching." }],
    ]);
  });

  it("previews what is saved until the page is public, and says that a change takes a moment", async () => {
    await setup({ status_intro: "Hello <b>you</b>" });
    const preview = within(await screen.findByRole("list", { name: "Services visitors would see" }));
    expect(rowsOf(section("Preview, as saved"))).toEqual([["Operational", "API", "Operational", "99.91%", "90 days"]]);
    expect(preview.queryByText("internal.site.example")).toBeNull();
    expect(within(section("Preview, as saved")).getByText("Hello <b>you</b>")).toBeTruthy();
    expect(within(section("Preview, as saved")).getByText("All systems operational")).toBeTruthy();
    expect(within(section("Preview, as saved")).getByText("No incidents on the page")).toBeTruthy();
    expect(screen.getByText("can take 30 seconds to reach them", { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Anyone with the address can see this page" }));
    fireEvent.click(button("Save changes"));
    await screen.findByRole("link", { name: "Open" });
    expect(screen.queryByRole("region", { name: "Preview, as saved" })).toBeNull();
  });

  it("previews how many incidents the page would show", async () => {
    const one = { ref: "r1", service: "API", impact: "down" as const, opened_at: at(-DAY), closed_at: null, status: "open" as const, updates: [], more_updates: 0 };
    const page: StatusPage = {
      title: "Example", intro: null, state: "major_outage", label: "Major outage", last_checked_at: null, more_incidents: 3,
      services: [{ name: "API", state: "down", uptime_90d: 0.99, days: [] }], incidents: [one, { ...one, ref: "r2", closed_at: at(0), status: "resolved" }],
    };
    await setup({}, { "GET /projects/p1/status-page": { body: { page } } });
    expect(await screen.findByText("2 incidents on the page, 1 open, 3 more not listed")).toBeTruthy();
    expect(within(section("Preview, as saved")).getByText("Major outage")).toBeTruthy();
    expect(rowsOf(section("Preview, as saved"))[0]).toContain("Down");
  });

  it("hides the page first, and shows the API's word on the title under it", async () => {
    const api = await setup({ status_public: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Anyone with the address can see this page" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Show api.site.example" }));
    fireEvent.click(button("Save changes"));
    await waitFor(() => expect(changes(api).map(([path]) => path)).toEqual(["/projects/p1", "/monitors/m1"]));
  });

  it("puts a refused title under its field, and keeps what was typed", async () => {
    await setup({}, { "PATCH /projects/p1": refuse(400, "The status page title is at most 120 characters") });
    type("Page title", "Long");
    fireEvent.click(button("Save changes"));
    expect(await screen.findByText("The status page title is at most 120 characters")).toBeTruthy();
    expect(screen.getByLabelText("Page title")).toMatchObject({ value: "Long" });
    expect(screen.getByLabelText("Page title").getAttribute("aria-invalid")).toBe("true");
  });

  it("posts an update on an open or recent incident, and shows those before it", async () => {
    let updates: StatusUpdate[] = [{ id: "u1", incident_id: "i1", stage: "investigating", body: "We are <b>looking</b>.", created_at: at(-9 * MIN), author: { kind: "agent", id: "g1", name: "Claude" } }];
    const { sent } = await setup({ status_public: true }, {
      "GET /incidents\\?project_id=p1.*": { body: { incidents: [incident({ id: "i2", monitor_id: "m2", closed_at: at(-DAY) }), incident(), incident({ id: "i3", opened_at: at(-41 * DAY), closed_at: at(-40 * DAY) })] } },
      "GET /incidents/i1/updates": () => ({ body: { updates } }),
      "GET /incidents/i2/updates": { body: { updates: [] } },
      "POST /incidents/i1/updates": ({ body }) => {
        const update = { id: "u2", incident_id: "i1", created_at: at(0), author: { kind: "owner" }, ...(body as object) } as StatusUpdate;
        updates = [update, ...updates];
        return { status: 201, body: { update } };
      },
    });
    const picker = await screen.findByLabelText<HTMLSelectElement>("Incident");
    expect(picker.options).toHaveLength(2);
    expect(picker.value).toBe("i1");
    expect(await screen.findByText("We are <b>looking</b>.", { exact: false })).toBeTruthy();
    expect(screen.getByText("by Claude", { exact: false })).toBeTruthy();
    fireEvent.click(button("Post update"));
    expect(screen.getByText("Write what visitors should know")).toBeTruthy();
    type("Stage", "identified");
    type("Next update", "A disk is full.");
    fireEvent.click(button("Post update"));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Posted updates" })).getAllByRole("listitem")).toHaveLength(2));
    expect(sent("POST")).toMatchObject([{ path: "/incidents/i1/updates", body: { stage: "identified", body: "A disk is full." } }]);
    expect(screen.getByLabelText("Next update")).toMatchObject({ value: "" });
    fireEvent.change(picker, { target: { value: "i2" } });
    expect(await screen.findByText("This monitor is not shown on the page", { exact: false })).toBeTruthy();
  });

  it("offers every open incident of a shown monitor first, however many newer ones there are", async () => {
    const open = [incident({ id: "hidden", monitor_id: "m2", opened_at: at(-MIN) }), incident({ id: "shown", opened_at: at(-DAY) })];
    const newer = Array.from({ length: 3 }, (_, index) => incident({ id: `flap${index}`, monitor_id: "m2", opened_at: at(-HOUR), closed_at: at(-HOUR / 2) }));
    const { calls } = await setup({ status_public: true }, {
      "GET /incidents\\?.*open=true.*": { body: { incidents: open } },
      "GET /incidents\\?.*": { body: { incidents: newer } },
      "GET /incidents/[^/]+/updates": { body: { updates: [] } },
    });
    const picker = await screen.findByLabelText<HTMLSelectElement>("Incident");
    expect([...picker.options].map(({ value }) => value)).toEqual(["shown", "hidden", "flap0", "flap1", "flap2"]);
    expect(picker.value).toBe("shown");
    expect(calls.filter(({ path }) => path.startsWith("/incidents?")).map(({ path }) => path).sort()).toEqual(["/incidents?project_id=p1&limit=200", "/incidents?project_id=p1&open=true&limit=200"]);
  });

  it("copies the address", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    await setup({ status_public: true });
    fireEvent.click(button("Copy Address"));
    await screen.findByText("Address copied");
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/status/example`);
  });
});
