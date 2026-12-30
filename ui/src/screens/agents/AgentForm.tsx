import { type FormEvent, type ReactNode, useState } from "react";
import type { CreateAgentRequest, Project } from "../../api/types";
import { useProjects } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { TextField } from "../../components/Field";
import { LoadError } from "../../components/QueryState";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { errorsOf, useFormErrors } from "../../lib/useFormErrors";
import { isEmpty, requestOf, type Scope } from "./permissions";
import { PermissionTable } from "./PermissionTable";

type Field = "name" | "permissions";
const ABOUT: [RegExp, Field][] = [[/^The agent's name\b/, "name"]];

interface Props {
  initial: { name: string; scope: Scope };
  submitLabel: string;
  failed: string;
  back: string;
  save: { mutate: (body: Required<Pick<CreateAgentRequest, "name" | "all_projects" | "grants">>, options: { onError: (error: Error) => void }) => void; isPending: boolean; error: Error | null; reset: () => void };
  extra?: ReactNode;
}

/** The name of an agent and what it may do, for a new one and for one that is there. */
export function AgentForm(props: Props) {
  const projects = useProjects();
  if (projects.data) return <Loaded {...props} projects={projects.data} />;
  if (projects.isError) return <LoadError what="The projects" error={projects.error} retry={() => void projects.refetch()} busy={projects.isFetching} />;
  return <SkeletonRows label="Loading projects" />;
}

function Loaded({ initial, submitLabel, failed, back, save, extra, projects }: Props & { projects: Project[] }) {
  const [name, setName] = useState(initial.name);
  const [scope, setScope] = useState(initial.scope);
  const { errors, show, clear, formRef } = useFormErrors<Field>();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const found = {
      ...(name.trim() ? {} : { name: "Give it a name" }),
      ...(isEmpty(scope) ? { permissions: "Tick at least one. An agent without any can do nothing" } : {}),
    };
    show(found);
    if (Object.keys(found).length > 0) return save.reset();
    save.mutate({ name: name.trim(), ...requestOf(scope, projects) }, { onError: (error) => show(errorsOf(error, ABOUT) ?? {}) });
  };
  return (
    <form ref={formRef} className="form" onSubmit={submit} noValidate>
      <div className="card card-pad form-card">
        <TextField
          label="Name"
          placeholder="Deploy script"
          autoComplete="off"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            clear(["name"]);
          }}
          error={errors.name}
        />
      </div>
      <Section title="What it may do">
        <div className="card card-pad">
          <PermissionTable
            scope={scope}
            projects={projects}
            onChange={(next) => {
              setScope(next);
              clear(["permissions"]);
            }}
            error={errors.permissions}
          />
        </div>
        <p className="section-note">None includes another. All projects also covers those made later.</p>
      </Section>
      {save.error && errorsOf(save.error, ABOUT) === null && <Banner title={failed}>{errorText(save.error)}</Banner>}
      <div className="form-actions">
        <div>
          <Button type="submit" variant="filled" busy={save.isPending}>
            {submitLabel}
          </Button>
          <ButtonLink variant="text" to={back}>
            Cancel
          </ButtonLink>
        </div>
        {extra}
      </div>
    </form>
  );
}
