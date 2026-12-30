import type { ReactNode } from "react";
import { useProject } from "../../api/hooks";
import type { Project } from "../../api/types";
import { LoadError } from "../../components/QueryState";
import { SkeletonRows } from "../../components/Spinner";
import { PageHeader } from "../../shell/PageHeader";

const BACK = { to: "/projects", label: "Projects" };

/** Loads a project for a screen about it, and shows what there is to show until it is there, or when it is not. */
export function WithProject({ id, children }: { id: string; children: (project: Project) => ReactNode }) {
  const { project, ...query } = useProject(id);
  if (project) return children(project);
  if (query.isSuccess) return <PageHeader title="Project not found" subtitle="It may have been deleted." back={BACK} />;
  return (
    <>
      <PageHeader title="Project" subtitle={query.isError ? undefined : "Loading"} back={BACK} />
      {query.isError ? (
        <LoadError what="The project" error={query.error} retry={() => void query.refetch()} busy={query.isFetching} />
      ) : (
        <SkeletonRows rows={4} label="Loading the project" />
      )}
    </>
  );
}
