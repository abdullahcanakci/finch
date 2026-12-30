import { keepPreviousData, type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type AlertQuery, api, ApiRequestError } from "./client";
import type {
  CreateAgentRequest,
  CreateChannelRequest,
  CreateMonitorRequest,
  CreateProjectRequest,
  StatusUpdateRequest,
  UpdateAgentRequest,
  UpdateAlertRulesRequest,
  UpdateChannelRequest,
  UpdateMonitorRequest,
  UpdateProjectRequest,
} from "./types";

/** Query keys in one place, so mutations invalidate exactly what they change. */
export const keys = {
  health: ["health"] as const,
  attention: ["attention"] as const,
  projects: ["projects"] as const,
  monitors: ["monitors"] as const,
  /** Under "of", which is no monitor's id. */
  monitorList: (projectId: string | null) => ["monitors", "of", projectId] as const,
  monitor: (id: string) => ["monitors", id] as const,
  history: (id: string, hours: number) => ["monitors", id, "history", hours] as const,
  alerts: ["alerts"] as const,
  alertList: (filter: AlertQuery) => ["alerts", filter] as const,
  rules: ["alert-rules"] as const,
  channels: ["channels"] as const,
  push: ["push"] as const,
  incidents: (projectId: string) => ["incidents", projectId] as const,
  updates: (incidentId: string) => ["status-updates", incidentId] as const,
  /** Below "projects", so that whatever changes a project makes it stale. */
  statusPage: (projectId: string) => ["projects", projectId, "status-page"] as const,
  agents: ["agents"] as const,
  agent: (id: string) => ["agents", id] as const,
};

/** Retry network blips, never a 4xx: those will not change by asking again. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 2;
}

/** Finch checks once a minute; this keeps an open page at most a few seconds behind. Not while the tab is hidden. */
const REFRESH = 20_000;

export const useHealth = () => useQuery({ queryKey: keys.health, queryFn: api.health, staleTime: 5 * 60_000 });

/** The whole dashboard in one call. */
export const useAttention = () => useQuery({ queryKey: keys.attention, queryFn: api.attention, refetchInterval: REFRESH, staleTime: 5_000 });

export const useProjects = () => useQuery({ queryKey: keys.projects, queryFn: async () => (await api.listProjects()).projects });

/** One of the list: there is no more to know of a project, and both screens then agree. */
export function useProject(id: string) {
  const projects = useProjects();
  return { ...projects, project: projects.data?.find((project) => project.id === id) };
}

/** Of one project, or of all. */
export const useMonitors = (projectId: string | null = null) =>
  useQuery({ queryKey: keys.monitorList(projectId), queryFn: async () => (await api.listMonitors(projectId ?? undefined)).monitors, staleTime: 5_000 });

export const useMonitor = (id: string, { live = true }: { live?: boolean } = {}) =>
  useQuery({ queryKey: keys.monitor(id), queryFn: async () => (await api.getMonitor(id)).monitor, refetchInterval: live ? REFRESH : false, staleTime: 5_000 });

/** Keeps the chart of the last window up while another one loads. */
export const useHistory = (id: string, hours: number) =>
  useQuery({ queryKey: keys.history(id, hours), queryFn: async () => (await api.getHistory(id, hours)).history, refetchInterval: 60_000, placeholderData: keepPreviousData });

export const useAlerts = (filter: AlertQuery, enabled = true) =>
  useQuery({ queryKey: keys.alertList(filter), queryFn: async () => (await api.listAlerts(filter)).alerts, enabled, refetchInterval: REFRESH });

export const useAlertRules = () => useQuery({ queryKey: keys.rules, queryFn: async () => (await api.getAlertRules()).rules, staleTime: 60_000 });

export const useChannels = (enabled = true) => useQuery({ queryKey: keys.channels, queryFn: api.listChannels, enabled, staleTime: 60_000 });

export const usePushStatus = (enabled = true) => useQuery({ queryKey: keys.push, queryFn: api.pushStatus, enabled, staleTime: 60_000 });

const MOST_INCIDENTS = 200;

/**
 * The open ones and the newest of a project. Asked for apart: one that has been open for long is not among the
 * newest when another monitor keeps going down and coming back.
 */
export const useIncidents = (projectId: string) =>
  useQuery({
    queryKey: keys.incidents(projectId),
    queryFn: async () => {
      const filter = { project_id: projectId, limit: MOST_INCIDENTS };
      const [open, newest] = await Promise.all([api.listIncidents({ project_id: projectId, open: true, limit: MOST_INCIDENTS }), api.listIncidents(filter)]);
      return [...new Map([...open.incidents, ...newest.incidents].map((incident) => [incident.id, incident])).values()];
    },
    refetchInterval: REFRESH,
  });

export const useStatusUpdates = (incidentId: string) =>
  useQuery({ queryKey: keys.updates(incidentId), queryFn: async () => (await api.listStatusUpdates(incidentId)).updates });

/** What visitors get, also of a page that is not public. */
export const useStatusPage = (projectId: string) =>
  useQuery({ queryKey: keys.statusPage(projectId), queryFn: async () => (await api.previewStatusPage(projectId)).page });

export const useAgents = () => useQuery({ queryKey: keys.agents, queryFn: async () => (await api.listAgents()).agents });

export const useAgent = (id: string) => useQuery({ queryKey: keys.agent(id), queryFn: async () => (await api.getAgent(id)).agent });

// ---- Changes

/** Whatever changes a monitor can move it on the dashboard, and open or close an incident. */
const monitorChanged = (client: QueryClient) =>
  Promise.all([keys.attention, keys.monitors, keys.alerts].map((queryKey) => client.invalidateQueries({ queryKey })));

