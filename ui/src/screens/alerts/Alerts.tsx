import type { AlertEvent, AlertLogEntry, AlertRules, ChannelView } from "../../api/types";
import { useAlertRules, useAlerts, useChannels, useMonitors, usePushStatus } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { ButtonLink, NewLink } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { More, Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { type Status, StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { errorText } from "../../lib/errors";
import { list, shortDuration, when } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { PageHeader } from "../../shell/PageHeader";
import { addressOf, channelName, channelStatus, missingText } from "./channels";
import { ThisDeviceNote, ThisDeviceRow } from "./ThisDevice";
import { useThisDevice } from "./useThisDevice";

export function Alerts() {
  return (
    <>
      <PageHeader title="Alerts" subtitle="Where an alarm goes, and what counts as one." actions={<NewLink to="/alerts/channels/new">Add email</NewLink>} />
      <Channels />
      <Rules />
      <RecentAlerts />
    </>
  );
}

function ChannelRow({ channel, devices, now }: { channel: ChannelView; devices: number | undefined; now: number }) {
  const target = addressOf(channel) ?? (devices === undefined ? "Your devices" : `${devices} ${devices === 1 ? "device" : "devices"}`);
  return (
    <Row
      to={`/alerts/channels/${channel.id}`}
      lead={<StatusChip status={channelStatus(channel)} />}
      name={channelName(channel.kind)}
      detail={channel.available ? target : missingText(channel)}
      prose={!channel.available || addressOf(channel) === null}
      value={channel.last_sent_at === null ? "Never" : <Time at={channel.last_sent_at}>{when(channel.last_sent_at, now)}</Time>}
      label="last sent"
    />
  );
}

function Channels() {
  const channels = useChannels();
  const push = usePushStatus();
  const device = useThisDevice();
  const now = useNow();
  return (
    <Section title="Channels">
      {channels.isError && !channels.data ? (
        <LoadError what="The channels" error={channels.error} retry={() => void channels.refetch()} busy={channels.isFetching} />
      ) : !channels.data ? (
        <SkeletonRows rows={2} label="Loading channels" />
      ) : (
        <>
          <CardList>
            {channels.data.channels.map((channel) => (
              <ChannelRow key={channel.id} channel={channel} devices={push.data?.devices.length} now={now} />
            ))}
            <ThisDeviceRow device={device} />
          </CardList>
          <ThisDeviceNote device={device} />
          {channels.data.channels.length === 0 && <p className="section-note">There is no channel yet, so nobody is told of anything. Add an email address, or turn on this device.</p>}
          <p className="section-note">Which of them a project uses is chosen on the project's page.</p>
        </>
      )}
    </Section>
  );
}

const repeat = (minutes: number | null): string => (minutes === null ? "Once, without reminders" : `At once, then every ${shortDuration(minutes * 60)} until acknowledged`);

const RULES: { name: string; detail: (rules: AlertRules) => string }[] = [
  { name: "Monitor down", detail: (rules) => repeat(rules.down_repeat_minutes) },
  { name: "Callback late", detail: (rules) => repeat(rules.late_repeat_minutes) },
  { name: "Recovered", detail: () => "Once, when it is up or on time again" },
  { name: "Certificate expiring", detail: (rules) => `${list(rules.certificate_days)} ${rules.certificate_days.join() === "1" ? "day" : "days"} before, and when it has expired` },
  { name: "Flapping", detail: (rules) => `One alert for ${rules.flap_incidents} incidents in ${shortDuration(rules.flap_window_minutes * 60)}, one when it settles` },
];

function Rules() {
  const rules = useAlertRules();
  return (
    <Section title="Rules" action={rules.data && <ButtonLink small to="/alerts/rules" aria-label="Edit rules">Edit</ButtonLink>}>
      {rules.data ? (
        <CardList>
          {RULES.map(({ name, detail }) => (
            <Row key={name} name={name} detail={detail(rules.data)} prose />
          ))}
        </CardList>
      ) : rules.isError ? (
        <LoadError what="The rules" error={rules.error} retry={() => void rules.refetch()} busy={rules.isFetching} />
      ) : (
        <SkeletonRows rows={5} label="Loading the rules" />
      )}
    </Section>
  );
}

const EVENT: Record<AlertEvent, string> = {
  down: "Down", late: "Late", recovered: "Recovered", flapping: "Flapping", settled: "Settled", certificate: "Certificate expiring", expired: "Certificate expired",
};

const CHIP: Record<AlertLogEntry["status"], Status> = { sent: "sent", pending: "sending", failed: "failed", skipped: "skipped" };

/** Only these come more than once. */
function stepText({ event, step }: AlertLogEntry): string | undefined {
  if (event !== "certificate" && event !== "down" && event !== "late") return undefined;
  if (event === "certificate") return step === 1 ? "1 day left" : `${step} days left`;
  return step === 0 ? "first alert" : `reminder ${step}`;
}

const SHOWN = 10;

function RecentAlerts() {
  const alerts = useAlerts({});
  const monitors = useMonitors();
  const now = useNow();
  if (!alerts.data) {
    return (
      <Section title="Recent alerts">
        {alerts.isError ? (
          <LoadError what="The alerts" error={alerts.error} retry={() => void alerts.refetch()} busy={alerts.isFetching} />
        ) : (
          <SkeletonRows label="Loading alerts" />
        )}
      </Section>
    );
  }
  const rows = (some: AlertLogEntry[]) =>
    some.map((entry) => {
      const at = entry.sent_at ?? entry.created_at;
      const name = monitors.data?.find(({ id }) => id === entry.monitor_id)?.name;
      // One that waits for its next try says what went wrong with the last.
      const waiting = entry.status === "pending" && entry.error !== null;
      return (
        <Row
          key={entry.id}
          to={`/monitors/${entry.monitor_id}`}
          lead={<StatusChip status={CHIP[entry.status]} label={waiting ? "Retrying" : undefined} />}
          name={name === undefined ? EVENT[entry.event] : `${EVENT[entry.event]}: ${name}`}
          detail={`${channelName(entry.channel.kind)}${entry.error === null ? "" : `: ${entry.error}`}`}
          prose
          value={<Time at={at}>{when(at, now)}</Time>}
          label={stepText(entry)}
        />
      );
    });
  const { data } = alerts;
  return (
    <Section title="Recent alerts">
      {alerts.isError && (
        <Banner tone="warning" title="This list is not up to date">
          {errorText(alerts.error)}
        </Banner>
      )}
      {data.length === 0 ? (
        <EmptyState title="Nothing has been sent yet">Every alert shows up here, with whether it got through.</EmptyState>
      ) : (
        <CardList>{rows(data.slice(0, SHOWN))}</CardList>
      )}
      {data.length > SHOWN && (
        <More label={`${data.length - SHOWN} earlier`}>
          <CardList label="Earlier alerts">{rows(data.slice(SHOWN))}</CardList>
        </More>
      )}
    </Section>
  );
}
