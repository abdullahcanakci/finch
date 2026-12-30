import { type FormEvent, useState } from "react";
import { useParams } from "react-router";
import { api } from "../../api/client";
import type { Incident, Monitor, Project, PublicState, StatusPage, StatusStage, UpdateProjectRequest } from "../../api/types";
import { useIncidents, useMonitors, usePostStatusUpdate, useSaveStatusPage, useStatusPage, useStatusUpdates } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { CopyButton } from "../../components/CopyButton";
import { EmptyState } from "../../components/EmptyState";
import { Checkbox, SelectField, TextArea, TextField } from "../../components/Field";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { type Status, StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { DAY, dateTime, percent } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { errorsOf, useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";
import { statusUrl } from "./summary";
import { WithProject } from "./WithProject";

export function StatusSetup() {
  const { id = "" } = useParams();
  return (
    <WithProject key={id} id={id}>
      {(project) => <Loaded project={project} />}
    </WithProject>
  );
}

function Loaded({ project }: { project: Project }) {
  const monitors = useMonitors(project.id);
  return (
    <>
      <PageHeader title="Status page" subtitle={`What visitors see for ${project.name}.`} back={{ to: `/projects/${project.id}`, label: project.name }} />
      {monitors.data ? (
        <>
          <Setup project={project} monitors={monitors.data} />
          {!project.status_public && <Preview project={project} />}
          <IncidentText project={project} monitors={monitors.data} />
        </>
      ) : monitors.isError ? (
        <LoadError what="The monitors" error={monitors.error} retry={() => void monitors.refetch()} busy={monitors.isFetching} />
      ) : (
        <SkeletonRows rows={4} label="Loading the monitors" />
      )}
    </>
  );
}

interface Shown {
  is_public: boolean;
  public_name: string;
}
interface PageDraft {
  status_public?: boolean;
  status_title?: string;
  status_intro?: string;
}

const shownOf = (monitor: Monitor): Shown => ({ is_public: monitor.is_public, public_name: monitor.public_name ?? "" });
const nameField = (id: string) => `name:${id}`;

const ABOUT: [RegExp, string][] = [
  [/^The status page title\b/, "status_title"],
  [/^The status page intro\b/, "status_intro"],
];

/** The drafts hold only what was touched, so what somebody else changes meanwhile shows, and is not undone. */
function Setup({ project, monitors }: { project: Project; monitors: Monitor[] }) {
  const [page, setPage] = useState<PageDraft>({});
  const [shown, setShown] = useState<Record<string, Shown>>({});
  const { errors, show, clear, formRef } = useFormErrors<string>();
  const save = useSaveStatusPage();
  const notify = useToast();

  const isPublic = page.status_public ?? project.status_public;
  const title = page.status_title ?? project.status_title ?? "";
  const intro = page.status_intro ?? project.status_intro ?? "";
  const rows = monitors.map((monitor) => ({ monitor, now: shown[monitor.id] ?? shownOf(monitor) }));
  const count = rows.filter(({ now }) => now.is_public).length;
  const url = statusUrl(project.slug);

  const changes: UpdateProjectRequest = {
    ...(isPublic === project.status_public ? {} : { status_public: isPublic }),
    ...(title.trim() === (project.status_title ?? "") ? {} : { status_title: title.trim() || null }),
    ...(intro.trim() === (project.status_intro ?? "") ? {} : { status_intro: intro.trim() || null }),
  };
  const changed = rows.filter(({ monitor, now }) => now.is_public !== monitor.is_public || now.public_name.trim() !== (monitor.public_name ?? ""));
  const dirty = Object.keys(changes).length + changed.length > 0;

  const set = (monitor: Monitor, change: Partial<Shown>) => {
    setShown((all) => ({ ...all, [monitor.id]: { ...(all[monitor.id] ?? shownOf(monitor)), ...change } }));
    clear([nameField(monitor.id)]);
  };
  const setText = (change: PageDraft) => {
    setPage((now) => ({ ...now, ...change }));
    clear(Object.keys(change));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const unnamed = rows.filter(({ now }) => now.is_public && !now.public_name.trim());
    show(Object.fromEntries(unnamed.map(({ monitor }) => [nameField(monitor.id), "The name visitors see. Its own is never shown"])));
    if (unnamed.length > 0) return save.reset();
    save.mutate(
      async () => {
        const project_ = () => (Object.keys(changes).length > 0 ? api.updateProject(project.id, changes) : undefined);
        // A page that goes public does so last, with everything on it right; one that is hidden goes first.
        const first = changes.status_public === false;
        if (first) await project_();
        for (const { monitor, now } of changed) await api.updateMonitor(monitor.id, { is_public: now.is_public, public_name: now.public_name.trim() || null });
        if (!first) await project_();
      },
      {
        onSuccess: () => {
          setPage({});
          setShown({});
          notify("Status page saved");
        },
        onError: (error) => show(errorsOf(error, ABOUT) ?? {}),
      },
    );
  };

  return (
    <form ref={formRef} className="form" onSubmit={submit} noValidate>
      <Section title="Page">
        <div className="card">
          <div className="fact-row address-row">
            <div>
              <p className="strong">{project.status_public ? "Public at" : "Not public. It would be at"}</p>
              <p className="mono muted">{url}</p>
            </div>
            <div className="row-actions">
              <CopyButton text={url} what="Address" />
              {project.status_public && (
                <a className="btn btn-outlined btn-small" href={url} target="_blank" rel="noopener noreferrer">
                  Open
                </a>
              )}
            </div>
          </div>
          <div className="card-pad form-card">
            <Checkbox label="Anyone with the address can see this page" checked={isPublic} onChange={(event) => setText({ status_public: event.target.checked })} />
            <TextField label="Page title" placeholder={project.name} hint={`Optional. Without one, the project's name: ${project.name}`} value={title} onChange={(event) => setText({ status_title: event.target.value })} error={errors.status_title} />
            <TextArea label="Intro" hint="Optional. A line or two under the title" rows={2} value={intro} onChange={(event) => setText({ status_intro: event.target.value })} error={errors.status_intro} />
          </div>
        </div>
      </Section>
      <Section title={`Shown on the page, ${count} of ${monitors.length}`}>
        {monitors.length === 0 ? (
          <EmptyState title="No monitors in this project yet" action={<ButtonLink small to={`/monitors/new?project=${project.id}`}>Add monitor</ButtonLink>} />
        ) : (
          <ul className="card card-list">
            {rows.map(({ monitor, now }) => {
              const error = errors[nameField(monitor.id)];
              const id = `show-${monitor.id}`;
              return (
                <li key={monitor.id}>
                  <div className="publish-row">
                    <label>
                      <input type="checkbox" aria-label={`Show ${monitor.name}`} checked={now.is_public} onChange={(event) => set(monitor, { is_public: event.target.checked })} />
                      <span>{monitor.name}</span>
                    </label>
                    <input
                      className="control"
                      type="text"
                      aria-label={`Public name for ${monitor.name}`}
                      placeholder={now.is_public ? "Name visitors see" : "Not shown"}
                      disabled={!now.is_public}
                      value={now.public_name}
                      onChange={(event) => set(monitor, { public_name: event.target.value })}
                      aria-invalid={error !== undefined || undefined}
                      aria-describedby={error === undefined ? undefined : `${id}-error`}
                    />
                    {error !== undefined && (
                      <p id={`${id}-error`} className="field-error">
                        {error}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="section-note">
          Visitors see these names in alphabetical order, whether each is up (or in maintenance, when paused), its last 90 days, its incidents of the last 14 days, and what you write about
          them. They do not see addresses, error messages, the monitors' own names, or anything not ticked here. A change, hiding the page
          included, can take 30 seconds to reach them.
        </p>
      </Section>
      {isPublic && count === 0 && <Banner tone="info">The page is public but shows no monitor yet.</Banner>}
      {save.isError && errorsOf(save.error, ABOUT) === null && (
        <Banner title="Not everything was saved">{errorText(save.error)}. What was not saved is still in this form.</Banner>
      )}
      <div className="form-actions">
        <div>
          <Button type="submit" variant="filled" busy={save.isPending} disabled={!dirty}>
            Save changes
          </Button>
        </div>
      </div>
    </form>
  );
}

/** In the public page's words (src/public/status-words.ts). */
const PUBLIC_STATE: Record<PublicState, { status: Status; label: string }> = {
  operational: { status: "up", label: "Operational" },
  degraded: { status: "late", label: "Degraded" },
  down: { status: "down", label: "Down" },
  maintenance: { status: "paused", label: "Maintenance" },
  no_data: { status: "pending", label: "No data" },
};

function incidentsText({ incidents, more_incidents }: StatusPage): string {
  if (incidents.length === 0) return "No incidents on the page";
  const open = incidents.filter(({ status }) => status === "open").length;
  return `${incidents.length} ${incidents.length === 1 ? "incident" : "incidents"} on the page${open === 0 ? "" : `, ${open} open`}${more_incidents === 0 ? "" : `, ${more_incidents} more not listed`}`;
}

/** What visitors would get, as last saved. Once the page is public there is "Open" instead. */
function Preview({ project }: { project: Project }) {
  const preview = useStatusPage(project.id);
  const page = preview.data;
  return (
    <Section title="Preview, as saved">
      {page ? (
        <>
          <div className="card card-pad">
            <p className="strong">{page.title}</p>
            {page.intro !== null && <p className="muted pre">{page.intro}</p>}
            <p>{page.services.length === 0 ? "No monitor is shown yet" : page.label}</p>
            <p className="muted small">{incidentsText(page)}</p>
          </div>
          {page.services.length > 0 && (
            <div className="card-gap">
              <CardList label="Services visitors would see">
                {page.services.map(({ name, state, uptime_90d }, index) => (
                  <Row
                    key={index}
                    lead={<StatusChip {...PUBLIC_STATE[state]} />}
                    name={name}
                    detail={PUBLIC_STATE[state].label}
                    prose
                    value={uptime_90d === null ? undefined : percent(uptime_90d)}
                    label={uptime_90d === null ? undefined : "90 days"}
                  />
                ))}
              </CardList>
            </div>
          )}
        </>
      ) : preview.isError ? (
        <LoadError what="The preview" error={preview.error} retry={() => void preview.refetch()} busy={preview.isFetching} />
      ) : (
        <SkeletonRows rows={2} label="Loading the preview" />
      )}
    </Section>
  );
}

const STAGES: Record<StatusStage, string> = { investigating: "Investigating", identified: "Identified", monitoring: "Monitoring", resolved: "Resolved" };

/** As long as the page shows a closed one (src/services/status-page.ts). */
const RECENT = 14 * DAY;

function IncidentText({ project, monitors }: { project: Project; monitors: Monitor[] }) {
  const incidents = useIncidents(project.id);
  const now = useNow();
  const [picked, setPicked] = useState<string | null>(null);
  const monitorOf = ({ monitor_id }: Incident) => monitors.find((monitor) => monitor.id === monitor_id);
  // Open ones of monitors on the page first, then other open ones, then those that are over.
  const order = (one: Incident) => (one.closed_at !== null ? 2 : monitorOf(one)?.is_public ? 0 : 1);
  const recent = (incidents.data ?? [])
    .filter((incident) => incident.closed_at === null || now - Date.parse(incident.closed_at) < RECENT)
    .sort((a, b) => order(a) - order(b));
  const incident = recent.find(({ id }) => id === picked) ?? recent[0];
  const describe = (one: Incident) =>
    `${monitorOf(one)?.name ?? "A monitor"}, ${one.closed_at === null ? `since ${dateTime(one.opened_at, now)}` : `ended ${dateTime(one.closed_at, now)}`}`;
  return (
    <Section title="Incident on the page">
      {incidents.isError && !incidents.data ? (
        <LoadError what="The incidents" error={incidents.error} retry={() => void incidents.refetch()} busy={incidents.isFetching} />
      ) : !incidents.data ? (
        <SkeletonRows rows={1} label="Loading incidents" />
      ) : incident === undefined ? (
        <EmptyState title="No incident in the last 14 days">When there is one, you can tell visitors about it here.</EmptyState>
      ) : (
        <div className="card card-pad form-card">
          <SelectField label="Incident" value={incident.id} onChange={(event) => setPicked(event.target.value)}>
            {recent.map((one) => (
              <option key={one.id} value={one.id}>
                {describe(one)}
              </option>
            ))}
          </SelectField>
          {monitorOf(incident)?.is_public === false && <Banner tone="info">This monitor is not shown on the page, so neither is what you write here.</Banner>}
          <Updates key={incident.id} incident={incident} now={now} />
        </div>
      )}
      <p className="section-note">The page shows by itself that a monitor is down. The words are yours.</p>
    </Section>
  );
}

function Updates({ incident, now }: { incident: Incident; now: number }) {
  const updates = useStatusUpdates(incident.id);
  const post = usePostStatusUpdate(incident.id);
  const notify = useToast();
  const [stage, setStage] = useState<StatusStage>(incident.closed_at === null ? "investigating" : "resolved");
  const [body, setBody] = useState("");
  const { errors, show, clear, formRef } = useFormErrors<"body">();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (post.isPending) return;
    if (!body.trim()) return show({ body: "Write what visitors should know" });
    post.mutate({ stage, body: body.trim() }, {
      onSuccess: () => {
        setBody("");
        notify("Update posted");
      },
      onError: (error) => show({ body: errorText(error) }),
    });
  };
  return (
    <>
      {updates.isError && <LoadError what="Earlier updates" error={updates.error} retry={() => void updates.refetch()} busy={updates.isFetching} />}
      {updates.data && updates.data.length > 0 && (
        <ul className="updates" aria-label="Posted updates">
          {updates.data.map((update) => (
            <li key={update.id}>
              <p>
                <strong>{STAGES[update.stage]}.</strong> {update.body}
              </p>
              <p className="muted small">
                <Time at={update.created_at}>{dateTime(update.created_at, now)}</Time>
                {update.author.kind === "agent" && `, by ${update.author.name}`}
              </p>
            </li>
          ))}
        </ul>
      )}
      <form ref={formRef} className="form-card" onSubmit={submit} noValidate>
        <TextArea
          label="Next update"
          placeholder="What visitors should know"
          value={body}
          onChange={(event) => {
            setBody(event.target.value);
            clear(["body"]);
          }}
          error={errors.body}
        />
        <div className="post-row">
          <SelectField label="Stage" value={stage} onChange={(event) => setStage(event.target.value as StatusStage)}>
            {Object.entries(STAGES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
          <Button type="submit" busy={post.isPending}>
            Post update
          </Button>
        </div>
      </form>
    </>
  );
}
