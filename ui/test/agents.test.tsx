import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AgentView } from "../src/api/types";
import { shortDate, time } from "../src/lib/format";
import { at, DAY, HOUR, mockApi, refuse, renderApp, type RouteTable, rowsOf } from "./utils";

const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const box = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });
const none = { read: false, operate: false, manage: false, status: false };
const KEY = "finch_test_key_not_a_real_one_1234";

const agent = (over: Partial<AgentView> = {}): AgentView => ({
  id: "g1", name: "Deploy script", kind: "headless", key_hint: "1234", created_at: at(-9 * DAY), last_used_at: null, revoked_at: null, all_projects: none,
  grants: [{ project_id: "p2", project_name: "Shop", permissions: { ...none, operate: true } }], client: null, connected: null, ...over,
});
const claude = agent({
  id: "g2", name: "Claude", kind: "oauth", key_hint: null, last_used_at: at(-2 * HOUR), all_projects: { ...none, read: true }, grants: [],
  client: { name: "Claude", redirect_host: "claude.example", verified_domain: null }, connected: true,
});

/** The API with one agent that changes as it is told. */
const withAgent = (first: AgentView, routes: RouteTable = {}) => {
  let current: AgentView | null = first;
  return mockApi({
    "GET /agents": () => ({ body: { agents: current ? [current] : [] } }),
    "GET /agents/g[12]": () => (current ? { body: { agent: current } } : refuse(404, "No such agent", "not_found")),
    "PATCH /agents/g1": () => ({ body: { agent: current } }),
    "POST /agents/g1/rotate": () => ({ body: { agent: (current = { ...current!, key_hint: "9999" }), key: KEY } }),
    "POST /agents/g1/revoke": () => ({ body: { agent: (current = { ...current!, revoked_at: at(0) }) } }),
    "DELETE /agents/g1": () => {
      current = null;
      return { status: 204 };
    },
    ...routes,
  });
};

/** Nowhere: not on the page, in the browser's storage, or in the address. */
const keyIsGone = () => {
  expect(document.documentElement.outerHTML).not.toContain(KEY);
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(KEY);
};

