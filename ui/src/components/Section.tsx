import { type ReactNode, useId, useState } from "react";
import { useStoredFlag } from "../lib/hooks";

/** A small heading over a card or two. `action` sits at the heading's right. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="section-head">
        <h2 id={id} className="section-label">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A section that opens and closes at its heading. This browser remembers which, under `id`. */
export function CollapsibleSection({ id, title, initiallyOpen = false, children }: { id: string; title: string; initiallyOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useStoredFlag(`finch.section.${id}`, initiallyOpen);
  const headingId = useId();
  const bodyId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 className="section-label section-label-toggle">
        <button type="button" id={headingId} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
          {title}
          <span aria-hidden="true">{open ? " ▾" : " ▸"}</span>
        </button>
      </h2>
      <div id={bodyId} hidden={!open} className="section-body">
        {children}
      </div>
    </section>
  );
}

/** The small line under a card, outside it, that shows the rest: "12 earlier". */
export function More({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div className="more">
      <button type="button" className="more-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        {label}
      </button>
      <div id={bodyId} hidden={!open} className="section-body">
        {children}
      </div>
    </div>
  );
}
