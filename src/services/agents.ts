import { type Actor, type Permission, PERMISSIONS, requireOwner } from "../auth/actor";
import { generateKey, hashKey, keyHint } from "../auth/keys";
import { forgetApprovedClient, isMetadataDocumentClient, listGrants, oauthAvailable, oauthStore, revokeAgentGrants } from "../auth/oauth";
import type { Env } from "../env";
import { flag, type Input, onlyFields, text } from "../lib/input";
import { iso } from "../lib/time";
import { badRequest, conflict, newId, notFound } from "../lib/util";
import { all, first, marks, run, stmt } from "./db";
import { clock, type Deps } from "./deps";
import { defaultProjectId } from "./projects";

export type AgentKind = "headless" | "oauth";

export type PermissionFlags = Record<Permission, boolean>;

/** One project an agent was given. Named apart from `Grant` in auth/actor.ts, which is the runtime form. */
export interface AgentGrantView {
  project_id: string;
  project_name: string;
  permissions: PermissionFlags;
}

/** The app behind an oauth agent, as it described itself when the owner approved it. */
export interface OAuthClientView {
  /** Self-asserted. */
  name: string;
  redirect_host: string;
  /** Only for a client identified by a metadata document URL: the domain that serves it. */
  verified_domain: string | null;
}

/** An agent as the owner sees it. The key and its hash are never in it. */
export interface AgentView {
  id: string;
  name: string;
  kind: AgentKind;
  /** The key's last 4 characters, to tell keys apart; null for an oauth agent, which has none. */
  key_hint: string | null;
  created_at: string;
  /** Right to within a minute. */
  last_used_at: string | null;
  revoked_at: string | null;
  /** What it may do in every project, those made later included. */
  all_projects: PermissionFlags;
  /** What it may do in single projects, on top of that. */
  grants: AgentGrantView[];
  /** oauth agents only, else null. */
  client: OAuthClientView | null;
  /**
   * oauth agents only, else null: whether the app still holds a live grant. False once the grant
   * expired, the app signed out (token revocation), or OAuth storage is not configured.
   */
  connected: boolean | null;
}

/** An agent and its key. The key is returned here and nowhere else. */
export interface AgentWithKey {
  agent: AgentView;
  key: string;
}

type AgentRow = Record<`all_${Permission}`, number> & {
  id: string;
  name: string;
  kind: AgentKind;
  key_hint: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  oauth_client_id: string | null;
  oauth_client_name: string | null;
  oauth_redirect_host: string | null;
};

const ALL_COLUMNS = PERMISSIONS.map((permission) => `all_${permission}` as const);
/** Without the key's hash, so that no answer can carry it by mistake. */
const AGENT_SELECT = `SELECT id, name, kind, key_hint, created_at, last_used_at, revoked_at, oauth_client_id, oauth_client_name, oauth_redirect_host, ${ALL_COLUMNS.join(", ")} FROM agents`;
const GRANTS_MAX = 100;

const readName = (value: unknown): string => text(value, "The agent's name", 80);

/** Permission name to true or false. Missing ones are false. */
function readPermissions(value: unknown): PermissionFlags {
  const given = value ?? {};
  if (typeof given !== "object" || Array.isArray(given)) throw badRequest("Permissions map permission names to true or false");
  onlyFields(given as Input, PERMISSIONS, "Permissions");
  return flagsOf((permission) => {
    const on = (given as Input)[permission];
    return on === undefined ? false : flag(on, `The permission ${permission}`);
  });
}

const flagsOf = (has: (permission: Permission) => boolean): PermissionFlags =>
  Object.fromEntries(PERMISSIONS.map((permission) => [permission, has(permission)])) as PermissionFlags;

interface ProjectGrant {
  projectId: string;
  permissions: PermissionFlags;
}

