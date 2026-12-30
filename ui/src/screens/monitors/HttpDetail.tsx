import { useState } from "react";
import type { Check, HttpMonitor, MonitorDetail } from "../../api/types";
import { useHistory } from "../../api/hooks";
import { EmptyState } from "../../components/EmptyState";
import { type Fact, FactStrip } from "../../components/FactStrip";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { More, Section } from "../../components/Section";
import { Segmented } from "../../components/Segmented";
import { StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { longSpan, millis, percent, relative, span, when } from "../../lib/format";
import { resultText } from "../../lib/labels";
import { CheckNowButton } from "./CheckNowButton";
import { DeploymentSection, DeploymentStarter } from "./DeploymentSection";
import { daysLeft, unreadableDetail, validity } from "./describe";
import { PastIncidents } from "./Incidents";
import { NowSection } from "./NowSection";
import { ResponseChart } from "./ResponseChart";

const WINDOWS = [
  { value: 1, label: "1 h", words: "last hour" },
  { value: 6, label: "6 h", words: "last 6 hours" },
  { value: 24, label: "24 h", words: "last 24 hours" },
  { value: 168, label: "7 d", words: "last 7 days" },
];
const CHECKS_SHOWN = 10;

export function HttpDetail({ monitor, now }: { monitor: MonitorDetail & HttpMonitor; now: number }) {
  const [hours, setHours] = useState(6);
  const history = useHistory(monitor.id, hours);
  const words = WINDOWS.find(({ value }) => value === hours)!.words;
  const median = history.data?.median_ms ?? null;
  const checks = (some: Check[]) => some.map((check) => <CheckRow key={check.checked_at} check={check} now={now} />);
  return (
    <>
      <NowSection monitor={monitor} now={now} />
      <Section title="Response time" action={<Segmented label="Window" options={WINDOWS} value={hours} onChange={setHours} small />}>
        {history.data ? (
          <ResponseChart history={history.data} words={words} />
        ) : history.isError ? (
          <LoadError what="The response times" error={history.error} retry={() => void history.refetch()} busy={history.isFetching} />
        ) : (
          <div className="card chart" role="status">
            <div className="chart-readout" />
            <div className="chart-empty">Loading response times</div>
          </div>
        )}
        <div className="card-gap">
          <FactStrip
            facts={[
              { value: monitor.uptime_30d === null ? null : percent(monitor.uptime_30d), label: "uptime, 30 days" },
              { value: median === null ? null : millis(median), label: `median, ${words}` },
              certificateFact(monitor, now),
            ]}
          />
        </div>
      </Section>
      {monitor.watch_certificate && <CertificateRow monitor={monitor} now={now} />}
      <DeploymentSection monitor={monitor} now={now} />
      <Section title="Recent checks" action={monitor.state === "paused" ? undefined : <CheckNowButton id={monitor.id} />}>
        {monitor.checks.length === 0 ? (
          <EmptyState title="No checks yet">{monitor.state === "paused" ? "It is paused." : "The first one runs within a minute."}</EmptyState>
        ) : (
          <CardList>{checks(monitor.checks.slice(0, CHECKS_SHOWN))}</CardList>
        )}
        {monitor.checks.length > CHECKS_SHOWN && (
          <More label={`${monitor.checks.length - CHECKS_SHOWN} earlier`}>
            <CardList label="Earlier checks">{checks(monitor.checks.slice(CHECKS_SHOWN))}</CardList>
          </More>
        )}
      </Section>
      <PastIncidents incidents={monitor.incidents} word="Down" now={now} />
      <DeploymentStarter monitor={monitor} />
    </>
  );
}

function CheckRow({ check, now }: { check: Check; now: number }) {
  const notes = [check.ok ? "Passed" : "Failed", check.colo && `from ${check.colo}`, check.deploying && "while deploying"].filter(Boolean);
  return (
    <Row
      lead={<Time at={check.checked_at}>{when(check.checked_at, now)}</Time>}
      leadText
      name={resultText(check)}
      detail={notes.join(" · ")}
      value={check.duration_ms === null ? "–" : millis(check.duration_ms)}
    />
  );
}

function certificateFact({ watch_certificate, certificate }: HttpMonitor, now: number): Fact {
  if (!watch_certificate) return { value: null, label: "certificate, not watched" };
  if (certificate === null) return { value: null, label: "certificate, not checked yet" };
  if (certificate.state === "cloudflare") return { value: "Cloudflare", label: "certificate" };
  if (certificate.expires_at === null) return { value: "Unknown", label: "certificate, unreadable" };
  const left = daysLeft(certificate.expires_at, now);
  return left < 0 ? { value: "Expired", label: "certificate" } : { value: span(Date.parse(certificate.expires_at) - now), label: "certificate left" };
}

function CertificateRow({ monitor: { certificate }, now }: { monitor: HttpMonitor; now: number }) {
  return (
    <Section title="Certificate">
      <CardList>
        {certificate === null ? (
          <Row lead={<StatusChip status="pending" />} name="Not checked yet" detail="Finch looks at it within the hour, then once a day" prose />
        ) : certificate.state === "cloudflare" ? (
          <Row lead={<StatusChip status="cloudflare" />} name="Cloudflare certificate" detail="Renewed by Cloudflare, nothing to watch" prose />
        ) : certificate.expires_at === null ? (
          <Row lead={<StatusChip status="unreadable" />} name="Could not be read" detail={unreadableDetail(certificate)} prose value={<Time at={certificate.checked_at}>{when(certificate.checked_at, now)}</Time>} label="last tried" />
        ) : (
          <Row
            lead={<StatusChip status={certificate.state} />}
            name={validity(certificate)}
            detail={certificate.state === "unreadable" ? `Not readable for now: ${unreadableDetail(certificate)}` : `Checked ${longSpan(now - Date.parse(certificate.checked_at))} ago${certificate.issuer ? ` · ${certificate.issuer}` : ""}`}
            value={<Time at={certificate.expires_at}>{relative(certificate.expires_at, now)}</Time>}
            label={Date.parse(certificate.expires_at) <= now ? "expired" : "expires"}
          />
        )}
      </CardList>
    </Section>
  );
}
