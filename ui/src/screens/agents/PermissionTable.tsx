import type { Permission, Project } from "../../api/types";
import { ProjectDot } from "../../components/ProjectDot";
import { capital } from "../../lib/format";
import { PERMISSION_TEXT, PERMISSIONS, type Scope } from "./permissions";

/** What an agent may do: a row for all projects and one for each. What it may do in all of them shows as ticked in each. */
export function PermissionTable({ scope, projects, onChange, error }: { scope: Scope; projects: Project[]; onChange: (scope: Scope) => void; error?: string }) {
  const box = (name: string, permission: Permission, checked: boolean, implied: boolean, set: (on: boolean) => void) => (
    <td key={permission}>
      {/* The label makes the whole cell the target. */}
      <label>
      <input
        type="checkbox"
        aria-label={`${name}: ${permission}`}
        checked={checked || implied}
        disabled={implied}
        aria-invalid={error !== undefined || undefined}
        aria-describedby={error === undefined ? undefined : "permissions-error"}
        onChange={(event) => set(event.target.checked)}
      />
      </label>
    </td>
  );
  return (
    <>
      <dl className="permission-legend">
        {PERMISSIONS.map((permission) => (
          <div key={permission}>
            <dt>{capital(permission)}</dt>
            <dd>{PERMISSION_TEXT[permission]}</dd>
          </div>
        ))}
      </dl>
      <table className="permissions">
        <thead>
          <tr>
            <th scope="col">Project</th>
            {PERMISSIONS.map((permission) => (
              <th key={permission} scope="col">
                {capital(permission)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">All projects</th>
            {PERMISSIONS.map((permission) =>
              box("All projects", permission, scope.everywhere[permission] ?? false, false, (on) => onChange({ ...scope, everywhere: { ...scope.everywhere, [permission]: on } })),
            )}
          </tr>
          {projects.map(({ id, name, color }) => (
            <tr key={id}>
              <th scope="row">
                <ProjectDot color={color} /> {name}
              </th>
              {PERMISSIONS.map((permission) =>
                box(name, permission, scope.projects[id]?.[permission] ?? false, scope.everywhere[permission] ?? false, (on) =>
                  onChange({ ...scope, projects: { ...scope.projects, [id]: { ...scope.projects[id], [permission]: on } } }),
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {error !== undefined && (
        <p id="permissions-error" className="field-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
