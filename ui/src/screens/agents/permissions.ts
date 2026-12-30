import type { AgentPermissionsRequest, AgentView, Permission, Project } from "../../api/types";

/** In the API's order (src/auth/actor.ts), with what each allows. None includes another. */
export const PERMISSION_TEXT: Record<Permission, string> = {
  read: "See monitors, checks and incidents",
  operate: "Pause, resume, check now, acknowledge, deployment mode",
  manage: "Create, change and delete monitors, and see the address a job calls",
  status: "Write status page updates",
};
export const PERMISSIONS = Object.keys(PERMISSION_TEXT) as Permission[];

type Flags = Partial<Record<Permission, boolean>>;

/** What is ticked: for all projects, and per project id. */
export interface Scope {
  everywhere: Flags;
  projects: Record<string, Flags>;
}

export const EMPTY_SCOPE: Scope = { everywhere: {}, projects: {} };

export const scopeOf = (agent: AgentView): Scope => ({
  everywhere: agent.all_projects,
  projects: Object.fromEntries(agent.grants.map((grant) => [grant.project_id, grant.permissions])),
});

const any = (flags: Flags): boolean => PERMISSIONS.some((permission) => flags[permission]);

export const isEmpty = (scope: Scope): boolean => !any(scope.everywhere) && !Object.values(scope.projects).some(any);

/** A project that no longer exists would be refused, and one with nothing ticked says nothing. */
export const requestOf = (scope: Scope, projects: Project[]): Required<AgentPermissionsRequest> => ({
  all_projects: scope.everywhere,
  grants: projects.flatMap(({ id }) => {
    const flags = scope.projects[id];
    return flags && any(flags) ? [{ project_id: id, permissions: flags }] : [];
  }),
});

const words = (flags: Flags): string => PERMISSIONS.filter((permission) => flags[permission]).join(", ");

/** "All projects: read. Shop: operate". */
export function scopeText(agent: AgentView): string {
  const parts = [
    ...(any(agent.all_projects) ? [`All projects: ${words(agent.all_projects)}`] : []),
    ...agent.grants.filter((grant) => any(grant.permissions)).map((grant) => `${grant.project_name}: ${words(grant.permissions)}`),
  ];
  return parts.length === 0 ? "No permissions" : parts.join(". ");
}
