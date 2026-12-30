import type { Env } from "../env";
import { iso, MINUTE } from "../lib/time";
import { sha256Hex } from "../lib/util";
import { all, first, run } from "../services/db";
import { clock, type Deps } from "../services/deps";
import { type Actor, type Grant, type Permission, PERMISSIONS } from "./actor";

/**
 * Agent keys: "finch_" + 32 random bytes, base64url. Finch stores only the SHA-256 of a key and its
 * last 4 characters; the key itself is shown once, when it is created or rotated, and never logged.
 */
export const KEY_PREFIX = "finch_";
const KEY_SHAPE = /^finch_[A-Za-z0-9_-]{43}$/;
/** last_used_at is written at most this often per agent, so a busy agent does not cost a write per call. */
const LAST_USED_EVERY = MINUTE;

export function generateKey(): string {
  const base64 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  return KEY_PREFIX + base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const looksLikeKey = (value: string): boolean => KEY_SHAPE.test(value);
export const hashKey = (key: string): Promise<string> => sha256Hex(key);
export const keyHint = (key: string): string => key.slice(-4);

/**
 * What the agent may do, by project. An "all projects" grant is turned into one for every project there
 * is at this moment, on top of what the agent has in single ones. So a project made later is in it from
 * the next request on, and nothing after this has to know that such a grant exists.
 */
export async function loadGrants(env: Env, agentId: string): Promise<Map<string, Grant>> {
  const rows = await all<Record<Permission, number> & { project_id: string }>(
    env.DB,
    `SELECT p.id AS project_id, ${PERMISSIONS.map((name) => `MAX(a.all_${name}, COALESCE(g.${name}, 0)) AS ${name}`).join(", ")}
     FROM agents a JOIN projects p LEFT JOIN agent_grants g ON g.agent_id = a.id AND g.project_id = p.id
     WHERE a.id = ?`,
    agentId,
  );
  const grants = new Map<string, Grant>();
  for (const row of rows) {
    const permissions = PERMISSIONS.filter((permission) => row[permission] === 1);
    if (permissions.length) grants.set(row.project_id, { permissions: new Set(permissions) });
  }
  return grants;
}

const COLUMNS = "id, name, last_used_at, revoked_at";
interface AgentRecord {
  id: string;
  name: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** The agent a key belongs to, or null for a malformed, unknown or revoked key. Connected apps have no key. */
export async function actorFromKey(env: Env, key: string, deps: Deps = {}): Promise<Actor | null> {
  if (!looksLikeKey(key)) return null;
  return actorFromRecord(env, await first<AgentRecord>(env.DB, `SELECT ${COLUMNS} FROM agents WHERE key_hash = ?`, await hashKey(key)), deps);
}

/**
 * The oauth agent an OAuth access token was issued for, read fresh on every request so that an edit or
 * a revocation applies to the next call, whatever the token's lifetime. Null unless the row exists, is
 * not revoked, and belongs to the client the token was issued to.
 */
export async function actorFromOAuthAgent(env: Env, agentId: string, clientId: string, deps: Deps = {}): Promise<Actor | null> {
  const query = `SELECT ${COLUMNS} FROM agents WHERE id = ? AND kind = 'oauth' AND oauth_client_id = ?`;
  return actorFromRecord(env, await first<AgentRecord>(env.DB, query, agentId, clientId), deps);
}

async function actorFromRecord(env: Env, agent: AgentRecord | null, deps: Deps): Promise<Actor | null> {
  if (!agent || agent.revoked_at !== null) return null;
  const now = clock(deps);
  const stale = iso(now - LAST_USED_EVERY);
  if (agent.last_used_at === null || agent.last_used_at < stale) {
    await run(env.DB, "UPDATE agents SET last_used_at = ?2 WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at < ?3)", agent.id, iso(now), stale);
  }
  return { kind: "agent", agentId: agent.id, name: agent.name, grants: await loadGrants(env, agent.id) };
}
