import type { CallbackMonitor, MonitorDetail } from "../../api/types";
import { CopyButton } from "../../components/CopyButton";
import { EmptyState } from "../../components/EmptyState";
import { FactStrip } from "../../components/FactStrip";
import { CardList, Row } from "../../components/Row";
import { More, Section } from "../../components/Section";
import { Time } from "../../components/Time";
import { roundedSpan, shortDate, shortDuration, time } from "../../lib/format";
import { DeploymentSection, DeploymentStarter } from "./DeploymentSection";
import { PastIncidents } from "./Incidents";
import { NowSection } from "./NowSection";

const SHOWN = 10;

interface PingEvent {
  at: string;
  /** `missed`: when Finch gave up waiting. `late`: the ping that came after that. */
  kind: "received" | "late" | "missed";
  /** Milliseconds since the ping before, when that is known. */
  gap: number | null;
}

/** Pings and the times one was missed, newest first. An incident is closed by the ping that came after all. */
export function pingEvents({ pings, incidents }: Pick<MonitorDetail, "pings" | "incidents">): PingEvent[] {
  const recoveries = incidents.filter((incident) => incident.close_reason === "recovered").map((incident) => Date.parse(incident.closed_at!));
  const events: PingEvent[] = pings.map((at, index) => ({
    at,
    kind: recoveries.some((recovery) => Math.abs(recovery - Date.parse(at)) < 1000) ? "late" : "received",
    gap: index + 1 < pings.length ? Date.parse(at) - Date.parse(pings[index + 1]!) : null,
  }));
  // Only as far back as the pings go: before that, there may have been some.
  const oldest = pings[pings.length - 1] ?? "";
  for (const { opened_at } of incidents) if (opened_at >= oldest) events.push({ at: opened_at, kind: "missed", gap: null });
  return events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

const WORD = { received: "Received", late: "Received late", missed: "Missed" };

export function CallbackDetail({ monitor, now }: { monitor: MonitorDetail & CallbackMonitor; now: number }) {
  const events = pingEvents(monitor);
  const rows = (some: PingEvent[]) =>
    some.map(({ at, kind, gap }) => (
      <Row
        key={at + kind}
        lead={<Time at={at}>{shortDate(at, now)}</Time>}
        leadText
        name={WORD[kind]}
        detail={kind === "missed" ? "None came, grace included" : gap === null ? "First one on record" : `${roundedSpan(gap)} after the last one`}
        prose
        value={<Time at={at}>{time(at)}</Time>}
      />
    ));
  const counts = monitor.pings_30d;
  return (
    <>
      <NowSection monitor={monitor} now={now} />
      <Section title={monitor.ingest_path === null ? "Schedule" : "Ping URL"}>
        {monitor.ingest_path !== null && <PingUrl path={monitor.ingest_path} />}
        <div className={monitor.ingest_path === null ? undefined : "card-gap"}>
          <FactStrip
            facts={[
              monitor.cron === null
                ? { value: shortDuration(monitor.interval_seconds!), label: "expected every" }
                : { value: monitor.cron, label: "cron schedule, UTC" },
              { value: monitor.grace_seconds === 0 ? "None" : shortDuration(monitor.grace_seconds), label: "grace" },
              { value: counts?.received ?? null, label: counts && counts.missed > 0 ? `pings in 30 days, ${counts.missed} missed` : "pings in 30 days" },
            ]}
          />
        </div>
      </Section>
      <DeploymentSection monitor={monitor} now={now} />
      <Section title="Recent pings">
        {events.length === 0 ? <EmptyState title="No pings yet">Call the ping URL from the job, or once by hand to try it.</EmptyState> : <CardList>{rows(events.slice(0, SHOWN))}</CardList>}
        {events.length > SHOWN && (
          <More label={`${events.length - SHOWN} earlier`}>
            <CardList label="Earlier pings">{rows(events.slice(SHOWN))}</CardList>
          </More>
        )}
      </Section>
      <PastIncidents incidents={monitor.incidents} word="Late" now={now} />
      <DeploymentStarter monitor={monitor} />
    </>
  );
}

function PingUrl({ path }: { path: string }) {
  const url = window.location.origin + path;
  return (
    <div className="card">
      <div className="fact-row">
        <div>
          <p className="mono ping-url">{url}</p>
          <p className="muted small">Call it when the job finishes. GET or POST, no key needed.</p>
        </div>
        <CopyButton text={url} what="Ping URL" />
      </div>
    </div>
  );
}
