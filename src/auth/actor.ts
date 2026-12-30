import { forbidden } from "../lib/util";

/**
 * What an agent may do in one project:
 * - read: monitors, checks, incidents, the attention list
 * - operate: deployment mode, pause and resume, check now, acknowledge
 * - manage: create, change and delete monitors
 * - status: write the status page text for an incident
 * None implies another.
 */
export type Permission = "read" | "operate" | "manage" | "status";

export const PERMISSIONS: Permission[] = ["read", "operate", "manage", "status"];

/** Of one project, by project id. An "all projects" grant is spelled out here too: src/auth/keys.ts. */
export interface Grant {
  permissions: Set<Permission>;
}

export type Owner = { kind: "owner"; email: string };

/** Who is asking. Every service function takes one, so the panel, MCP and /api/v1 share the same checks. */
export type Actor =
  | Owner
  | { kind: "agent"; agentId: string; name: string; grants: Map<string, Grant> };

export const isOwner = (actor: Actor): actor is Owner => actor.kind === "owner";

export function requireOwner(actor: Actor): void {
  if (!isOwner(actor)) throw forbidden("Only the owner can do this");
}

export function can(actor: Actor, projectId: string, permission: Permission): boolean {
  if (actor.kind === "owner") return true;
  return actor.grants.get(projectId)?.permissions.has(permission) ?? false;
}

export function require(actor: Actor, projectId: string, ...permissions: Permission[]): void {
  for (const permission of permissions) {
    if (!can(actor, projectId, permission)) {
      // Same answer whether the project exists or not, so an agent cannot probe for projects.
      throw forbidden(`This agent is not allowed to do that in this project (needs ${permission})`);
    }
  }
}

/** Project ids the actor can reach with a permission; null means every project. */
export function reachable(actor: Actor, permission: Permission): string[] | null {
  if (actor.kind === "owner") return null;
  return [...actor.grants].filter(([, grant]) => grant.permissions.has(permission)).map(([id]) => id);
}

/**
 * As `reachable`, refusing an agent that has the permission nowhere. For lists over every project: an
 * empty attention list must mean that all is well, not that the agent may not look.
 */
export function reachableSomewhere(actor: Actor, permission: Permission): string[] | null {
  const projects = reachable(actor, permission);
  if (projects?.length === 0) throw forbidden(`This agent is not allowed to do that in any project (needs ${permission})`);
  return projects;
}
