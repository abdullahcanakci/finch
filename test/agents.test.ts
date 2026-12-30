import { beforeEach, describe, expect, it } from "vitest";
import type { Actor, Permission } from "../src/auth/actor";
import { actorFromKey, generateKey, hashKey, keyHint, looksLikeKey } from "../src/auth/keys";
import { sha256Hex } from "../src/lib/util";
import { createAgent, deleteAgent, getAgent, listAgents, revokeAgent, rotateAgentKey, updateAgent } from "../src/services/agents";
import { createMonitor } from "../src/services/monitors";
import { createProject, deleteProject, listProjects } from "../src/services/projects";
import { agent, appError, count, dump, env, fakeClock, insertProject, newId, owner, wipe } from "./helpers";
import { agentKey } from "./mcp-helpers";

const none = { read: false, operate: false, manage: false, status: false };
const row = async (id: string) => (await env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<Record<string, string | null>>())!;

/** What an actor may do, by project id. */
function grantsOf(actor: Actor | null): Record<string, Permission[]> {
  if (actor?.kind !== "agent") throw new Error("expected an agent");
  return Object.fromEntries([...actor.grants].map(([id, grant]) => [id, [...grant.permissions]]));
}

let project: string;
let other: string;
beforeEach(async () => {
  await wipe();
  await env.DB.prepare("DELETE FROM agents").run();
  [project, other] = [await insertProject({ name: "Shop" }), await insertProject({ name: "Other" })];
});

