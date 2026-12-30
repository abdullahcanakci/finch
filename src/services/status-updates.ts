import { type Actor, require } from "../auth/actor";
import type { Env } from "../env";
import { type Input, oneOf, onlyFields, text } from "../lib/input";
import { iso } from "../lib/time";
import { conflict, newId, notFound } from "../lib/util";
import { all, first } from "./db";
import { clock, type Deps } from "./deps";
import { notFoundUnlessGranted } from "./monitor-rows";

export const STATUS_STAGES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type StatusStage = (typeof STATUS_STAGES)[number];
export const STATUS_BODY_MAX = 2000;
/** Updates an incident may have for another to be added. The owner's is higher, so agents cannot use it up. */
export const STATUS_UPDATES_MAX = { agent: 50, owner: 100 } as const;

/** What somebody wrote about an incident, for the project's public status page. */
export interface StatusUpdate {
  id: string;
  incident_id: string;
  stage: StatusStage;
  /** Plain text, as it was written, and untrusted: whoever renders it escapes it. */
  body: string;
  /** The agent, by its name at the time. For the panel, not for the public page. */
  author: { kind: "owner" } | { kind: "agent"; id: string; name: string };
  created_at: string;
}

type UpdateRow = Omit<StatusUpdate, "author"> & { author_agent_id: string | null; author_name: string | null };

const toUpdate = ({ author_agent_id: id, author_name, ...update }: UpdateRow): StatusUpdate => ({
  ...update,
  author: id === null ? { kind: "owner" } : { kind: "agent", id, name: author_name! },
});

/** The project of an incident; one 404 for an incident that does not exist and one the agent has no grant for. */
async function projectOf(env: Env, actor: Actor, incidentId: string): Promise<string> {
  const found = await first<{ project_id: string }>(env.DB, "SELECT m.project_id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = ?", incidentId);
  return notFoundUnlessGranted(actor, found?.project_id, "Incident");
}

/** What has been written about an incident, newest first. */
export async function listStatusUpdates(env: Env, actor: Actor, incidentId: string): Promise<StatusUpdate[]> {
  require(actor, await projectOf(env, actor, incidentId), "read");
  const rows = await all<UpdateRow>(
    env.DB,
    "SELECT id, incident_id, stage, body, author_agent_id, author_name, created_at FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC, rowid DESC",
    incidentId,
  );
  return rows.map(toUpdate);
}

/**
 * Adds an update to an incident, open or closed: "resolved" is usually written after it closed. The
 * stage is what readers are told; the monitor's state and the incident itself stay as they are.
 */
export async function postStatusUpdate(env: Env, actor: Actor, incidentId: string, input: Input, deps: Deps = {}): Promise<StatusUpdate> {
  require(actor, await projectOf(env, actor, incidentId), "status");
  onlyFields(input, ["stage", "body"], "A status update");
  const [agentId, agentName] = actor.kind === "agent" ? [actor.agentId, actor.name] : [null, null];
  const max = STATUS_UPDATES_MAX[actor.kind];
  // Counted by the statement that adds, so a burst cannot pass the limit.
  const row = await first<UpdateRow>(
    env.DB,
    `INSERT INTO incident_updates (id, incident_id, stage, body, author_agent_id, author_name, created_at)
     SELECT ?1, id, ?2, ?3, ?4, ?5, ?6 FROM incidents WHERE id = ?7 AND (SELECT COUNT(*) FROM incident_updates WHERE incident_id = ?7) < ?8
     RETURNING id, incident_id, stage, body, author_agent_id, author_name, created_at`,
    newId(), oneOf(input.stage, STATUS_STAGES, "The stage"), text(input.body, "The text", STATUS_BODY_MAX), agentId, agentName, iso(clock(deps)), incidentId, max,
  );
  if (!row) {
    if (!(await first(env.DB, "SELECT 1 FROM incidents WHERE id = ?", incidentId))) throw notFound("Incident");
    throw conflict(`This incident has ${max} status updates or more. No more can be added`);
  }
  return toUpdate(row);
}
