import { type FormEvent, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import type { MonitorType, Project } from "../../api/types";
import { useCreateMonitor, useProjects } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { LoadError } from "../../components/QueryState";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { TYPE_BLURB, TYPE_LABEL } from "../../lib/labels";
import { useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";
import { emptyForm, type Field, type FormState, requestOf, serverErrors, validate } from "./form";
import { MonitorFields } from "./MonitorFields";

const isType = (value: string | null): value is MonitorType => value !== null && value in TYPE_LABEL;

/** The oldest is the default one (src/services/projects.ts). */
const defaultProject = (projects: Project[]) => projects.reduce<Project | undefined>((oldest, each) => (oldest && oldest.created_at <= each.created_at ? oldest : each), undefined);

/** `?type=` and `?project=` choose what it starts with. */
export function NewMonitor() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const notify = useToast();
  const projects = useProjects();
  const create = useCreateMonitor();
  const asked = params.get("type");
  const type = isType(asked) ? asked : "http";
  const [state, setState] = useState(() => emptyForm(type, ""));
  const { errors, show, clear, formRef } = useFormErrors<Field>();

  const wanted = projects.data?.find((project) => project.id === params.get("project")) ?? defaultProject(projects.data ?? []);
  const form: FormState = { ...state, type, project_id: state.project_id || (wanted?.id ?? "") };

  const set = (change: Partial<FormState>) => {
    setState((now) => ({ ...now, ...change }));
    clear(Object.keys(change));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const found = validate(form);
    show(found);
    if (Object.keys(found).length > 0) return create.reset();
    create.mutate(requestOf(form), {
      onSuccess: (monitor) => {
        notify("Monitor created", "leaving");
        void navigate(`/monitors/${monitor.id}`);
      },
      onError: (error) => {
        const about = serverErrors(error, type);
        if (about) show(about);
      },
    });
  };

  return (
    <>
      <PageHeader title="New monitor" subtitle={TYPE_BLURB[type]} back={{ to: "/", label: "Monitors" }} />
      {projects.isError && !projects.data && <LoadError what="The projects" error={projects.error} retry={() => void projects.refetch()} busy={projects.isFetching} />}
      <form ref={formRef} className="form" onSubmit={submit} noValidate>
        <MonitorFields
          form={form}
          set={set}
          errors={errors}
          projects={projects.data}
          onType={(next) => {
            show({});
            create.reset();
            setParams((now) => ({ ...Object.fromEntries(now), type: next }), { replace: true });
          }}
        />
        {type === "callback" && <p className="muted small form-note">Finch gives you the URL to ping once the monitor is created.</p>}
        {create.isError && serverErrors(create.error, type) === null && <Banner title="The monitor was not created">{errorText(create.error)}</Banner>}
        <div className="form-actions">
          <div>
            <Button type="submit" variant="filled" busy={create.isPending}>
              Create monitor
            </Button>
            <ButtonLink variant="text" to="/">
              Cancel
            </ButtonLink>
          </div>
        </div>
      </form>
    </>
  );
}
