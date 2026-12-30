import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { ApiRequestError } from "./api/client";
import { keys, shouldRetry } from "./api/hooks";
import { ToastProvider } from "./components/Toast";
import { Agents } from "./screens/agents/Agents";
import { AgentScreen } from "./screens/agents/AgentScreen";
import { NewAgent } from "./screens/agents/NewAgent";
import { Alerts } from "./screens/alerts/Alerts";
import { ChannelScreen, NewEmail } from "./screens/alerts/ChannelScreen";
import { EditRules } from "./screens/alerts/EditRules";
import { Dashboard } from "./screens/dashboard/Dashboard";
import { EditMonitor } from "./screens/monitors/EditMonitor";
import { MonitorScreen } from "./screens/monitors/MonitorScreen";
import { NewMonitor } from "./screens/monitors/NewMonitor";
import { NotFound } from "./screens/NotFound";
import { EditProject, NewProject } from "./screens/projects/ProjectForm";
import { Projects } from "./screens/projects/Projects";
import { ProjectScreen } from "./screens/projects/ProjectScreen";
import { StatusSetup } from "./screens/projects/StatusSetup";
import { AppShell } from "./shell/AppShell";
import { AuthGate } from "./shell/AuthGate";
import { KeepSubscription } from "./shell/KeepSubscription";
import { NotificationLinks } from "./shell/NotificationLinks";
import { ErrorBoundary } from "./shell/ErrorBoundary";

/** Vite's base, "/admin/". Routes and links are written without it. With its slash, so that home is /admin/ too, where the Worker sends /admin. */
export const BASENAME = import.meta.env.BASE_URL;

/**
 * One QueryClient per app. A 401 (or no answer at all) can mean the Access session is gone, so the health
 * endpoint is asked again, and AuthGate says so if it fails too. Also after a refused change: a form asks for
 * nothing else while it is being filled in.
 */
export function createQueryClient(): QueryClient {
  const askWho = (error: Error) => {
    // Status 0 too: an expired Access session answers fetch with a cross-site redirect it cannot follow.
    if (error instanceof ApiRequestError && (error.status === 401 || error.status === 0)) void client.invalidateQueries({ queryKey: keys.health });
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => query.queryKey[0] !== keys.health[0] && askWho(error) }),
    mutationCache: new MutationCache({ onError: askWho }),
    defaultOptions: {
      queries: { retry: shouldRetry, refetchOnWindowFocus: true, staleTime: 15_000 },
      mutations: { retry: false },
    },
  });
  return client;
}

/** /admin/oauth/authorize is not here: the Worker serves that page itself (src/connect-page.ts). */
export function AppRoutes() {
  return (
    <AppShell>
      <NotificationLinks />
      <KeepSubscription />
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/monitors/new" element={<NewMonitor />} />
        {/* Alert emails and notifications link here (src/services/alert-content.ts). */}
        <Route path="/monitors/:id" element={<MonitorScreen />} />
        <Route path="/monitors/:id/edit" element={<EditMonitor />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/projects/:id" element={<ProjectScreen />} />
        <Route path="/projects/:id/edit" element={<EditProject />} />
        <Route path="/projects/:id/status" element={<StatusSetup />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/alerts/rules" element={<EditRules />} />
        <Route path="/alerts/channels/new" element={<NewEmail />} />
        <Route path="/alerts/channels/:id" element={<ChannelScreen />} />
        <Route path="/agents" element={<Agents />} />
        <Route path="/agents/new" element={<NewAgent />} />
        <Route path="/agents/:id" element={<AgentScreen />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </AppShell>
  );
}

/** Providers without the router, so tests can wrap screens in a MemoryRouter. */
export function Providers({ client, children }: { client: QueryClient; children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>
  );
}

export function App() {
  const [client] = useState(createQueryClient);
  return (
    <ErrorBoundary>
      <Providers client={client}>
        <BrowserRouter basename={BASENAME}>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </BrowserRouter>
      </Providers>
    </ErrorBoundary>
  );
}
