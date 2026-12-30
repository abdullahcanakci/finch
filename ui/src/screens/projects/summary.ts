import type { Attention, AttentionItem, Project } from "../../api/types";
import type { Status } from "../../components/StatusChip";
import { allItems, ofProject } from "../dashboard/AttentionGroups";

export interface ProjectSummary {
  /** Monitors, not rows: one that also watches its certificate has two. */
  count: number;
  worst: { status: Status; label?: string };
}

const monitors = (items: AttentionItem[]) => new Set(items.map((item) => item.monitor_id)).size;

/** How a project is, by the worst that holds for any of its monitors. */
export function summaryOf(project: Pick<Project, "id" | "deploying_until">, attention: Attention): ProjectSummary {
  const list = ofProject(attention, project.id);
  const items = allItems(list);
  const count = monitors(items);
  const some = (status: Status, word: string, holds: (item: AttentionItem) => boolean) => {
    const found = monitors(items.filter(holds));
    return found === 0 ? undefined : { status, label: `${found} ${word}` };
  };
  const running = count - monitors(list.paused);
  const worst =
    some("down", "down", (item) => item.incident !== null && item.type !== "callback") ??
    some("expired", "expired", (item) => item.certificate_state === "expired") ??
    some("late", "late", (item) => item.incident !== null) ??
    some("flapping", "flapping", (item) => item.flapping) ??
    some("expiring", "expiring", (item) => item.certificate_state === "expiring") ??
    some("unreadable", "unreadable", (item) => item.certificate_state === "unreadable") ??
    (count === 0 ? { status: "empty" as const } : undefined) ??
    (project.deploying_until !== null ? { status: "deploying" as const } : undefined) ??
    (running === 0 ? { status: "paused" as const } : undefined) ??
    (items.every((item) => item.state === "pending" || item.state === "paused") ? { status: "pending" as const } : undefined) ??
    { status: "all_up" as const };
  return { count, worst };
}

export const countText = (count: number): string => `${count} ${count === 1 ? "monitor" : "monitors"}`;

export const statusPath = (slug: string): string => `/status/${slug}`;
export const statusUrl = (slug: string): string => window.location.origin + statusPath(slug);