describe("keys", () => {
  it("look like finch_ + 43 base64url characters and differ each time", () => {
    const [a, b] = [generateKey(), generateKey()];
    expect(a).toMatch(/^finch_[A-Za-z0-9_-]{43}$/);
    expect(looksLikeKey(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(keyHint(a)).toBe(a.slice(-4));
    expect(looksLikeKey("finch_short")).toBe(false);
    expect(looksLikeKey(`${a} `)).toBe(false);
  });
});

describe("createAgent", () => {
  it("returns the key once and stores only its hash and hint", async () => {
    const { agent: created, key } = await createAgent(env, owner(), { name: " Deploy bot ", grants: [{ project_id: project, permissions: { operate: true } }] });
    expect(created).toMatchObject({ name: "Deploy bot", kind: "headless", key_hint: key.slice(-4), client: null, connected: null, last_used_at: null, revoked_at: null });
    const hash = await sha256Hex(key);
    expect((await row(created.id)).key_hash).toBe(hash);
    expect(await dump()).not.toContain(key);
    // No later answer has the key or its hash.
    const renamed = await updateAgent(env, owner(), created.id, { name: "Renamed" });
    const answers = JSON.stringify([created, await listAgents(env, owner()), await getAgent(env, owner(), created.id), renamed, await revokeAgent(env, owner(), created.id)]);
    expect(answers).not.toContain(key);
    expect(answers).not.toContain(hash);
  });

  it("returns every permission, per project and for all projects", async () => {
    const { agent: created } = await createAgent(env, owner(), {
      name: "Bot",
      kind: "headless",
      all_projects: { read: true },
      grants: [{ project_id: project, permissions: { operate: true, manage: false } }, { project_id: other }],
    });
    expect(created.all_projects).toEqual({ ...none, read: true });
    expect(created.grants).toEqual([
      { project_id: other, project_name: "Other", permissions: none },
      { project_id: project, project_name: "Shop", permissions: { ...none, operate: true } },
    ]);
  });

  it("validates everything before it writes anything", async () => {
    const before = await dump();
    const bad = async (input: Record<string, unknown>) => (await appError(createAgent(env, owner(), { name: "A", ...input }))).status;
    expect(await bad({ name: " " })).toBe(400);
    expect(await bad({ name: "x".repeat(81) })).toBe(400);
    expect(await bad({ kind: "robot" })).toBe(400);
    // An oauth agent comes only from approving the app; it never gets a key.
    expect(await bad({ kind: "oauth" })).toBe(400);
    expect(await bad({ grants: "all" })).toBe(400);
    expect(await bad({ grants: [{}] })).toBe(400);
    expect(await bad({ grants: [{ project_id: newId() }] })).toBe(404);
    expect(await bad({ grants: [{ project_id: project }, { project_id: project }] })).toBe(400);
    for (const permissions of [{ admin: true }, { read: "yes" }, ["read"], "read"]) {
      expect(await bad({ grants: [{ project_id: project, permissions }] })).toBe(400);
      expect(await bad({ all_projects: permissions })).toBe(400);
    }
    // Misspelt, it would otherwise be an agent that silently may do nothing.
    expect(await bad({ all_project: { read: true } })).toBe(400);
    expect(await bad({ grants: [{ project_id: project, read: true }] })).toBe(400);
    expect(await dump()).toBe(before);
  });
});

describe("actorFromKey", () => {
  it("maps the permissions into the Actor", async () => {
    const { key, agentId } = await agentKey({ [project]: ["read", "status"], [other]: [] }, "Mapper");
    const actor = await actorFromKey(env, key);
    expect(actor).toMatchObject({ kind: "agent", agentId, name: "Mapper" });
    expect(grantsOf(actor)).toEqual({ [project]: ["read", "status"] });
  });

  it("an all-projects agent reaches a project made after the grant; a single-project agent does not", async () => {
    const everywhere = await agentKey({ "*": ["read"] });
    const single = await agentKey({ [project]: ["read"] });
    const later = await createProject(env, owner(), { name: "Later" });
    expect(grantsOf(await actorFromKey(env, everywhere.key))).toEqual({ [project]: ["read"], [other]: ["read"], [later.id]: ["read"] });
    expect(grantsOf(await actorFromKey(env, single.key))).toEqual({ [project]: ["read"] });
    expect(await listProjects(env, (await actorFromKey(env, everywhere.key))!)).toHaveLength(3);
  });

  it("adds what an agent has in one project to what it has in all", async () => {
    const { key } = await agentKey({ "*": ["read"], [project]: ["manage"] });
    expect(grantsOf(await actorFromKey(env, key))).toEqual({ [project]: ["read", "manage"], [other]: ["read"] });
  });

  it("an all-projects agent works on an install that has no project yet", async () => {
    await wipe();
    const { key } = await agentKey({ "*": ["read", "manage"] });
    const made = await createMonitor(env, (await actorFromKey(env, key))!, { type: "http", name: "Site", url: "https://site.example" });
    expect(made).toHaveProperty("name", "Site");
  });

  it("returns null for unknown, malformed and revoked keys", async () => {
    for (const key of [generateKey(), "", "Bearer something", "finch_"]) expect(await actorFromKey(env, key)).toBeNull();
    const { agentId, key } = await agentKey();
    expect(await actorFromKey(env, key)).not.toBeNull();
    // The hash is not a key.
    expect(await actorFromKey(env, await hashKey(key))).toBeNull();
    await revokeAgent(env, owner(), agentId);
    expect(await actorFromKey(env, key)).toBeNull();
  });

  it("writes last_used_at at most once a minute", async () => {
    const { agentId, key } = await agentKey();
    const clock = fakeClock();
    const used = async () => (await row(agentId)).last_used_at;
    await actorFromKey(env, key, clock);
    expect(await used()).toBe("2027-03-01T12:00:00.000Z");
    clock.advance(59);
    await actorFromKey(env, key, clock);
    expect(await used()).toBe("2027-03-01T12:00:00.000Z");
    clock.advance(2);
    await actorFromKey(env, key, clock);
    expect(await used()).toBe("2027-03-01T12:01:01.000Z");
  });
});

describe("updateAgent", () => {
  it("renames, and replaces the permissions given; the next request has them", async () => {
    const { agentId, key } = await agentKey({ [project]: ["read"], "*": ["status"] }, "Old");
    const updated = await updateAgent(env, owner(), agentId, { name: "New", grants: [{ project_id: other, permissions: { manage: true } }] });
    expect(updated).toMatchObject({ name: "New", all_projects: { ...none, status: true }, grants: [{ project_id: other, permissions: { ...none, manage: true } }] });
    const actor = await actorFromKey(env, key);
    expect(actor).toMatchObject({ name: "New" });
    expect(grantsOf(actor)).toEqual({ [project]: ["status"], [other]: ["manage", "status"] });
    await updateAgent(env, owner(), agentId, { all_projects: {} });
    expect(grantsOf(await actorFromKey(env, key))).toEqual({ [other]: ["manage"] });
    await updateAgent(env, owner(), agentId, { grants: [] });
    expect(grantsOf(await actorFromKey(env, key))).toEqual({});
  });

  it("changes nothing when a part is invalid, and cannot change the kind or the key", async () => {
    const { agentId } = await agentKey({ [project]: ["read"] });
    const before = await dump();
    expect((await appError(updateAgent(env, owner(), agentId, { name: "Changed", grants: [{ project_id: newId() }] }))).status).toBe(404);
    for (const field of ["kind", "key_hash", "revoked_at"]) expect((await appError(updateAgent(env, owner(), agentId, { [field]: null }))).status).toBe(400);
    expect((await appError(updateAgent(env, owner(), newId(), { name: "x" }))).status).toBe(404);
    expect(await dump()).toBe(before);
  });
});

describe("revoke, rotate, delete", () => {
  it("rotating returns a new key once; the old key stops working", async () => {
    const { agentId, key } = await agentKey({ [project]: ["read"] });
    const rotated = await rotateAgentKey(env, owner(), agentId);
    expect(rotated.key).not.toBe(key);
    expect(rotated.agent.key_hint).toBe(rotated.key.slice(-4));
    expect(await actorFromKey(env, key)).toBeNull();
    expect(grantsOf(await actorFromKey(env, rotated.key))).toEqual({ [project]: ["read"] });
    expect(await dump()).not.toContain(rotated.key);
  });

  it("revoking keeps the record and its first revoked_at; a revoked agent cannot be rotated", async () => {
    const { agentId } = await agentKey();
    const revoked = await revokeAgent(env, owner(), agentId);
    expect(revoked.revoked_at).not.toBeNull();
    expect((await revokeAgent(env, owner(), agentId)).revoked_at).toBe(revoked.revoked_at);
    expect((await appError(rotateAgentKey(env, owner(), agentId))).status).toBe(409);
  });

  it("deleting removes the agent and its grants; deleting a project removes the grants in it", async () => {
    const [gone, kept] = [await agentKey({ [project]: ["read"] }), await agentKey({ [project]: ["read"], [other]: ["read"] })];
    await deleteAgent(env, owner(), gone.agentId);
    expect(await actorFromKey(env, gone.key)).toBeNull();
    expect(await count("agent_grants", "agent_id = ?", gone.agentId)).toBe(0);
    expect((await appError(getAgent(env, owner(), gone.agentId))).status).toBe(404);
    expect((await appError(deleteAgent(env, owner(), gone.agentId))).status).toBe(404);
    await deleteProject(env, owner(), project);
    expect((await getAgent(env, owner(), kept.agentId)).grants).toMatchObject([{ project_id: other }]);
  });
});

it("only the owner manages agents, whatever an agent was granted", async () => {
  const { agentId } = await agentKey();
  const strong = agent({ [project]: ["read", "operate", "manage", "status"], [other]: ["read", "operate", "manage", "status"] });
  const before = await dump();
  for (const attempt of [
    () => listAgents(env, strong), () => getAgent(env, strong, agentId), () => createAgent(env, strong, { name: "x" }),
    () => updateAgent(env, strong, agentId, { name: "x" }), () => revokeAgent(env, strong, agentId), () => rotateAgentKey(env, strong, agentId),
    () => deleteAgent(env, strong, agentId), () => getAgent(env, strong, "nope"),
  ]) expect((await appError(attempt())).status, String(attempt)).toBe(403);
  expect(await dump()).toBe(before);
});
