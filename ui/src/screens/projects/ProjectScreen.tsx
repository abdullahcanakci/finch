import { useState } from "react";
import { useParams } from "react-router";
import type { ChannelView, Project } from "../../api/types";
import { useAttention, useChannels, useEndDeployment, useMonitors, useStartProjectDeployment, useUpdateProject } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { DeploymentActive, DeploymentStart } from "../../components/DeploymentMode";
import { EmptyState } from "../../components/EmptyState";
import { LoadError } from "../../components/QueryState";
import { CardList, CheckRow, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { Segmented } from "../../components/Segmented";
import { SkeletonRows } from "../../components/Spinner";
import { StatusChip } from "../../components/StatusChip";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { capital, time } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { channelText } from "../../lib/labels";
import { PageHeader } from "../../shell/PageHeader";
import { AttentionGroups, ofProject } from "../dashboard/AttentionGroups";
import { WithProject } from "./WithProject";
import { countText, statusPath, summaryOf } from "./summary";

export function ProjectScreen() {
  const { id = "" } = useParams();
  return (
    <WithProject key={id} id={id}>
      {(project) => <Detail project={project} />}
    </WithProject>
  );
}

function Detail({ project }: { project: Project }) {
  const now = useNow();
  const attention = useAttention();
  const summary = attention.data && summaryOf(project, attention.data);
  const deploying = project.deploying_until !== null && Date.parse(project.deploying_until) > now ? project.deploying_until : null;
  const state = summary?.worst.label === undefined ? "" : `, ${summary.worst.label}`;
  const add = `/monitors/new?project=${project.id}`;
  return (
    <>
      <PageHeader
        title={project.name}
        subtitle={summary ? `${deploying === null ? "" : `Deploying until ${time(deploying)}. `}${countText(summary.count)}${state}.` : "Loading"}
        back={{ to: "/projects", label: "Projects" }}
        actions={
          <span className="stacked-actions row-actions">
            <ButtonLink to={add}>Add monitor</ButtonLink>
            <ButtonLink variant="filled" to={`/projects/${project.id}/edit`}>
              Edit
            </ButtonLink>
          </span>
        }
      />
      {attention.isError && attention.data && (
        <Banner tone="warning" title="This page is not up to date">
          {errorText(attention.error)}
        </Banner>
      )}
      {!attention.data ? (
        attention.isError ? (
          <LoadError what="The monitors" error={attention.error} retry={() => void attention.refetch()} busy={attention.isFetching} />
        ) : (
          <SkeletonRows label="Loading monitors" />
        )
      ) : summary!.count === 0 ? (
        <Section title="Monitors">
          <EmptyState title="No monitors in this project yet">Add one, or move one here from its own page.</EmptyState>
        </Section>
      ) : (
        <AttentionGroups list={ofProject(attention.data, project.id)} now={now} single />
      )}
      <Deployment project={project} until={deploying} now={now} />
      <Channels project={project} />
      <StatusPageRow project={project} />
    </>
  );
}

function Deployment({ project, until, now }: { project: Project; until: string | null; now: number }) {
  const start = useStartProjectDeployment(project.id);
  const end = useEndDeployment();
  return (
    <Section title="Deployment mode">
      {until === null ? (
        <DeploymentStart start={start}>For the whole project: failures open no incident and send no alert while it lasts.</DeploymentStart>
      ) : (
        <DeploymentActive until={until} now={now} of="the whole project" end={end} target={{ scope: "project" as const, id: project.id }} />
      )}
    </Section>
  );
}

type Mode = "all" | "some" | "none";
const modeOf = (ids: string[] | null): Mode => (ids === null ? "all" : ids.length === 0 ? "none" : "some");
const NOTE: Record<Mode, string> = {
  all: "Every channel, and any you add later.",
  some: "Only these. A channel you add later has to be ticked here.",
  none: "Nobody is told when something in this project goes wrong.",
};

const target = (channel: ChannelView): string => (typeof channel.config.to === "string" ? channel.config.to : "Every device that has it on");

/** Which channels tell of this project. This is the only place where that is chosen: not per monitor, nor per rule. */
function Channels({ project }: { project: Project }) {
  const channels = useChannels();
  const update = useUpdateProject(project.id);
  const notify = useToast();
  const saved = project.channel_ids ?? null;
  const [draft, setDraft] = useState<{ mode: Mode; ids: string[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { mode, ids } = draft ?? { mode: modeOf(saved), ids: saved ?? [] };

  const set = (next: { mode: Mode; ids: string[] }) => {
    setDraft(next);
    setProblem(null);
  };
  const save = () => {
    if (mode === "some" && ids.length === 0) return setProblem("Tick at least one channel, or choose None");
    update.mutate({ channel_ids: mode === "all" ? null : mode === "none" ? [] : ids }, {
      onSuccess: () => {
        setDraft(null);
        notify("Channels saved");
      },
      onError: (error) => setProblem(errorText(error)),
    });
  };

  return (
    <Section title="Alerts for this project">
      {channels.isError && !channels.data ? (
        <LoadError what="The channels" error={channels.error} retry={() => void channels.refetch()} busy={channels.isFetching} />
      ) : !channels.data ? (
        <SkeletonRows rows={1} label="Loading channels" />
      ) : channels.data.channels.length === 0 ? (
        <EmptyState title="No alert channel yet" action={<ButtonLink small to="/alerts">Set one up in Alerts</ButtonLink>}>
          Until there is one, nobody is told of anything.
        </EmptyState>
      ) : (
        <>
          <Segmented
            label="Channels this project uses"
            options={[
              { value: "all", label: "All channels" },
              { value: "some", label: "Chosen" },
              { value: "none", label: "None" },
            ]}
            value={mode}
            onChange={(next) => set({ mode: next, ids })}
          />
          <p className="section-note">{NOTE[mode]}</p>
          {mode === "some" && (
            <div className="card-gap">
              <CardList label="Channels">
                {channels.data.channels.map((channel) => (
                  <CheckRow
                    key={channel.id}
                    name={capital(channelText(channel.kind))}
                    detail={target(channel)}
                    end={!channel.available ? <span className="muted">Not set up</span> : channel.enabled ? undefined : <span className="muted">Off</span>}
                    checked={ids.includes(channel.id)}
                    onChange={(checked) => set({ mode, ids: checked ? [...ids, channel.id] : ids.filter((id) => id !== channel.id) })}
                  />
                ))}
              </CardList>
            </div>
          )}
          {draft !== null && (
            <div className="card-foot">
              <Button small onClick={save} busy={update.isPending}>
                Save channels
              </Button>
              <Button small variant="text" onClick={() => { setDraft(null); setProblem(null); }}>
                Cancel
              </Button>
              {problem !== null && (
                <p className="field-error" role="alert">
                  {problem}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </Section>
  );
}

function StatusPageRow({ project }: { project: Project }) {
  const monitors = useMonitors(project.id);
  const shown = monitors.data?.filter((monitor) => monitor.is_public).length;
  return (
    <Section title="Status page">
      <CardList>
        <Row
          to={`/projects/${project.id}/status`}
          lead={<StatusChip status={project.status_public ? "public" : "private"} />}
          name={project.status_title ?? project.name}
          detail={statusPath(project.slug)}
          value="Set up"
          label={shown === undefined ? "" : `${shown} of ${monitors.data!.length} shown`}
        />
      </CardList>
    </Section>
  );
}
