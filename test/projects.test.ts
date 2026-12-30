import { beforeEach, describe, expect, it } from "vitest";
import { createMonitor } from "../src/services/monitors";
import { createProject, defaultProjectId, deleteProject, getProject, listProjects, PROJECT_COLORS, resolveProject, updateProject } from "../src/services/projects";
import { agent, appError, count, env, insertProject, newId, owner, wipe } from "./helpers";
import { insertChannel } from "./alert-helpers";

beforeEach(wipe);

describe("the default project", () => {
  it("appears the first time projects are listed, once, however many ask at once", async () => {
    const lists = await Promise.all(Array.from({ length: 8 }, () => listProjects(env, owner())));
    expect(await count("projects")).toBe(1);
    for (const list of lists) expect(list).toMatchObject([{ name: "Default", slug: "default", color: PROJECT_COLORS[0], status_public: false }]);
  });

  it("appears when a monitor is created without a project, once, and takes the next ones too", async () => {
    const input = { type: "http", name: "Site", url: "https://site.example" };
    const monitors = await Promise.all(Array.from({ length: 5 }, () => createMonitor(env, owner(), input)));
    expect(await count("projects")).toBe(1);
    expect(new Set(monitors.map((monitor) => monitor.project_id)).size).toBe(1);
  });

  it("is the oldest project, whatever it is called, and is not made next to another one", async () => {
    const first = await createProject(env, owner(), { name: "Mine" }, { now: () => 1000 });
    await createProject(env, owner(), { name: "Also mine" }, { now: () => 2000 });
    expect((await listProjects(env, owner())).map((project) => project.name)).toEqual(["Also mine", "Mine"]);
    expect((await createMonitor(env, owner(), { type: "http", name: "x", url: "https://site.example" })).project_id).toBe(first.id);
  });

  it("is not created by an agent", async () => {
    expect(await listProjects(env, agent())).toEqual([]);
    expect((await appError(createMonitor(env, agent(), { type: "http", name: "x", url: "https://site.example" }))).status).toBe(403);
    expect(await count("projects")).toBe(0);
  });
});

describe("projects", () => {
  it("derives a unique slug from the name", async () => {
    const slug = async (name: string) => (await createProject(env, owner(), { name })).slug;
    expect(await slug("Café & Söhne!")).toBe("cafe-sohne");
    expect(await slug("Cafe Sohne")).toBe("cafe-sohne-2");
    expect(await slug("日本")).toBe("project");
    expect((await slug("x".repeat(80))).length).toBeLessThanOrEqual(60);
  });

  it("validates a given slug and refuses a taken one", async () => {
    const project = await createProject(env, owner(), { name: "A", slug: " My-Slug " });
    expect(project.slug).toBe("my-slug");
    for (const slug of ["a b", "-a", "a-", "a--b", "a/b", "ü", "x".repeat(61), 5]) {
      expect((await appError(createProject(env, owner(), { name: "B", slug }))).status, String(slug)).toBe(400);
    }
    expect((await appError(createProject(env, owner(), { name: "B", slug: "my-slug" }))).status).toBe(409);
    const other = await createProject(env, owner(), { name: "B" });
    expect((await appError(updateProject(env, owner(), other.id, { slug: "my-slug" }))).status).toBe(409);
  });

  it("updates only what is given, and keeps the slug when renamed", async () => {
    const project = await createProject(env, owner(), { name: "Shop", color: PROJECT_COLORS[2] });
    const updated = await updateProject(env, owner(), project.id, { name: "Store", status_public: true, status_title: "Store status" });
    expect(updated).toEqual({ ...project, name: "Store", status_public: true, status_title: "Store status" });
    expect((await updateProject(env, owner(), project.id, { status_title: null })).status_title).toBeNull();
    expect(await getProject(env, owner(), project.id)).toMatchObject({ slug: "shop", status_public: true });
  });

  it("refuses bad input", async () => {
    for (const input of [{}, { name: " " }, { name: "x".repeat(81) }, { name: "x", color: "#ff0000" }, { name: "x", status_public: 1 }, { name: "x", colour: "#2F8FE8" }]) {
      expect((await appError(createProject(env, owner(), input))).status, JSON.stringify(input)).toBe(400);
    }
    expect((await appError(updateProject(env, owner(), "nope", { name: "x" }))).status).toBe(404);
  });

  it("uses every alert channel, or those chosen, without the deleted ones", async () => {
    const [email, push] = [await insertChannel("email"), await insertChannel("webpush")];
    const project = await createProject(env, owner(), { name: "Shop" });
    expect(project.channel_ids).toBeNull();
    const update = async (channel_ids: unknown) => (await updateProject(env, owner(), project.id, { channel_ids })).channel_ids;
    expect(new Set(await update([email, push, push]))).toEqual(new Set([email, push]));
    // Another change leaves the choice alone, a deleted channel's id included.
    await env.DB.prepare("DELETE FROM channels WHERE id = ?").bind(push).run();
    expect((await updateProject(env, owner(), project.id, { name: "Store" })).channel_ids).toEqual([email]);
    for (const bad of [[push], ["nope"], email, [5], {}]) expect((await appError(update(bad))).status, JSON.stringify(bad)).toBe(400);
    expect(await update([])).toEqual([]);
    expect(await update(null)).toBeNull();
    expect((await createProject(env, owner(), { name: "B", channel_ids: [email] })).channel_ids).toEqual([email]);
  });

  it("refuses to delete a project that has monitors", async () => {
    const project = await createProject(env, owner(), { name: "Busy" });
    await createMonitor(env, owner(), { type: "http", name: "x", url: "https://site.example", project_id: project.id });
    expect((await appError(deleteProject(env, owner(), project.id))).status).toBe(409);
    expect(await count("monitors")).toBe(1);
    const empty = await createProject(env, owner(), { name: "Empty" });
    await deleteProject(env, owner(), empty.id);
    expect((await appError(getProject(env, owner(), empty.id))).status).toBe(404);
  });

  it("refuses to delete the last project, also when all are deleted at once, and the next oldest becomes the default", async () => {
    const oldest = await createProject(env, owner(), { name: "Oldest" }, { now: () => 1000 });
    const next = await createProject(env, owner(), { name: "Next" }, { now: () => 2000 });
    await createProject(env, owner(), { name: "Newest" }, { now: () => 3000 });
    await deleteProject(env, owner(), oldest.id);
    expect(await defaultProjectId(env)).toBe(next.id);

    const ids = (await listProjects(env, owner())).map((project) => project.id);
    const results = await Promise.allSettled(ids.map((id) => deleteProject(env, owner(), id)));
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    const [last] = await listProjects(env, owner());
    expect(ids).toContain(last!.id);
    expect(await appError(deleteProject(env, owner(), last!.id))).toMatchObject({ status: 409, message: expect.stringMatching(/^This is the only project/) });
    // With monitors in it, that is the first thing to say.
    await createMonitor(env, owner(), { type: "http", name: "x", url: "https://site.example" });
    expect((await appError(deleteProject(env, owner(), last!.id))).message).toMatch(/still has monitors/);
  });

  it("are found by id or slug, and an id wins over a slug that looks like it", async () => {
    const id = await insertProject({ slug: `by-slug-${newId()}` });
    await insertProject({ slug: id });
    expect((await resolveProject(env, owner(), id)).id).toBe(id);
    const { slug } = await getProject(env, owner(), id);
    expect((await resolveProject(env, owner(), slug.toUpperCase())).id).toBe(id);
    expect((await appError(resolveProject(env, owner(), "nope"))).status).toBe(404);
  });
});
