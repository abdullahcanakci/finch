import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { AgentsIcon, AlertsIcon, MonitorsIcon, ProjectsIcon } from "../components/Icons";

interface Entry {
  to: string;
  label: string;
  icon: ReactNode;
  /** The paths it stands for. */
  under: string[];
}

const ENTRIES: Entry[] = [
  { to: "/", label: "Monitors", icon: <MonitorsIcon />, under: ["/monitors"] },
  { to: "/projects", label: "Projects", icon: <ProjectsIcon />, under: ["/projects"] },
  { to: "/alerts", label: "Alerts", icon: <AlertsIcon />, under: ["/alerts"] },
  { to: "/agents", label: "Agents", icon: <AgentsIcon />, under: ["/agents"] },
];

const isCurrent = (entry: Entry, pathname: string) =>
  pathname === entry.to || entry.under.some((path) => pathname === path || pathname.startsWith(`${path}/`));

/**
 * The bird, the name and four links, in the page above the headline. Under 640px the links are a floating
 * dock at the bottom instead (layout.css).
 */
export function Nav() {
  const { pathname } = useLocation();
  return (
    <header className="site-head">
      <Link to="/" className="brand">
        {/* Built-in base, because an <img> knows nothing of the router's. */}
        <img src={`${import.meta.env.BASE_URL}finch-mark.svg`} alt="" width={30} height={27} />
        <span>Finch</span>
      </Link>
      <nav aria-label="Main" className="nav">
        {ENTRIES.map((entry) => (
          <Link key={entry.to} to={entry.to} aria-current={isCurrent(entry, pathname) ? "page" : undefined}>
            {entry.icon}
            {entry.label}
          </Link>
        ))}
      </nav>
    </header>
  );
}
