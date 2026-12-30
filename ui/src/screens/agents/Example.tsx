import type { AgentView, Project } from "../../api/types";
import { CopyButton } from "../../components/CopyButton";

/** The project a script of this agent would name: one it may operate, else the first. */
export function exampleSlug(projects: Project[], agent?: AgentView): string {
  const mine = agent?.grants.find((grant) => grant.permissions.operate)?.project_id;
  return (projects.find(({ id }) => id === mine) ?? projects[0])?.slug ?? "<project>";
}

/** Deployment mode from a deploy script. With a placeholder for the key, always: examples get pasted into places a key must not be. */
export function Example({ slug }: { slug: string }) {
  const command = `curl -fsS -X POST ${window.location.origin}/api/v1/projects/${slug}/deployment \\\n  -H "Authorization: Bearer <key>" -d '{"minutes": 10}'`;
  return (
    <div className="card card-pad example">
      <div className="example-head">
        <p className="muted">Before a deploy: no alerts for 10 minutes. The key needs operate in that project.</p>
        <CopyButton text={command} what="Command" />
      </div>
      <pre className="mono" tabIndex={0} aria-label="Example command">
        {command}
      </pre>
    </div>
  );
}
