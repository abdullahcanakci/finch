import { useAttention, useProjects } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { NewLink } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { ProjectDot } from "../../components/ProjectDot";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { StatusChip } from "../../components/StatusChip";
import { errorText } from "../../lib/errors";
import { PageHeader } from "../../shell/PageHeader";
import { statusPath, summaryOf } from "./summary";

export function Projects() {
  const projects = useProjects();
  const attention = useAttention();
  const header = (
    <PageHeader
      title="Projects"
      subtitle="A project groups the monitors of one service, and can have a public status page."
      actions={<NewLink to="/projects/new">New project</NewLink>}
    />
  );
  if (!projects.data || !attention.data) {
    const failed = [projects, attention].find((query) => query.isError && !query.data);
    return (
      <>
        {header}
        {failed ? (
          <LoadError what="The projects" error={failed.error} retry={() => void failed.refetch()} busy={failed.isFetching} />
        ) : (
          <SkeletonRows label="Loading projects" />
        )}
      </>
    );
  }
  const list = attention.data;
  const stale = projects.error ?? attention.error;
  const count = projects.data.length;
  return (
    <>
      {header}
      {stale && (
        <Banner tone="warning" title="This page is not up to date">
          {errorText(stale)}
        </Banner>
      )}
      {count === 0 ? (
        <EmptyState title="No projects yet">The first one is made with your first monitor, or here.</EmptyState>
      ) : (
        <Section title={`${count} ${count === 1 ? "project" : "projects"}`}>
          <CardList>
            {projects.data.map((project) => {
              const { count: monitors, worst } = summaryOf(project, list);
              return (
                <Row
                  key={project.id}
                  to={`/projects/${project.id}`}
                  lead={<StatusChip {...worst} />}
                  name={
                    <>
                      <ProjectDot color={project.color} /> {project.name}
                    </>
                  }
                  detail={project.status_public ? `Public at ${statusPath(project.slug)}` : "No public status page"}
                  prose={!project.status_public}
                  value={monitors}
                  label={monitors === 1 ? "monitor" : "monitors"}
                />
              );
            })}
          </CardList>
        </Section>
      )}
    </>
  );
}
