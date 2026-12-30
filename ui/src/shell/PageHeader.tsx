import { createContext, type ReactNode, type RefObject, useContext, useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";

/** The page the focus was last taken to, and whether the panel has gone anywhere since it was opened. */
export interface Arrival {
  pathname: string;
  moved: boolean;
}
export const ArrivalContext = createContext<RefObject<Arrival> | null>(null);

/**
 * Moves the focus to the heading when another page is shown, as a page load would start a screen reader anew.
 * The heading that says "Loading" is often replaced; the focus falls to the body with it, and goes to the next
 * one. It is never taken from somebody who has begun to use the page.
 */
function useArrivalFocus(title: string): RefObject<HTMLHeadingElement | null> {
  const heading = useRef<HTMLHeadingElement>(null);
  const arrival = useContext(ArrivalContext);
  const { pathname } = useLocation();
  useEffect(() => {
    if (!arrival) return;
    const arrived = arrival.current.pathname !== pathname;
    if (arrived) arrival.current = { pathname, moved: true };
    if (arrived || (arrival.current.moved && document.activeElement === document.body)) heading.current?.focus({ preventScroll: true });
  }, [arrival, pathname, title]);
  return heading;
}

interface PageHeaderProps {
  title: string;
  /** One line under the title. */
  subtitle?: ReactNode;
  /** Pages without a navigation entry get a link back, e.g. "← Monitors". */
  back?: { to: string; label: string };
  /** At most one filled button, and outlined ones before it. */
  actions?: ReactNode;
}

/** A screen's title row, and the browser tab's title. */
export function PageHeader({ title, subtitle, back, actions }: PageHeaderProps) {
  const heading = useArrivalFocus(title);
  useEffect(() => {
    document.title = `${title} · Finch`;
  }, [title]);
  return (
    <>
      {back && (
        <Link to={back.to} className="back-link">
          <span aria-hidden="true">← </span>
          {back.label}
        </Link>
      )}
      <header className="page-head">
        <div className="page-titles">
          <h1 ref={heading} tabIndex={-1}>
            {title}
          </h1>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
    </>
  );
}
