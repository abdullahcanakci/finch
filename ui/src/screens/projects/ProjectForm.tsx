import { type FormEvent, useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { Project, ProjectColor, UpdateProjectRequest } from "../../api/types";
import { useCreateProject, useDeleteProject, useUpdateProject } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { TextField } from "../../components/Field";
import { ProjectDot } from "../../components/ProjectDot";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { errorsOf, type FieldErrors, useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";
import { WithProject } from "./WithProject";
import { statusPath } from "./summary";

/** The API's set (src/services/projects.ts), with names. The type makes sure that none is missing. */
const COLORS: Record<ProjectColor, string> = {
  "#2F8FE8": "Blue", "#D9569E": "Pink", "#5A32A3": "Purple", "#1F3F8F": "Navy", "#A78BFA": "Lavender", "#8C2F6B": "Plum", "#7D8FA3": "Grey",
};

interface FormState {
  name: string;
  slug: string;
  color: ProjectColor;
}
type Field = keyof FormState;

const ABOUT: [RegExp, Field][] = [
  [/^The name\b/, "name"],
  [/^(The slug\b|A slug\b|Another project uses this slug)/, "slug"],
];

function validate(form: FormState, slugNeeded: boolean): FieldErrors<Field> {
  return {
    ...(form.name.trim() ? {} : { name: "Give it a name" }),
    ...(slugNeeded && !form.slug.trim() ? { slug: "The status page needs an address" } : {}),
  };
}

function Fields({ form, set, errors, slugHint }: { form: FormState; set: (change: Partial<FormState>) => void; errors: FieldErrors<Field>; slugHint: string }) {
  return (
    <div className="card card-pad form-card">
      <TextField label="Name" value={form.name} onChange={(event) => set({ name: event.target.value })} error={errors.name} autoComplete="off" />
      <TextField label="Slug" mono hint={slugHint} value={form.slug} onChange={(event) => set({ slug: event.target.value })} error={errors.slug} autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <fieldset className="colors">
        <legend>Colour</legend>
        {(Object.keys(COLORS) as ProjectColor[]).map((color) => (
          <span key={color} className="color" title={COLORS[color]}>
            <input type="radio" name="color" aria-label={COLORS[color]} checked={form.color === color} onChange={() => set({ color })} />
            <ProjectDot color={color} size={16} />
          </span>
        ))}
      </fieldset>
    </div>
  );
}

export function NewProject() {
  const [form, setForm] = useState<FormState>({ name: "", slug: "", color: "#2F8FE8" });
  const { errors, show, clear, formRef } = useFormErrors<Field>();
  const create = useCreateProject();
  const navigate = useNavigate();
  const notify = useToast();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const found = validate(form, false);
    show(found);
    if (Object.keys(found).length > 0) return create.reset();
    const slug = form.slug.trim();
    create.mutate({ name: form.name.trim(), color: form.color, ...(slug === "" ? {} : { slug }) }, {
      onSuccess: (project) => {
        notify("Project created", "leaving");
        void navigate(`/projects/${project.id}`);
      },
      onError: (error) => show(errorsOf(error, ABOUT) ?? {}),
    });
  };
  return (
    <>
      <PageHeader title="New project" subtitle="For the monitors of one service." back={{ to: "/projects", label: "Projects" }} />
      <form ref={formRef} className="form" onSubmit={submit} noValidate>
        <Fields
          form={form}
          set={(change) => {
            setForm((now) => ({ ...now, ...change }));
            clear(Object.keys(change));
          }}
          errors={errors}
          slugHint="Optional. The end of its status page's address; made from the name when empty"
        />
        {create.isError && errorsOf(create.error, ABOUT) === null && <Banner title="The project was not created">{errorText(create.error)}</Banner>}
        <div className="form-actions">
          <div>
            <Button type="submit" variant="filled" busy={create.isPending}>
              Create project
            </Button>
            <ButtonLink variant="text" to="/projects">
              Cancel
            </ButtonLink>
          </div>
        </div>
      </form>
    </>
  );
}

export function EditProject() {
  const { id = "" } = useParams();
  return (
    <WithProject key={id} id={id}>
      {(project) => <EditForm project={project} />}
    </WithProject>
  );
}

function EditForm({ project }: { project: Project }) {
  const [before] = useState<FormState>({ name: project.name, slug: project.slug, color: project.color });
  const [form, setForm] = useState(before);
  const { errors, show, clear, formRef } = useFormErrors<Field>();
  const update = useUpdateProject(project.id);
  const navigate = useNavigate();
  const notify = useToast();
  const back = `/projects/${project.id}`;
  const slug = form.slug.trim();
  const changes: UpdateProjectRequest = {
    ...(form.name.trim() === before.name ? {} : { name: form.name.trim() }),
    ...(slug === before.slug ? {} : { slug }),
    ...(form.color === before.color ? {} : { color: form.color }),
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    const found = validate(form, true);
    show(found);
    if (Object.keys(found).length > 0) return update.reset();
    if (Object.keys(changes).length === 0) return void navigate(back);
    update.mutate(changes, {
      onSuccess: () => {
        notify("Changes saved", "leaving");
        void navigate(back);
      },
      onError: (error) => show(errorsOf(error, ABOUT) ?? {}),
    });
  };
  return (
    <>
      <PageHeader title={`Edit ${project.name}`} back={{ to: back, label: project.name }} />
      <form ref={formRef} className="form" onSubmit={submit} noValidate>
        <Fields
          form={form}
          set={(change) => {
            setForm((now) => ({ ...now, ...change }));
            clear(Object.keys(change));
          }}
          errors={errors}
          slugHint="The end of its status page's address, and its name in scripts"
        />
        {changes.slug !== undefined && (
          <Banner tone="info">
            {project.status_public ? `The status page moves; ${statusPath(project.slug)} stops working. ` : ""}Scripts that use the old slug need the new one.
          </Banner>
        )}
        {update.isError && errorsOf(update.error, ABOUT) === null && <Banner title="The changes were not saved">{errorText(update.error)}</Banner>}
        <div className="form-actions">
          <div>
            <Button type="submit" variant="filled" busy={update.isPending}>
              Save changes
            </Button>
            <ButtonLink variant="text" to={back}>
              Cancel
            </ButtonLink>
          </div>
          <DeleteButton project={project} />
        </div>
        <p className="muted small form-note">A project can be deleted once it has no monitors, unless it is the only one.</p>
      </form>
    </>
  );
}

function DeleteButton({ project }: { project: Project }) {
  const [asking, setAsking] = useState(false);
  const remove = useDeleteProject(project.id);
  const navigate = useNavigate();
  const notify = useToast();
  return (
    <>
      <Button variant="danger-outlined" onClick={() => setAsking(true)}>
        Delete project
      </Button>
      {asking && (
        <ConfirmDialog
          danger
          title={`Delete ${project.name}?`}
          confirmLabel="Delete project"
          busy={remove.isPending}
          error={remove.isError ? errorText(remove.error) : null}
          onCancel={() => {
            remove.reset();
            setAsking(false);
          }}
          onConfirm={async () => {
            await remove.mutateAsync();
            notify(`${project.name} deleted`, "leaving");
            void navigate("/projects");
          }}
        >
          Its status page{project.status_public ? ` at ${statusPath(project.slug)}` : " setup"}, its choice of channels and what agents may do in it go with it. Its monitors do not: move or delete them first.
        </ConfirmDialog>
      )}
    </>
  );
}