/** Checks every grant before anything is written: the project exists, and appears once. */
async function readGrants(env: Env, value: unknown): Promise<ProjectGrant[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > GRANTS_MAX) throw badRequest(`grants is a list of at most ${GRANTS_MAX}`);
  const grants = value.map((item: unknown): ProjectGrant => {
    if (typeof item !== "object" || item === null) throw badRequest("Each grant is an object");
    const { project_id, permissions } = item as Input;
    onlyFields(item as Input, ["project_id", "permissions"], "A grant");
    return { projectId: text(project_id, "A grant's project_id", 100), permissions: readPermissions(permissions) };
  });
  const ids = JSON.stringify(grants.map(({ projectId }) => projectId));
  if (new Set(grants.map(({ projectId }) => projectId)).size < grants.length) throw badRequest("A project can appear in only one grant");
  if (await first(env.DB, "SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM projects) LIMIT 1", ids)) throw notFound("Project");
  return grants;
}

/** Statements that replace what an agent may do; what is not given stays. */
function permissionStatements(env: Env, agentId: string, everywhere?: PermissionFlags, grants?: ProjectGrant[]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  if (everywhere) {
    const values = PERMISSIONS.map((permission) => Number(everywhere[permission]));
    statements.push(stmt(env.DB, `UPDATE agents SET ${ALL_COLUMNS.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`, ...values, agentId));
  }
  if (grants) {
    statements.push(stmt(env.DB, "DELETE FROM agent_grants WHERE agent_id = ?", agentId));
    for (const { projectId, permissions } of grants) {
      statements.push(
        stmt(
          env.DB,
          `INSERT INTO agent_grants (agent_id, project_id, ${PERMISSIONS.join(", ")}) VALUES (?, ?, ${marks(PERMISSIONS.length)})`,
          agentId, projectId, ...PERMISSIONS.map((permission) => Number(permissions[permission])),
        ),
      );
    }
  }
  return statements;
}

async function views(env: Env, agents: AgentRow[]): Promise<AgentView[]> {
  if (!agents.length) return [];
  const grants = await all<Record<Permission, number> & { agent_id: string; project_id: string; project_name: string }>(
    env.DB,
    `SELECT g.*, p.name AS project_name FROM agent_grants g JOIN projects p ON p.id = g.project_id
     WHERE g.agent_id IN (SELECT value FROM json_each(?)) ORDER BY p.name COLLATE NOCASE, p.id`,
    JSON.stringify(agents.map((agent) => agent.id)),
  );
  const live = agents.some((agent) => agent.kind === "oauth") ? await agentsWithGrants(env) : new Set<string>();
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    kind: agent.kind,
    key_hint: agent.key_hint,
    created_at: agent.created_at,
    last_used_at: agent.last_used_at,
    revoked_at: agent.revoked_at,
    all_projects: flagsOf((permission) => agent[`all_${permission}`] === 1),
    grants: grants
      .filter((grant) => grant.agent_id === agent.id)
      .map((grant) => ({ project_id: grant.project_id, project_name: grant.project_name, permissions: flagsOf((permission) => grant[permission] === 1) })),
    client:
      agent.oauth_client_id === null
        ? null
        : {
            name: agent.oauth_client_name ?? "",
            redirect_host: agent.oauth_redirect_host ?? "",
            verified_domain: isMetadataDocumentClient(agent.oauth_client_id) ? new URL(agent.oauth_client_id).hostname : null,
          },
    connected: agent.kind === "oauth" ? live.has(agent.id) : null,
  }));
}

/** The agents that hold at least one OAuth grant. None without OAuth storage. */
async function agentsWithGrants(env: Env): Promise<Set<string>> {
  if (!oauthAvailable(env)) return new Set();
  return new Set((await listGrants(env)).flatMap(({ agentId }) => (agentId === null ? [] : [agentId])));
}

async function agentRow(env: Env, id: string): Promise<AgentRow> {
  const row = await first<AgentRow>(env.DB, `${AGENT_SELECT} WHERE id = ?`, id);
  if (!row) throw notFound("Agent");
  return row;
}

