import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import { ProjectDot } from "./ProjectDot";

/** The white card every list is. Give it a label when no heading names it. */
export function CardList({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <ul className="card card-list" aria-label={label}>
      {children}
    </ul>
  );
}

interface RowProps {
  /** A StatusChip, or a time or date in mono with `leadText`. */
  lead?: ReactNode;
  leadText?: boolean;
  name: ReactNode;
  /** Shown beside the name, as a dot and a name. */
  project?: { name: string; color: string };
  /** The second line. In mono, unless it is prose. */
  detail: ReactNode;
  prose?: boolean;
  /** The right-hand side. Keep both short: they never wrap or shrink. */
  value?: ReactNode;
  label?: ReactNode;
  /** A button, in place of value and label. */
  action?: ReactNode;
  /** Heavier, for what is wrong now. */
  strong?: boolean;
  /** Over and done with: the name is no heavier than the rest. */
  muted?: boolean;
  /** Makes the whole row a link. */
  to?: string;
}

/**
 * The one row of every list: a state or a time, a name over a line of detail, and a short figure over what it
 * is. Always two lines; what does not fit ends in an ellipsis (components.css).
 */
export function Row({ lead, leadText = false, name, project, detail, prose = false, value, label, action, strong = false, muted = false, to }: RowProps) {
  const parts = (
    <>
      {lead !== undefined && <span className={leadText ? "row-lead mono" : "row-lead"}>{lead}</span>}
      <span className="row-main">
        <span className={project ? "row-name row-name-project" : "row-name"}>
          {project ? <span className="row-title">{name}</span> : name}
          {project && (
            <span className="row-project">
              <ProjectDot color={project.color} size={7} />
              <span className="row-title">{project.name}</span>
            </span>
          )}
        </span>
        <span className={prose ? "row-detail" : "row-detail mono"}>{detail}</span>
      </span>
      {action !== undefined ? (
        <span className="row-end">{action}</span>
      ) : (
        value !== undefined && (
          <span className="row-end">
            <span className={strong ? "row-value strong" : "row-value"}>{value}</span>
            {label !== undefined && <span className="row-label">{label}</span>}
          </span>
        )
      )}
    </>
  );
  const className = ["row", lead === undefined ? "row-no-lead" : leadText ? "row-text-lead" : "", muted ? "row-muted" : ""].filter(Boolean).join(" ");
  return <li>{to === undefined ? <div className={className}>{parts}</div> : <Link to={to} className={className}>{parts}</Link>}</li>;
}

/** A row to tick. The same two lines, with a checkbox in place of the chip. */
export function CheckRow({ name, detail, end, checked, onChange }: { name: string; detail: ReactNode; end?: ReactNode; checked: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <li>
      <label className="row row-check">
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} aria-labelledby={`${id}-name`} aria-describedby={`${id}-detail`} />
        <span className="row-main">
          <span id={`${id}-name`} className="row-name">{name}</span>
          <span id={`${id}-detail`} className="row-detail">{detail}</span>
        </span>
        {end !== undefined && <span className="row-end">{end}</span>}
      </label>
    </li>
  );
}
