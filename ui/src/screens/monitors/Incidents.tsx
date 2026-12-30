import type { Incident } from "../../api/types";
import { CardList, Row } from "../../components/Row";
import { More, Section } from "../../components/Section";
import { Time } from "../../components/Time";
import { longSpan, shortDate, time } from "../../lib/format";

const SHOWN = 5;
const ENDED = { recovered: "", paused: ", ended by a pause", changed: ", ended by an edit" };

function IncidentRow({ incident, word, now }: { incident: Incident; word: string; now: number }) {
  const lasted = Date.parse(incident.closed_at!) - Date.parse(incident.opened_at);
  return (
    <Row
      lead={<Time at={incident.opened_at}>{shortDate(incident.opened_at, now)}</Time>}
      leadText
      name={`${word} for ${longSpan(lasted)}`}
      detail={`${incident.cause}${ENDED[incident.close_reason ?? "recovered"]}`}
      value={<Time at={incident.opened_at}>{time(incident.opened_at)}</Time>}
      label={`to ${time(incident.closed_at!)}`}
    />
  );
}

export function PastIncidents({ incidents, word, now }: { incidents: Incident[]; word: "Down" | "Late"; now: number }) {
  const past = incidents.filter((incident) => incident.closed_at !== null);
  if (past.length === 0) return null;
  const rows = (some: Incident[]) => some.map((incident) => <IncidentRow key={incident.id} incident={incident} word={word} now={now} />);
  return (
    <Section title="Past incidents">
      <CardList>{rows(past.slice(0, SHOWN))}</CardList>
      {past.length > SHOWN && (
        <More label={`${past.length - SHOWN} earlier`}>
          <CardList label="Earlier incidents">{rows(past.slice(SHOWN))}</CardList>
        </More>
      )}
    </Section>
  );
}
