import { beforeEach, describe, expect, it } from "vitest";
import { deleteAgent, updateAgent } from "../src/services/agents";
import { actorFromKey } from "../src/auth/keys";
import { listStatusUpdates, postStatusUpdate, STATUS_UPDATES_MAX } from "../src/services/status-updates";
import { agent, appError, count, env, insert, insertMonitor, insertProject, newId, now, owner } from "./helpers";
import { agentKey } from "./mcp-helpers";

let project: string;
let incident: string;
beforeEach(async () => {
  project = await insertProject();
  incident = newId();
  await insert("incidents", { id: incident, monitor_id: await insertMonitor(project), opened_at: now(), cause: "HTTP 500" });
});
const update = { stage: "investigating", body: "We are looking into it." };

describe("status updates", () => {
  it("keep who wrote them, by the name at the time, also when the agent is renamed or gone", async () => {
    const { key, agentId } = await agentKey({ [project]: ["status"] }, "Claude");
    const posted = await postStatusUpdate(env, (await actorFromKey(env, key))!, incident, update);
    expect(posted.author).toEqual({ kind: "agent", id: agentId, name: "Claude" });
    expect((await postStatusUpdate(env, owner(), incident, update)).author).toEqual({ kind: "owner" });
    await updateAgent(env, owner(), agentId, { name: "Other" });
    await deleteAgent(env, owner(), agentId);
    const { results } = await env.DB.prepare("SELECT author_agent_id, author_name FROM incident_updates WHERE incident_id = ? ORDER BY author_name IS NULL").bind(incident).all();
    expect(results).toEqual([{ author_agent_id: agentId, author_name: "Claude" }, { author_agent_id: null, author_name: null }]);
  });

  it("are limited per incident, in a burst too, and agents cannot use up the owner's", async () => {
    const writer = agent({ [project]: ["status"] });
    const max = STATUS_UPDATES_MAX.agent;
    for (let i = 0; i < max - 2; i++) await postStatusUpdate(env, writer, incident, update);
    const burst = await Promise.allSettled(Array.from({ length: 6 }, () => postStatusUpdate(env, writer, incident, update)));
    expect(burst.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
    expect(await count("incident_updates", "incident_id = ?", incident)).toBe(max);
    const refused = await appError(postStatusUpdate(env, writer, incident, update));
    expect([refused.status, refused.message]).toEqual([409, expect.stringContaining(`${max} status updates`)]);
    await postStatusUpdate(env, owner(), incident, { stage: "resolved", body: "Fixed." });
  });

  it("are listed newest first to who may read the project, and are not there for anybody else", async () => {
    const { key, agentId } = await agentKey({ [project]: ["status"] }, "Claude");
    const writer = (await actorFromKey(env, key))!;
    await postStatusUpdate(env, writer, incident, update);
    await postStatusUpdate(env, owner(), incident, { stage: "identified", body: "Found it." });
    const listed = await listStatusUpdates(env, owner(), incident);
    expect(listed.map(({ stage, author }) => [stage, author])).toEqual([["identified", { kind: "owner" }], ["investigating", { kind: "agent", id: agentId, name: "Claude" }]]);
    expect(await listStatusUpdates(env, agent({ [project]: ["read"] }), incident)).toEqual(listed);
    expect((await appError(listStatusUpdates(env, writer, incident))).status).toBe(403);
    const other = agent({ [await insertProject()]: ["read"] });
    expect(await appError(listStatusUpdates(env, other, incident))).toMatchObject({ status: 404, message: (await appError(listStatusUpdates(env, owner(), newId()))).message });
  });
});
