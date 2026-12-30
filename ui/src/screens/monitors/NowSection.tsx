import type { AlertLogEntry, AlertStatus, ChannelView, Incident, MonitorDetail } from "../../api/types";
import { useAcknowledge, useAlertRules, useAlerts, useChannels, usePushStatus } from "../../api/hooks";
import { Button } from "../../components/Button";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { type Status, StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { capital, dateTime, list, shortDuration, span, when } from "../../lib/format";
import { channelText, resultText } from "../../lib/labels";
import { openIncident } from "./describe";

/** What is wrong at the moment, who was told, and the way to say "I know". Nothing when all is well. */
export function NowSection({ monitor, now }: { monitor: MonitorDetail; now: number }) {
  const incident = openIncident(monitor);
  if (!incident && !monitor.flapping) return null;
  return (
    <Section title="Now">
      <CardList>
        {incident && <IncidentRow monitor={monitor} incident={incident} now={now} />}
        {monitor.flapping && (
          <Row lead={<StatusChip status="flapping" />} name="It keeps going down and coming back" detail="One alert until it settles, not one each time" prose />
        )}
        {incident && <AlertRows monitor={monitor} incident={incident} now={now} />}
        {incident && <AcknowledgeRow monitor={monitor} incident={incident} now={now} />}
      </CardList>
    </Section>
  );
}

function IncidentRow({ monitor, incident, now }: { monitor: MonitorDetail; incident: Incident; now: number }) {
  const open = now - Date.parse(incident.opened_at);
  const value = <Time at={incident.opened_at}>{span(open)}</Time>;
  if (monitor.type === "callback") {
    const last = monitor.pings[0];
    return (
      <Row
        lead={<StatusChip status="late" />}
        name={last === undefined ? "No ping yet" : `No ping since ${dateTime(last, now)}`}
        detail={[monitor.next_expected_at && `Due ${dateTime(monitor.next_expected_at, now)}`, monitor.grace_seconds > 0 && `${shortDuration(monitor.grace_seconds)} grace`].filter(Boolean).join(", ")}
        value={value}
        label="overdue"
        strong
      />
    );
  }
  const failures = monitor.type === "http" ? monitor.consecutive_failures : 0;
  const result = monitor.type === "http" ? monitor.last_result : null;
  return (
    <Row
      lead={<StatusChip status="down" />}
      name={result && !result.ok ? resultText(result) : incident.cause}
      detail={failures === 0 ? incident.cause : `${failures} failed ${failures === 1 ? "check" : "checks in a row"}`}
      value={value}
      label={`since ${when(incident.opened_at, now)}`}
      strong
    />
  );
}

const STATUS: Record<AlertStatus, { chip: Status; label?: string; verb: string }> = {
  sent: { chip: "alerted", verb: "sent" },
  pending: { chip: "sending", verb: "on its way" },
  failed: { chip: "failed", verb: "could not be sent" },
  skipped: { chip: "not_checked", label: "Skipped", verb: "not sent" },
};

/** Where a channel's alerts go: "ops@site.example" or "2 devices". */
function target(kind: string, channel: ChannelView | undefined, devices: number | undefined): string | null {
  if (kind === "webpush") return devices === undefined ? null : `${devices} ${devices === 1 ? "device" : "devices"}`;
  return typeof channel?.config.to === "string" ? channel.config.to : null;
}

/** The latest round of alerts for this incident, one row for each way it went. */
function AlertRows({ monitor, incident, now }: { monitor: MonitorDetail; incident: Incident; now: number }) {
  const alerts = useAlerts({ incident_id: incident.id });
  const channels = useChannels();
  const push = usePushStatus();
  if (alerts.isError) return <Row lead={<StatusChip status="pending" label="Unknown" />} name="The alerts could not be loaded" detail={errorText(alerts.error)} prose />;
  // As tall as what comes, so the page does not jump.
  if (!alerts.data) return <Row lead={<StatusChip status="pending" label="Loading" />} name="Looking up the alerts" detail="…" value="" />;

  const latest = alerts.data[0];
  if (!latest) {
    const usable = channels.data?.channels.some((channel) => channel.enabled && channel.available);
    const why = monitor.deployment ? "Deployment mode holds alerts back" : usable === false ? "No alert channel is set up, so nobody was told" : "Nothing has gone out for this yet";
    return <Row lead={<StatusChip status="pending" label="No alert" />} name="No alert sent" detail={why} prose />;
  }
  const round = alerts.data.filter((entry) => entry.event === latest.event && entry.step === latest.step);
  return [...byStatus(round)].map(([status, entries]) => {
    const { chip, label, verb } = STATUS[status];
    const kinds = [...new Set(entries.map((entry) => entry.channel.kind))];
    const targets = kinds.map((kind) => target(kind, channels.data?.channels.find((channel) => channel.id === entries.find((entry) => entry.channel.kind === kind)?.channel.id), push.data?.devices.length));
    const known = targets.filter((text) => text !== null).join(" · ");
    const trouble = entries.find((entry) => entry.error !== null)?.error;
    const at = entries[0]!.sent_at ?? entries[0]!.created_at;
    return (
      <Row
        key={status}
        lead={<StatusChip status={chip} label={label} />}
        name={`${capital(list(kinds.map(channelText)))} ${verb}`}
        detail={(status === "sent" ? known : trouble) || known || (latest.step > 0 ? `Reminder ${latest.step}` : "First alert")}
        value={<Time at={at}>{when(at, now)}</Time>}
        label={latest.event === "flapping" ? "flapping" : latest.step > 0 ? `reminder ${latest.step}` : "first alert"}
      />
    );
  });
}

function byStatus(entries: AlertLogEntry[]): Map<AlertStatus, AlertLogEntry[]> {
  const map = new Map<AlertStatus, AlertLogEntry[]>();
  for (const entry of entries) map.set(entry.status, [...(map.get(entry.status) ?? []), entry]);
  return map;
}

function AcknowledgeRow({ monitor, incident, now }: { monitor: MonitorDetail; incident: Incident; now: number }) {
  const rules = useAlertRules();
  const acknowledge = useAcknowledge();
  const notify = useToast();
  if (incident.acknowledged_at !== null) {
    return (
      <Row
        name="Acknowledged"
        detail="No reminders until it recovers"
        prose
        value={<Time at={incident.acknowledged_at}>{when(incident.acknowledged_at, now)}</Time>}
      />
    );
  }
  const minutes = monitor.type === "callback" ? rules.data?.late_repeat_minutes : rules.data?.down_repeat_minutes;
  // undefined while the rules load.
  const quiet = monitor.flapping || minutes === null;
  return (
    <Row
      name={quiet ? "No reminders" : minutes === undefined ? "Reminders" : `Repeats every ${shortDuration(minutes * 60)}`}
      detail={quiet ? "The next alert is when it recovers" : "Until you acknowledge it"}
      prose
      action={
        <Button
          small
          busy={acknowledge.isPending}
          onClick={() =>
            acknowledge.mutate(incident.id, { onSuccess: () => notify("Acknowledged"), onError: (error) => notify(errorText(error), "error") })
          }
        >
          Acknowledge
        </Button>
      }
    />
  );
}
