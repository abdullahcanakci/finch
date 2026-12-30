import { useSearchParams } from "react-router";
import type { Attention, AttentionItem, MonitorType } from "../../api/types";
import { useAttention } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { NewLink } from "../../components/Button";
import { ProjectPills } from "../../components/ProjectPills";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { secondsAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { TYPE_BLURB, TYPE_LABEL } from "../../lib/labels";
import { PageHeader } from "../../shell/PageHeader";
import { allItems, AttentionGroups, ofProject } from "./AttentionGroups";

/** The projects that have monitors, by name. */
function projectsIn(list: Attention): AttentionItem["project"][] {
  const byId = new Map(allItems(list).map((item) => [item.project.id, item.project]));
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** On its own, so that only this line is drawn again each second. */
function Freshness({ list }: { list: Attention }) {
  const now = useNow(1000);
  return <>{list.last_checked_at === null ? `Updated ${secondsAgo(list.generated_at, now)}` : `Checked ${secondsAgo(list.last_checked_at, now)}`}</>;
}

/** Everything Finch watches, in the order it deserves attention. One request; the filter is applied here. */
export function Dashboard() {
  const attention = useAttention();
  const [params, setParams] = useSearchParams();
  const now = useNow();
  const list = attention.data;

  if (!list) {
    return (
      <>
        <PageHeader title="Monitors" subtitle={attention.isError ? undefined : "Loading"} />
        {attention.isError ? (
          <LoadError what="The monitors" error={attention.error} retry={() => void attention.refetch()} busy={attention.isFetching} />
        ) : (
          <SkeletonRows rows={5} label="Loading monitors" />
        )}
      </>
    );
  }
  if (allItems(list).length === 0) return <FirstRun />;

  const projects = projectsIn(list);
  // One from an old link, or whose last monitor is gone, filters nothing.
  const project = projects.find(({ id }) => id === params.get("project"))?.id ?? null;

  return (
    <>
      <PageHeader
        title="Monitors"
        subtitle={<Freshness list={list} />}
        actions={<NewLink to={project === null ? "/monitors/new" : `/monitors/new?project=${project}`}>New monitor</NewLink>}
      />
      {projects.length > 1 && (
        <ProjectPills projects={projects} value={project} onChange={(id) => setParams(id === null ? {} : { project: id }, { replace: true })} />
      )}
      {attention.isError && (
        <Banner tone="warning" title="This page is not up to date">
          {errorText(attention.error)}
        </Banner>
      )}
      <AttentionGroups list={project === null ? list : ofProject(list, project)} now={now} />
    </>
  );
}

function FirstRun() {
  return (
    <>
      <PageHeader title="No monitors yet" subtitle="Pick the first thing Finch should watch." />
      <Section title="Add a monitor">
        <CardList>
          {(Object.keys(TYPE_LABEL) as MonitorType[]).map((type) => (
            <Row key={type} to={`/monitors/new?type=${type}`} name={TYPE_LABEL[type]} detail={TYPE_BLURB[type]} prose value="Add" />
          ))}
        </CardList>
      </Section>
    </>
  );
}
