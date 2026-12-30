import type { ReactNode } from "react";
import type { AttentionItem } from "../../api/types";
import { Row } from "../../components/Row";
import { type Status, StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { capital, fullDate, percent, relative, span, time, when } from "../../lib/format";

interface Look {
  status: Status;
  name?: string;
  detail?: ReactNode;
  value: ReactNode;
  label?: ReactNode;
}

/** A certificate's detail begins with its host (src/services/attention.ts), which is often the row's name as well. */
function withoutName(item: AttentionItem): string {
  const prefix = `${item.name}: `;
  return item.detail.toLowerCase().startsWith(prefix.toLowerCase()) ? capital(item.detail.slice(prefix.length)) : item.detail;
}

const at = (iso: string, text: string) => <Time at={iso}>{text}</Time>;

function certificateLook(item: AttentionItem, now: number): Look {
  // A certificate monitor is usually named after its host; an HTTP monitor's row needs telling from its own.
  const name = item.type === "certificate" ? item.name : `${item.name} certificate`;
  const status: Status = item.certificate_state ?? "pending";
  // One that cannot be read and never was: there is no date to show, only when it was last tried.
  if (item.time_label === "Last tried") return { name, status, detail: withoutName(item), value: at(item.time!, when(item.time!, now)), label: "last tried" };
  const past = item.time_label === "Expired";
  const doubt = status === "unreadable" ? ", when it could last be read" : "";
  return {
    name,
    status,
    detail: `${past ? "Expired" : "Valid to"} ${fullDate(item.time!)}${doubt}`,
    value: at(item.time!, relative(item.time!, now)),
    label: past ? "expired" : "expires",
  };
}

function look(item: AttentionItem, now: number): Look {
  if (item.about === "certificate") return certificateLook(item, now);
  const since = item.time;
  if (item.incident) {
    const late = item.type === "callback";
    return {
      status: late ? "late" : "down",
      detail: item.incident.acknowledged_at === null ? item.detail : `Acknowledged · ${item.detail}`,
      value: since && at(since, span(now - Date.parse(since))),
      label: late ? "overdue" : since && `since ${when(since, now)}`,
    };
  }
  if (item.state === "paused") return { status: "paused", value: since && at(since, when(since, now)), label: "paused since" };
  if (item.deployment) {
    const { until } = item.deployment;
    return { status: "deploying", detail: `Deploying until ${time(until)}`, value: at(until, span(Date.parse(until) - now)), label: "left" };
  }
  const status: Status = item.flapping ? "flapping" : (item.state as Status);
  if (item.type === "callback") {
    // Past its time but within the grace: not late yet.
    const due = since !== null && Date.parse(since) <= now;
    return { status, value: since && at(since, due ? "now" : relative(since, now)), label: "next ping" };
  }
  if (item.type === "http") return { status, value: item.uptime_24h === null ? "–" : percent(item.uptime_24h), label: "24 hours" };
  return { status, detail: withoutName(item), value: since === null ? "–" : at(since, when(since, now)), label: "checked" };
}

export function MonitorRow({ item, now, single = false }: { item: AttentionItem; now: number; single?: boolean }) {
  const { status, name, detail, value, label } = look(item, now);
  return (
    <Row
      to={`/monitors/${item.monitor_id}`}
      lead={<StatusChip status={status} />}
      name={name ?? item.name}
      project={single ? undefined : item.project}
      detail={detail ?? item.detail}
      value={value}
      label={label}
      strong={item.incident !== null && item.about === "monitor"}
    />
  );
}
