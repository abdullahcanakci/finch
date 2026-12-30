import type { AlertLogEntry, Certificate, CertificateMonitor, MonitorDetail } from "../../api/types";
import { useAlertRules, useAlerts } from "../../api/hooks";
import { FactStrip } from "../../components/FactStrip";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { capital, DAY, fullDate, list, longSpan, relative, shortDate, time, when } from "../../lib/format";
import { channelText } from "../../lib/labels";
import { CheckNowButton } from "./CheckNowButton";
import { DeploymentSection } from "./DeploymentSection";
import { lifetimeDays, unreadableDetail } from "./describe";

const days = (count: number) => `${count} ${count === 1 ? "day" : "days"}`;

/** A step longer than half the certificate's life does not apply to it (src/services/rules.ts). */
export function stepsFor(certificate: Certificate, steps: number[]): number[] {
  const { starts_at, expires_at } = certificate;
  if (starts_at === null || expires_at === null) return steps;
  const life = Date.parse(expires_at) - Date.parse(starts_at);
  return steps.filter((step) => step * DAY * 2 <= life);
}

export function CertificateDetail({ monitor, now }: { monitor: MonitorDetail & CertificateMonitor; now: number }) {
  const { certificate } = monitor;
  const rules = useAlertRules();
  const steps = monitor.warning_days ?? rules.data?.certificate_days;
  return (
    <>
      <Section title="Now" action={monitor.state === "paused" ? undefined : <CheckNowButton id={monitor.id} />}>
        <CardList>
          <StateRow monitor={monitor} steps={steps} now={now} />
        </CardList>
      </Section>
      {certificate !== null && certificate.expires_at !== null && (
        <>
          <Section title="Certificate">
            <FactStrip
              facts={[
                { value: certificate.starts_at && fullDate(certificate.starts_at), label: "valid from" },
                { value: fullDate(certificate.expires_at), label: "valid to" },
                { value: lifetimeDays(certificate) === null ? null : days(lifetimeDays(certificate)!), label: "lifetime" },
              ]}
            />
            <div className="card">
              <div className="fact-row">
                <div>
                  <p className="strong">Names</p>
                  <p className="mono muted">{certificate.names.join(", ") || "None"}</p>
                </div>
              </div>
              <div className="fact-row">
                <div>
                  <p className="strong">Issued by</p>
                  <p className="mono muted">{certificate.issuer ?? "Not given"}</p>
                </div>
              </div>
            </div>
          </Section>
          {steps && <Warnings monitor={monitor} certificate={certificate} expires={certificate.expires_at} steps={stepsFor(certificate, steps)} now={now} />}
        </>
      )}
      <DeploymentSection monitor={monitor} now={now} />
    </>
  );
}

function StateRow({ monitor, steps, now }: { monitor: CertificateMonitor; steps: number[] | undefined; now: number }) {
  const { certificate, host } = monitor;
  if (certificate === null) return <Row lead={<StatusChip status="pending" />} name="Not checked yet" detail={host} />;
  const tried = { value: <Time at={certificate.checked_at}>{when(certificate.checked_at, now)}</Time>, label: "checked" };
  if (certificate.state === "cloudflare") {
    return <Row lead={<StatusChip status="cloudflare" />} name="Cloudflare certificate" detail="Renewed by Cloudflare, nothing to watch" prose {...tried} />;
  }
  const { expires_at } = certificate;
  if (expires_at === null) {
    return <Row lead={<StatusChip status="unreadable" />} name="The certificate could not be read" detail={`${unreadableDetail(certificate)}. No warning will come`} prose {...tried} />;
  }
  const past = Date.parse(expires_at) <= now;
  const next = stepsFor(certificate, steps ?? []).filter((step) => Date.parse(expires_at) - step * DAY > now);
  const detail =
    certificate.state === "unreadable"
      ? `Last look failed: ${unreadableDetail(certificate)}`
      : past
        ? "Visitors see a security warning"
        : next.length > 0
          ? `Next ${next.length === 1 ? "warning" : "warnings"} at ${list(next.map(String))} ${next.length === 1 && next[0] === 1 ? "day" : "days"}`
          : "The next alert is when it expires";
  return (
    <Row
      lead={<StatusChip status={certificate.state} />}
      name={`${past ? "Expired" : "Expires"} ${fullDate(expires_at)}`}
      detail={detail}
      prose
      value={<Time at={expires_at}>{relative(expires_at, now)}</Time>}
      strong={certificate.state !== "valid"}
    />
  );
}

/** What became of one warning, from its rows in the alert log, one for each channel. */
function outcome(entries: AlertLogEntry[]): { name: string; detail: string; at: string } | null {
  if (entries.length === 0) return null;
  const sent = entries.filter((entry) => entry.status === "sent");
  const some = sent.length > 0 ? sent : entries;
  const kinds = capital(list([...new Set(some.map((entry) => channelText(entry.channel.kind)))]));
  const first = some[0]!;
  const verb = sent.length > 0 ? "sent" : { pending: "on its way", failed: "could not be sent", skipped: "not sent", sent: "sent" }[first.status];
  const trouble = entries.find((entry) => entry.status !== "sent" && entry.error !== null)?.error;
  return { name: `${kinds} ${verb}`, detail: trouble ?? `At ${time(first.sent_at ?? first.created_at)}`, at: first.sent_at ?? first.created_at };
}

function Warnings({ monitor, certificate, expires, steps, now }: { monitor: CertificateMonitor; certificate: Certificate; expires: string; steps: number[]; now: number }) {
  const alerts = useAlerts({ monitor_id: monitor.id, limit: 100 });
  const expiry = Date.parse(expires);
  // The log names the monitor, not the certificate. Those of the one before are older than this one's first warning.
  const own = (alerts.data ?? []).filter((entry) => Date.parse(entry.created_at) >= Math.max(expiry - (steps[0] ?? 0) * DAY, Date.parse(certificate.starts_at ?? monitor.created_at)) - 3_600_000);
  const rows = [
    ...steps.map((step) => ({ key: String(step), lead: days(step), due: expiry - step * DAY, entries: own.filter((entry) => entry.event === "certificate" && entry.step === step) })),
    { key: "expired", lead: "Expiry", due: expiry, entries: own.filter((entry) => entry.event === "expired") },
  ];
  return (
    <Section title="Warnings">
      <CardList>
        {rows.map(({ key, lead, due, entries }) => {
          const done = outcome(entries);
          const dueAt = new Date(due).toISOString();
          if (done) return <Row key={key} lead={lead} leadText name={done.name} detail={done.detail} prose value={<Time at={done.at}>{when(done.at, now)}</Time>} />;
          if (due > now) return <Row key={key} lead={lead} leadText name="Due" detail={`In ${longSpan(due - now)}, if not renewed`} prose value={<Time at={dueAt}>{shortDate(dueAt, now)}</Time>} />;
          const detail = alerts.isPending ? "Looking up the alerts" : alerts.isError ? "The alerts could not be loaded" : "No alert went out on its day";
          return <Row key={key} lead={lead} leadText name={alerts.data ? "Not sent" : "Past"} detail={detail} prose value={<Time at={dueAt}>{shortDate(dueAt, now)}</Time>} />;
        })}
      </CardList>
    </Section>
  );
}