describe("agents", () => {
  it("are listed with their kind, their projects and when they were last here, the revoked ones last", async () => {
    mockApi({ "GET /agents": { body: { agents: [agent({ id: "g3", name: "Attic", revoked_at: at(-DAY) }), claude, { ...claude, id: "g4", name: "Old Claude", connected: false }, agent({ all_projects: { ...none, read: true } })] } } });
    renderApp("/agents");
    await screen.findByText("Deploy script");
    expect(rowsOf(screen.getByRole("region", { name: "Agents" }))).toEqual([
      ["Active", "Claude", "App. All projects: read", time(at(-2 * HOUR)), "last used"],
      ["Signed out", "Old Claude", "App. All projects: read", time(at(-2 * HOUR)), "last used"],
      ["Active", "Deploy script", "Key. All projects: read. Shop: operate", "Never", "last used"],
      ["Revoked", "Attic", `Revoked ${shortDate(at(-DAY))}. It had: Shop: operate`, "Never", "last used"],
    ]);
    expect(screen.getByText(`${window.location.origin}/mcp`)).toBeTruthy();
    const command = screen.getByLabelText("Example command").textContent!;
    expect(command).toContain("/api/v1/projects/example/deployment");
    expect(command).toContain("Bearer <key>");
  });

  it("are created with a key that is shown once and is gone after leaving", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const { sent } = withAgent(agent(), { "POST /agents": { status: 201, body: { agent: agent(), key: KEY } } });
    const { client } = renderApp("/agents/new");
    await heading("New agent");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.getByText("Give it a name")).toBeTruthy();
    expect(screen.getByText("Tick at least one. An agent without any can do nothing")).toBeTruthy();
    expect(sent("POST")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Deploy script" } });
    fireEvent.click(box("All projects: read"));
    // What it may do everywhere it may do in each.
    expect(box("Shop: read")).toMatchObject({ checked: true, disabled: true });
    fireEvent.click(box("Shop: operate"));
    fireEvent.click(button("Create agent"));
    await heading("Deploy script is ready");
    expect(sent("POST").map(({ body }) => body)).toEqual([{ name: "Deploy script", all_projects: { read: true }, grants: [{ project_id: "p2", permissions: { operate: true } }] }]);
    expect(screen.getByTestId("key").textContent).toBe(KEY);
    expect(screen.getByText("Copy the key now. It will not be shown again.")).toBeTruthy();
    // The example names the project it may operate, and never the key.
    expect(screen.getByLabelText("Example command").textContent).toContain("/projects/shop/deployment");
    expect(document.documentElement.outerHTML.split(KEY)).toHaveLength(2);
    fireEvent.click(button("Copy Key"));
    await screen.findByText("Key copied");
    expect(writeText).toHaveBeenCalledWith(KEY);

    fireEvent.click(screen.getByRole("link", { name: "Done" }));
    await heading("Agents");
    await screen.findByText("Deploy script");
    keyIsGone();
    // Nor in what the query client keeps.
    const kept = () => JSON.stringify([client.getMutationCache().getAll(), client.getQueryCache().getAll()].map((all) => all.map(({ state }) => state)));
    await waitFor(() => expect(kept()).not.toContain(KEY));
    fireEvent.click(screen.getByRole("link", { name: "New agent" }));
    await heading("New agent");
    keyIsGone();
  });

  it("can be added from the empty list, in words that hold on a phone too", async () => {
    mockApi({ "GET /agents": { body: { agents: [] } } });
    renderApp("/agents");
    const empty = (await screen.findByText("No agents yet")).parentElement!;
    expect(within(empty).getByRole("link", { name: "Make a key" }).getAttribute("href")).toBe("/admin/agents/new");
    expect(screen.queryByText("with New agent", { exact: false })).toBeNull();
    expect(screen.getByRole("link", { name: "New agent" }).getAttribute("title")).toBe("New agent");
  });

  it("show their state and key as rows, whose chip is a dot on a phone", async () => {
    withAgent(agent({ last_used_at: at(-2 * HOUR) }));
    renderApp("/agents/g1");
    await heading("Deploy script");
    expect(rowsOf(screen.getByRole("region", { name: "State" }))).toEqual([["Active", "Can use Finch", `Added ${shortDate(at(-9 * DAY))}`, time(at(-2 * HOUR)), "last used"]]);
    expect(rowsOf(screen.getByRole("region", { name: "Key" }))[0]!.slice(0, 3)).toEqual(["", "Key ending in 1234", "Shown once, when it was made"]);
  });

  it("get other permissions, with a name the API refuses shown under its field", async () => {
    let answer: ReturnType<typeof refuse> | undefined = refuse(400, "The agent's name is at most 80 characters");
    const { sent } = withAgent(agent(), { "PATCH /agents/g1": () => answer ?? { body: { agent: agent() } } });
    renderApp("/agents/g1");
    await heading("Deploy script");
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: "Shop: operate" })).checked).toBe(true);
    fireEvent.click(box("Shop: operate"));
    fireEvent.click(box("Example: manage"));
    fireEvent.click(button("Save changes"));
    expect(await screen.findByText("The agent's name is at most 80 characters")).toBeTruthy();
    answer = undefined;
    fireEvent.click(button("Save changes"));
    await heading("Agents");
    expect(sent("PATCH").at(-1)!.body).toEqual({ name: "Deploy script", all_projects: none, grants: [{ project_id: "p1", permissions: { manage: true } }] });
  });

  it("get a new key after a question, shown once", async () => {
    const { sent } = withAgent(agent());
    renderApp("/agents/g1");
    await heading("Deploy script");
    fireEvent.click(button("Rotate key"));
    expect(sent("POST")).toHaveLength(0);
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Replace the key of Deploy script?" })).getByRole("button", { name: "Rotate key" }));
    expect((await screen.findByTestId("key")).textContent).toBe(KEY);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Saving does not take the page, and with it the key, away.
    fireEvent.click(button("Save changes"));
    await screen.findByText("Changes saved");
    expect(screen.getByTestId("key")).toBeTruthy();
    fireEvent.click(document.querySelector(".back-link")!);
    await heading("Agents");
    fireEvent.click(await screen.findByRole("link", { name: /Deploy script/ }));
    await heading("Deploy script");
    expect(screen.getByText("Key ending in 9999")).toBeTruthy();
    keyIsGone();
  });

  it("are revoked for good, and then deleted", async () => {
    withAgent(agent());
    renderApp("/agents/g1");
    await heading("Deploy script");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Revoke Deploy script?" })).getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("It could: Shop: operate.", { exact: false })).toBeTruthy();
    for (const name of ["Rotate key", "Save changes", "Revoke"]) expect(screen.queryByRole("button", { name })).toBeNull();
    fireEvent.click(button("Delete agent"));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Delete Deploy script?" })).getByRole("button", { name: "Delete agent" }));
    await heading("Agents");
    await waitFor(() => expect(screen.getByText("No agents yet")).toBeTruthy());
  });

  it("that are connected apps show who they say they are, and have no key", async () => {
    withAgent(claude);
    renderApp("/agents/g2");
    await heading("Claude");
    expect(screen.getByText("It gave this name itself; nothing verifies it", { exact: false }).textContent).toContain("claude.example");
    expect(screen.queryByRole("region", { name: "Key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rotate key" })).toBeNull();
  });

  it("say so when there is none by that id", async () => {
    mockApi({ "GET /agents/nope": refuse(404, "No such agent", "not_found") });
    renderApp("/agents/nope");
    await heading("Agent not found");
  });
});
