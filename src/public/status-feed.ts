import { escapeHtml } from "../lib/text";
import { utcText } from "../lib/time";
import type { PublicIncident, StatusPage } from "../services/status-page";
import { incidentTitle, outcomeText, STAGES } from "./status-words";

/** The texts are cleaned of control characters already; XML also refuses these. */
const xml = (text: string): string => escapeHtml(text.replace(/[\ufffe\uffff]/g, ""));

/** Before the first incident there is nothing to date the feed by, and it must not change by itself. */
const NEVER = "1970-01-01T00:00:00.000Z";

/** When something about it last changed. */
const changed = ({ opened_at, closed_at, updates }: PublicIncident): string => [opened_at, closed_at ?? "", updates[0]?.at ?? ""].sort().at(-1)!;

function entry(incident: PublicIncident, address: string): string {
  const { hostname } = new URL(address);
  const lines = [outcomeText(incident), ...incident.updates.map(({ stage, body, at }) => `${utcText(at)}, ${STAGES[stage]}: ${body}`)];
  return `<entry><id>tag:${xml(hostname)},2026:incident/${incident.ref}</id><title>${xml(incidentTitle(incident))}</title>\
<published>${incident.opened_at}</published><updated>${changed(incident)}</updated><link href="${xml(address)}"/>\
<content type="text">${xml(lines.join("\n\n"))}</content></entry>`;
}

/** Atom (RFC 4287): one entry per incident on the page, updated when it closes or gets an update. */
export function renderFeed(page: StatusPage, address: string): string {
  const updated = page.incidents.map(changed).sort().at(-1) ?? NEVER;
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><id>${xml(address)}</id><title>${xml(page.title)}</title><updated>${updated}</updated>\
<author><name>${xml(page.title)}</name></author><link rel="self" href="${xml(address)}/feed.xml"/><link href="${xml(address)}"/>
${page.incidents.map((incident) => `${entry(incident, address)}\n`).join("")}</feed>
`;
}
