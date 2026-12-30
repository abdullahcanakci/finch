import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect } from "react";
import { ApiRequestError } from "../api/client";
import { keys, useHealth } from "../api/hooks";
import type { HealthResponse } from "../api/types";
import { Banner } from "../components/Banner";
import { Button } from "../components/Button";
import { Spinner } from "../components/Spinner";
import { isStandalone } from "../lib/pwa";

const OwnerContext = createContext<HealthResponse>({ ok: true, email: "" });

/** The signed-in owner. Only available under AuthGate. */
export const useOwner = () => useContext(OwnerContext);

/**
 * Asks GET /admin/api/health before showing anything. A 401 means Access did not let this request through
 * (or is not configured), so there is nothing to show but how to sign in. Later on it only adds a bar.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const health = useHealth();
  if (health.isPending) {
    return (
      <div className="full-page" role="status">
        <Spinner size={22} />
        <span className="visually-hidden">Loading Finch</span>
      </div>
    );
  }
  // Not signed in from the start: there is nothing to keep.
  if (health.isError && !health.data) {
    const error = health.error;
    if (error instanceof ApiRequestError && error.status === 401) return <NotSignedIn message={error.message} />;
    return (
      <div className="full-page">
        <div className="full-page-card" role="alert">
          <h1 className="full-page-title">Finch is not answering</h1>
          <p className="muted">{error.message}</p>
          {error instanceof ApiRequestError && error.status === 0 && (
            <p className="muted">If your Cloudflare Access session has ended, sign in again.</p>
          )}
          <div className="row-actions">
            <Button variant="filled" onClick={() => void health.refetch()} busy={health.isFetching}>
              Try again
            </Button>
            {error instanceof ApiRequestError && error.status === 0 && <Button onClick={signInAgain}>Sign in again</Button>}
          </div>
        </div>
      </div>
    );
  }
  // One shape whether or not the bar shows (the slot stays), so the screen is never remounted.
  return (
    <OwnerContext.Provider value={health.data!}>
      {health.isError && <SessionBar error={health.error} retry={() => void health.refetch()} busy={health.isFetching} />}
      {children}
    </OwnerContext.Provider>
  );
}

/**
 * Signed in before, refused or not answered now. The screen stays, with anything half-written on it. Signing in
 * happens in another tab, as a reload would lose that; coming back asks again. The installed app has no other
 * tab, so there it is a reload, and the bar says what that costs.
 */
function SessionBar({ error, retry, busy }: { error: Error; retry: () => void; busy: boolean }) {
  const client = useQueryClient();
  const signedOut = error instanceof ApiRequestError && error.status === 401;
  const installed = isStandalone();
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") void client.refetchQueries({ queryKey: keys.health });
    };
    window.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("visibilitychange", back);
      // It goes when Finch answers again. What failed meanwhile is asked for once more.
      void client.invalidateQueries({ predicate: ({ queryKey, state }) => queryKey[0] !== keys.health[0] && state.status === "error" });
    };
  }, [client]);
  return (
    <div className="session-banner">
      <Banner
        tone="warning"
        title={signedOut ? "You are signed out" : "Finch is not answering"}
        actions={
          <>
            {installed ? (
              <Button onClick={signInAgain}>Sign in again</Button>
            ) : (
              <a className="btn btn-outlined" href={import.meta.env.BASE_URL} target="_blank" rel="noopener">
                Sign in again
              </a>
            )}
            <Button variant="text" onClick={retry} busy={busy}>
              Try again
            </Button>
          </>
        }
      >
        {signedOut ? "Your Cloudflare Access session has ended. " : "Check your connection. If your Cloudflare Access session has ended, sign in again. "}
        {installed ? "Signing in reloads Finch, and what is not saved on this screen is lost." : "Signing in opens a new tab; what is on this screen stays."}
      </Banner>
    </div>
  );
}

const NOT_CONFIGURED = /not configured/i;

/**
 * A full reload of this page, so the browser goes through Cloudflare Access again (its login when
 * the session has ended). Not `location.assign(href)`: with a #fragment that would only scroll. The
 * installed app has no reload button or address bar; this is its way back in.
 */
export function signInAgain() {
  window.location.reload();
}

export function NotSignedIn({ message }: { message: string }) {
  const notConfigured = NOT_CONFIGURED.test(message);
  return (
    <div className="full-page">
      <div className="full-page-card" role="alert">
        <h1 className="full-page-title">{notConfigured ? "Cloudflare Access is not set up" : "You are not signed in"}</h1>
        {notConfigured ? (
          <>
            <p>Finch lets people in only through Cloudflare Access, and this Worker has no Access application configured yet.</p>
            <p className="muted">
              Set <span className="mono">ACCESS_TEAM_DOMAIN</span> and <span className="mono">ACCESS_AUD</span> for the Worker. For local
              development, leave both empty and set <span className="mono">DEV_OWNER_EMAIL</span> in <span className="mono">.dev.vars</span>
              ; it works on localhost only.
            </p>
          </>
        ) : (
          <p>Finch signs you in through Cloudflare Access. Your session may have ended: sign in again to go back through Access.</p>
        )}
        <p className="muted small">Server said: {message}</p>
        <div>
          <Button variant="filled" onClick={signInAgain}>
            Sign in again
          </Button>
        </div>
      </div>
    </div>
  );
}