function useMonitorMutation<Variables, Result>(mutationFn: (variables: Variables) => Promise<Result>) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => monitorChanged(client) });
}

export const useCreateMonitor = () => useMonitorMutation(async (body: CreateMonitorRequest) => (await api.createMonitor(body)).monitor);
export const useUpdateMonitor = (id: string) => useMonitorMutation(async (body: UpdateMonitorRequest) => (await api.updateMonitor(id, body)).monitor);
export const usePauseMonitor = (id: string) => useMonitorMutation((paused: boolean) => (paused ? api.pauseMonitor(id) : api.resumeMonitor(id)));
export const useCheckNow = (id: string) => useMonitorMutation((_: void) => api.checkNow(id));
export const useRotateIngest = (id: string) => useMonitorMutation((_: void) => api.rotateIngest(id));
export const useAcknowledge = () => useMonitorMutation((incidentId: string) => api.acknowledge(incidentId));
export const useStartDeployment = (id: string) => useMonitorMutation((minutes: number) => api.startDeployment(id, minutes));

/** Ends the window in force: the monitor's own, or the one its whole project is in. */
export const useEndDeployment = () => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (target: { scope: "monitor" | "project"; id: string }) => {
      if (target.scope === "monitor") await api.endDeployment(target.id);
      else await api.endProjectDeployment(target.id);
    },
    onSuccess: () => Promise.all([monitorChanged(client), client.invalidateQueries({ queryKey: keys.projects })]),
  });
};

export function useDeleteMonitor(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteMonitor(id),
    onSuccess: () => {
      // Not refetched: it is gone, and its page would only show the 404 on the way out.
      client.removeQueries({ queryKey: keys.monitor(id) });
      void client.invalidateQueries({ queryKey: keys.monitors, predicate: ({ queryKey }) => queryKey[1] !== id });
      return client.invalidateQueries({ queryKey: keys.attention });
    },
  });
}

/** A change that makes these queries stale. The screen waits until they are fresh, so it never shows the old state after "Saved". */
function useChange<Variables, Result>(mutationFn: (variables: Variables) => Promise<Result>, ...stale: (readonly unknown[])[]) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => Promise.all(stale.map((queryKey) => client.invalidateQueries({ queryKey }))) });
}

/** A project's name, colour and deployment mode are on the dashboard and on its monitors' pages too. */
const PROJECT = [keys.projects, keys.attention, keys.monitors];

export const useCreateProject = () => useChange(async (body: CreateProjectRequest) => (await api.createProject(body)).project, ...PROJECT);
export const useUpdateProject = (id: string) => useChange(async (body: UpdateProjectRequest) => (await api.updateProject(id, body)).project, ...PROJECT);
export const useStartProjectDeployment = (id: string) => useChange((minutes: number) => api.startProjectDeployment(id, minutes), ...PROJECT);

/** The setup of a status page is spread over the project and its monitors; `save` makes the calls, in its order. Fresh also after a failure, which can come when half is saved. */
export function useSaveStatusPage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (save: () => Promise<void>) => save(),
    onSettled: () => Promise.all(PROJECT.map((queryKey) => client.invalidateQueries({ queryKey }))),
  });
}
export const usePostStatusUpdate = (incidentId: string) =>
  useChange((body: StatusUpdateRequest) => api.postStatusUpdate(incidentId, body), keys.updates(incidentId));

export const useUpdateAlertRules = () => useChange((body: UpdateAlertRulesRequest) => api.updateAlertRules(body), keys.rules);
export const useCreateChannel = () => useChange(async (body: CreateChannelRequest) => (await api.createChannel(body)).channel, keys.channels);
export const useUpdateChannel = (id: string) => useChange((body: UpdateChannelRequest) => api.updateChannel(id, body), keys.channels, keys.alerts);
/** A test of web push also says of each device whether it took it. */
export const useTestChannel = (id: string) => useChange((_: void) => api.testChannel(id), keys.channels, keys.push);
export const useRemoveDevice = () => useChange((id: string) => api.removeDevice(id), keys.push);

/** Not waited for: the lists come fresh without it while its own page is being left. */
function useRemoval(mutationFn: () => Promise<void>, ...stale: (readonly unknown[])[]) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => stale.forEach((queryKey) => void client.invalidateQueries({ queryKey })) });
}
export const useDeleteProject = (id: string) => useRemoval(() => api.deleteProject(id), ...PROJECT, keys.agents);
/** A project that had chosen it has one channel less, and its alerts leave the log. */
export const useDeleteChannel = (id: string) => useRemoval(() => api.deleteChannel(id), keys.channels, keys.alerts, keys.projects);

/** What answers with a key: not kept a moment longer than the screen that shows it. */
function useKeyChange<Variables, Result>(mutationFn: (variables: Variables) => Promise<Result>) {
  const client = useQueryClient();
  return useMutation({ mutationFn, gcTime: 0, onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }) });
}
export const useCreateAgent = () => useKeyChange((body: CreateAgentRequest) => api.createAgent(body));
export const useRotateAgent = (id: string) => useKeyChange((_: void) => api.rotateAgent(id));
export const useUpdateAgent = (id: string) => useChange((body: UpdateAgentRequest) => api.updateAgent(id, body), keys.agents);
export const useRevokeAgent = (id: string) => useChange((_: void) => api.revokeAgent(id), keys.agents);

export function useDeleteAgent(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteAgent(id),
    onSuccess: () => {
      client.removeQueries({ queryKey: keys.agent(id) });
      void client.invalidateQueries({ queryKey: keys.agents, exact: true });
    },
  });
}
