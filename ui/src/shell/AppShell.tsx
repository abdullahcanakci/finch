import { type ReactNode, useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { useClearToasts } from "../components/Toast";
import { Nav } from "./Nav";
import { type Arrival, ArrivalContext } from "./PageHeader";

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const clearToasts = useClearToasts();
  const arrival = useRef<Arrival>({ pathname, moved: false });
  const shown = useRef(pathname);
  // A new page starts at its top, as a page load would, and without what was said about the one before.
  // In braces: newer browsers return a promise, which React would take for the effect's clean-up.
  useEffect(() => {
    window.scrollTo(0, 0);
    if (shown.current !== pathname) clearToasts("page");
    shown.current = pathname;
  }, [pathname, clearToasts]);
  return (
    <ArrivalContext.Provider value={arrival}>
      <div className="app">
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <Nav />
        <main id="main" className="page" tabIndex={-1}>
          {children}
        </main>
      </div>
    </ArrivalContext.Provider>
  );
}
