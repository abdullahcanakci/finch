import { durationText, utcText } from "../lib/time";
import type { PublicIncident, PublicState, StatusPage } from "../services/status-page";
import type { StatusStage } from "../services/status-updates";

/** The words the page and the feed share. */

export const STATES: Record<PublicState, string> = {
  operational: "Operational",
  degraded: "Degraded",
  down: "Down",
  maintenance: "Maintenance",
  no_data: "No data",
};

export const STAGES: Record<StatusStage, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

/** "99.91%", and "100%" only for no downtime at all. */
export const percent = (uptime: number): string => (uptime === 1 ? "100%" : `${(uptime * 100).toFixed(2)}%`);

export const incidentTitle = ({ service, impact, status }: PublicIncident): string => `${service} ${status === "open" ? "is" : "was"} ${impact}`;

export function outcomeText({ status, opened_at, closed_at }: PublicIncident): string {
  if (closed_at === null) return `Since ${utcText(opened_at)}`;
  return `${status === "resolved" ? "Resolved" : "Closed"} after ${durationText(Date.parse(closed_at) - Date.parse(opened_at))}`;
}

/** The page's headline: which service, when it is one. */
export function headline({ state, label, services }: StatusPage): string {
  if (state !== "partial_outage" && state !== "major_outage") return label;
  const affected = services.filter((service) => service.state === "down" || service.state === "degraded");
  if (affected.length === 1) return `${affected[0]!.name} is ${affected[0]!.state}`;
  return `${affected.length} services are ${affected.every((service) => service.state === affected[0]!.state) ? affected[0]!.state : "affected"}`;
}
