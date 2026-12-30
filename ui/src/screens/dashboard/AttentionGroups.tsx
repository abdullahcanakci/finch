import type { Attention, AttentionItem } from "../../api/types";
import { CardList } from "../../components/Row";
import { CollapsibleSection, Section } from "../../components/Section";
import { MonitorRow } from "./MonitorRow";

export const allItems = (list: Attention): AttentionItem[] => [...list.now, ...list.coming_up, ...list.later.items, ...list.unreadable, ...list.quiet, ...list.paused];

export function ofProject(list: Attention, projectId: string): Attention {
  const mine = (items: AttentionItem[]) => items.filter((item) => item.project.id === projectId);
  const later = mine(list.later.items);
  return {
    ...list,
    now: mine(list.now),
    coming_up: mine(list.coming_up),
    later: { count: later.length, items: later },
    unreadable: mine(list.unreadable),
    quiet: mine(list.quiet),
    paused: mine(list.paused),
  };
}

/** Monitors in the order they deserve attention. An empty group is left out. `single`: all are of one project, so no row names it. */
export function AttentionGroups({ list, now, single = false }: { list: Attention; now: number; single?: boolean }) {
  const rows = (items: AttentionItem[], label?: string) => (
    <CardList label={label}>
      {items.map((item) => (
        <MonitorRow key={item.monitor_id + item.about} item={item} now={now} single={single} />
      ))}
    </CardList>
  );
  // What is further off than 30 days needs no attention, so it is quiet. The far-off certificate of an
  // HTTP monitor has no row at all: the monitor has its own, and its screen shows the expiry.
  const quiet = [...list.quiet, ...list.later.items.filter((item) => !(item.about === "certificate" && item.type === "http"))];
  return (
    <>
      {list.now.length > 0 && <Section title="Now">{rows(list.now)}</Section>}
      {list.coming_up.length > 0 && <Section title="Coming up, next 30 days">{rows(list.coming_up)}</Section>}
      {list.unreadable.length > 0 && <Section title="Certificates Finch cannot read">{rows(list.unreadable)}</Section>}
      {quiet.length > 0 && <Section title="Quiet">{rows(quiet)}</Section>}
      {list.paused.length > 0 && (
        <CollapsibleSection id="paused" title={`Paused, ${list.paused.length}`}>
          {rows(list.paused)}
        </CollapsibleSection>
      )}
    </>
  );
}