/** By name, the revoked ones included. */
export async function listAgents(env: Env, actor: Actor): Promise<AgentView[]> {
  requireOwner(actor);
  return views(env, await all<AgentRow>(env.DB, `${AGENT_SELECT} ORDER BY name COLLATE NOCASE, created_at, id`));
}

export async function getAgent(env: Env, actor: Actor, id: string): Promise<AgentView> {
  requireOwner(actor);
  return (await views(env, [await agentRow(env, id)]))[0]!;
}

/** Adds a headless agent. An oauth agent comes only from approving the app (services/connect.ts). */
export async function createAgent(env: Env, actor: Actor, input: Input, deps: Deps = {}): Promise<AgentWithKey> {
  requireOwner(actor);
  onlyFields(input, ["name", "kind", "all_projects", "grants"], "An agent");
  if (input.kind === "oauth") throw badRequest("A Claude app is added by connecting it from the app, not here");
  if (input.kind !== undefined && input.kind !== "headless") throw badRequest("The kind of an agent added here is headless");
  const name = readName(input.name);
  const everywhere = readPermissions(input.all_projects);
  const grants = await readGrants(env, input.grants);
  // On a new install "all projects" would otherwise be none, and its first monitor refused.
  if (Object.values(everywhere).includes(true)) await defaultProjectId(env, deps);
  const id = newId();
  const key = generateKey();
  await env.DB.batch([
    stmt(
      env.DB,
      "INSERT INTO agents (id, name, kind, key_hash, key_hint, created_at) VALUES (?, ?, 'headless', ?, ?, ?)",
      id, name, await hashKey(key), keyHint(key), iso(clock(deps)),
    ),
    ...permissionStatements(env, id, everywhere, grants),
  ]);
  return { agent: await getAgent(env, actor, id), key };
}

/** Changes only what is given: the name, the "all projects" permissions, the list of single projects as a whole. */
export async function updateAgent(env: Env, actor: Actor, id: string, input: Input): Promise<AgentView> {
  requireOwner(actor);
  onlyFields(input, ["name", "all_projects", "grants"], "A change to an agent");
  const agent = await agentRow(env, id);
  const name = input.name === undefined ? agent.name : readName(input.name);
  const everywhere = input.all_projects === undefined ? undefined : readPermissions(input.all_projects);
  const grants = input.grants === undefined ? undefined : await readGrants(env, input.grants);
  await env.DB.batch([stmt(env.DB, "UPDATE agents SET name = ? WHERE id = ?", name, id), ...permissionStatements(env, id, everywhere, grants)]);
  return getAgent(env, actor, id);
}

/**
 * Whatever the agent presents stops working at once; the record stays. The row is what every request is
 * checked against, so it is written first, and a connected app's OAuth grants and tokens go after it.
 */
export async function revokeAgent(env: Env, actor: Actor, id: string, deps: Deps = {}): Promise<AgentView> {
  requireOwner(actor);
  const agent = await agentRow(env, id);
  await run(env.DB, "UPDATE agents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", iso(clock(deps)), id);
  await releaseOAuthClient(env, agent, false);
  return getAgent(env, actor, id);
}

export async function deleteAgent(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const agent = await agentRow(env, id);
  await run(env.DB, "DELETE FROM agents WHERE id = ?", id);
  await releaseOAuthClient(env, agent, true);
}

/**
 * After a connected app is revoked or deleted, its grants go (and with them every token). On delete, the
 * client goes too when nothing else needs it:
 * - a registered client's record, when no other live agent uses it;
 * - a metadata-document client's approved mark, when no other agent names it at all. Revoking keeps the
 *   mark, so the app's next refresh reaches the library and gets the invalid_grant it expects (and then
 *   signs in again) rather than invalid_client.
 */
