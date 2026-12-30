import { type FormEvent, useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { MonitorDetail } from "../../api/types";
import { ApiRequestError } from "../../api/client";
import { useDeleteMonitor, useMonitor, useProjects, useRotateIngest, useUpdateMonitor } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CopyButton } from "../../components/CopyButton";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { TYPE_LABEL } from "../../lib/labels";
import { useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";
import { changesOf, type Field, formOf, type FormState, restarts, serverErrors, validate } from "./form";
import { MonitorFields } from "./MonitorFields";
import { MonitorMissing } from "./MonitorScreen";

export function EditMonitor() {
  const { id = "" } = useParams();
  return <Loaded key={id} id={id} />;
}

function Loaded({ id }: { id: string }) {
  // Not refreshed on a timer: the form is a copy, and only "Load the latest" replaces it.
  const monitor = useMonitor(id, { live: false });
  const [round, setRound] = useState(0);
  if (monitor.data) {
    const reload = async () => {
      const latest = await monitor.refetch();
      if (latest.isSuccess) setRound((count) => count + 1);
    };
    return <EditForm key={round} monitor={monitor.data} reload={reload} />;
  }
  if (monitor.isError) return <MonitorMissing error={monitor.error} retry={() => void monitor.refetch()} busy={monitor.isFetching} />;
  return (
    <>
      <PageHeader title="Edit monitor" subtitle="Loading" back={{ to: `/monitors/${id}`, label: "Monitor" }} />
      <SkeletonRows rows={4} label="Loading the monitor" />
    </>
  );
}

function EditForm({ monitor, reload }: { monitor: MonitorDetail; reload: () => Promise<void> }) {
  const navigate = useNavigate();
  const notify = useToast();
  const projects = useProjects();
  const update = useUpdateMonitor(monitor.id);
  const [before] = useState(() => formOf(monitor));
  const [form, setForm] = useState(before);
  const { errors, show, clear, formRef } = useFormErrors<Field>();
  const back = `/monitors/${monitor.id}`;

  const set = (change: Partial<FormState>) => {
    setForm((now) => ({ ...now, ...change }));
    clear(Object.keys(change));
  };
  const changes = changesOf(before, form);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    const found = validate(form);
    show(found);
    if (Object.keys(found).length > 0) return update.reset();
    if (Object.keys(changes).length === 0) return void navigate(back);
    update.mutate(changes, {
      onSuccess: () => {
        notify("Changes saved", "leaving");
        void navigate(back);
      },
      onError: (error) => {
        const about = serverErrors(error, monitor.type);
        if (about) show(about);
      },
    });
  };
  const conflict = update.error instanceof ApiRequestError && update.error.status === 409;

  return (
    <>
      <PageHeader title={`Edit ${monitor.name}`} subtitle={`${TYPE_LABEL[monitor.type]} monitor. The type cannot be changed.`} back={{ to: back, label: monitor.name }} />
      <form ref={formRef} className="form" onSubmit={submit} noValidate>
        <MonitorFields form={form} set={set} errors={errors} projects={projects.data}>
          {monitor.type === "callback" && monitor.ingest_path !== null && <PingUrlSection id={monitor.id} path={monitor.ingest_path} />}
        </MonitorFields>
        {restarts(changes, monitor.type) && (
          <Banner tone="info">Saving starts this monitor afresh, as it will watch something else. An open incident is closed.</Banner>
        )}
        {update.isError && serverErrors(update.error, monitor.type) === null && (
          <Banner
            title={conflict ? "Somebody else changed this monitor" : "The changes were not saved"}
            actions={
              conflict && (
                <Button small onClick={() => void reload()}>
                  Load the latest
                </Button>
              )
            }
          >
            {errorText(update.error)}
            {conflict && ". Nothing of yours was saved. Loading the latest replaces what is in this form."}
          </Banner>
        )}
        <div className="form-actions">
          <div>
            <Button type="submit" variant="filled" busy={update.isPending}>
              Save changes
            </Button>
            <ButtonLink variant="text" to={back}>
              Cancel
            </ButtonLink>
          </div>
          <DeleteButton monitor={monitor} />
        </div>
        <p className="muted small form-note">Deleting also removes its check history and takes it off the status page.</p>
      </form>
    </>
  );
}

const HISTORY = {
  http: "Its checks, response times and incidents",
  callback: "Its ping URL stops counting, and its pings and incidents",
  certificate: "What is known of its certificate, and its alerts,",
};

function DeleteButton({ monitor }: { monitor: MonitorDetail }) {
  const [asking, setAsking] = useState(false);
  const remove = useDeleteMonitor(monitor.id);
  const navigate = useNavigate();
  const notify = useToast();
  return (
    <>
      <Button variant="danger-outlined" onClick={() => setAsking(true)}>
        Delete monitor
      </Button>
      {asking && (
        <ConfirmDialog
          danger
          title={`Delete ${monitor.name}?`}
          confirmLabel="Delete monitor"
          busy={remove.isPending}
          error={remove.isError ? errorText(remove.error) : null}
          onCancel={() => setAsking(false)}
          onConfirm={async () => {
            await remove.mutateAsync();
            notify(`${monitor.name} deleted`, "leaving");
            void navigate("/");
          }}
        >
          {HISTORY[monitor.type]} are removed for good{monitor.is_public ? ", and it leaves the status page" : ""}. To stop it for a while, pause it instead.
        </ConfirmDialog>
      )}
    </>
  );
}

function PingUrlSection({ id, path }: { id: string; path: string }) {
  const [asking, setAsking] = useState(false);
  const rotate = useRotateIngest(id);
  const notify = useToast();
  const url = window.location.origin + path;
  return (
    <Section title="Ping URL">
      <div className="card">
        <div className="fact-row ping-url-row">
          <div>
            <p className="mono ping-url">{url}</p>
            <p className="muted small">A new URL stops the old one from counting. Update the job right after you switch.</p>
          </div>
          <div className="row-actions">
            <CopyButton text={url} what="Ping URL" />
            <Button small onClick={() => setAsking(true)}>
              New URL
            </Button>
          </div>
        </div>
      </div>
      {asking && (
        <ConfirmDialog
          title="Make a new ping URL?"
          confirmLabel="Make a new URL"
          busy={rotate.isPending}
          error={rotate.isError ? errorText(rotate.error) : null}
          onCancel={() => setAsking(false)}
          onConfirm={async () => {
            await rotate.mutateAsync();
            setAsking(false);
            notify("New ping URL made. Update the job");
          }}
        >
          The old one stops counting at once, though it goes on answering 200. Until the job calls the new one, the monitor will go late.
        </ConfirmDialog>
      )}
    </Section>
  );
}
