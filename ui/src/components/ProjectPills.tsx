import { ProjectDot } from "./ProjectDot";

/** Filters a list by project; null is all of them. */
export function ProjectPills({
  projects,
  value,
  onChange,
}: {
  projects: { id: string; name: string; color: string }[];
  value: string | null;
  onChange: (projectId: string | null) => void;
}) {
  return (
    <div role="group" aria-label="Project" className="pills">
      <button type="button" className="pill" aria-pressed={value === null} onClick={() => onChange(null)}>
        All projects
      </button>
      {projects.map((project) => (
        <button key={project.id} type="button" className="pill" aria-pressed={value === project.id} onClick={() => onChange(project.id)}>
          <ProjectDot color={project.color} size={8} />
          {project.name}
        </button>
      ))}
    </div>
  );
}