async function releaseOAuthClient(env: Env, agent: AgentRow, deleting: boolean): Promise<void> {
  const clientId = agent.oauth_client_id;
  if (clientId === null || !oauthAvailable(env)) return;
  await revokeAgentGrants(env, agent.id);
  if (!deleting) return;
  if (isMetadataDocumentClient(clientId)) {
    const named = await first(env.DB, "SELECT 1 FROM agents WHERE oauth_client_id = ? AND id <> ?", clientId, agent.id);
    if (!named) await forgetApprovedClient(env, clientId);
    return;
  }
  const live = await first(env.DB, "SELECT 1 FROM agents WHERE oauth_client_id = ? AND revoked_at IS NULL AND id <> ?", clientId, agent.id);
  if (!live) await oauthStore(env).deleteClient(clientId);
}

/** Issues a new key; the old one stops working. A revoked agent stays revoked: create a new one instead. */
export async function rotateAgentKey(env: Env, actor: Actor, id: string): Promise<AgentWithKey> {
  requireOwner(actor);
  const agent = await agentRow(env, id);
  if (agent.kind === "oauth") throw conflict("A connected app has no key. Disconnect it and connect it again from the app instead");
  const key = generateKey();
  const { meta } = await run(env.DB, "UPDATE agents SET key_hash = ?, key_hint = ? WHERE id = ? AND revoked_at IS NULL", await hashKey(key), keyHint(key), id);
  if (!meta.changes) throw conflict("This agent is revoked. Create a new agent instead");
  return { agent: await getAgent(env, actor, id), key };
}

/** What the owner decides when a Claude app asks to connect. */
export interface ConnectionInput {
  name?: unknown;
  all_projects?: unknown;
  grants?: unknown;
}

async function readConnection(env: Env, input: ConnectionInput) {
  const connection = { name: readName(input.name), everywhere: readPermissions(input.all_projects), grants: await readGrants(env, input.grants) };
  const picked = [connection.everywhere, ...connection.grants.map(({ permissions }) => permissions)];
  if (!picked.some((permissions) => Object.values(permissions).includes(true))) throw badRequest("Pick at least one permission, or deny the connection");
  return connection;
}

/** Checks what saving would, without writing. The approval asks before it uses up the one-time handle. */
export async function checkConnection(env: Env, actor: Actor, input: ConnectionInput): Promise<void> {
  requireOwner(actor);
  await readConnection(env, input);
}

const LIVE_AGENT_OF = `${AGENT_SELECT} WHERE oauth_client_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id LIMIT 1`;

/**
 * Creates the agent for an approved app, or updates it when the same registered client authorizes again
 * (one live agent per registered client). A client identified by a metadata document URL is shared by
 * every installation of that app (every Claude Code, say), so each approval of one is its own agent.
 * Returns the agent's id.
 */
export async function saveOAuthAgent(
  env: Env,
  actor: Actor,
  client: { id: string; name: string; redirectHost: string },
  input: ConnectionInput,
  deps: Deps = {},
): Promise<string> {
  requireOwner(actor);
  const { name, everywhere, grants } = await readConnection(env, input);
  const existing = isMetadataDocumentClient(client.id) ? null : await first<AgentRow>(env.DB, LIVE_AGENT_OF, client.id);
  const id = existing?.id ?? newId();
  const save = existing
    ? stmt(env.DB, "UPDATE agents SET name = ?, oauth_client_name = ?, oauth_redirect_host = ? WHERE id = ?", name, client.name, client.redirectHost, id)
    : stmt(
        env.DB,
        "INSERT INTO agents (id, name, kind, oauth_client_id, oauth_client_name, oauth_redirect_host, created_at) VALUES (?, ?, 'oauth', ?, ?, ?, ?)",
        id, name, client.id, client.name, client.redirectHost, iso(clock(deps)),
      );
  await env.DB.batch([save, ...permissionStatements(env, id, everywhere, grants)]);
  return id;
}

/** The live agent a registered client already has, for the approval page to start from. */
export async function agentForClient(env: Env, actor: Actor, clientId: string): Promise<AgentView | null> {
  requireOwner(actor);
  if (isMetadataDocumentClient(clientId)) return null;
  const row = await first<AgentRow>(env.DB, LIVE_AGENT_OF, clientId);
  return row && (await views(env, [row]))[0]!;
}
