import type {
  AgentListResponse,
  AgentResponse,
  AgentWithKeyResponse,
  AlertListResponse,
  AlertRulesResponse,
  ApiError,
  AttentionResponse,
  ChannelListResponse,
  ChannelResponse,
  ChannelTestResponse,
  CheckNowResponse,
  CreateAgentRequest,
  CreateChannelRequest,
  CreateMonitorRequest,
  CreateProjectRequest,
  DeviceResponse,
  HealthResponse,
  HistoryResponse,
  IncidentListResponse,
  IncidentResponse,
  MonitorDetailResponse,
  MonitorListResponse,
  MonitorResponse,
  ProjectListResponse,
  ProjectResponse,
  PushStatusResponse,
  StatusPagePreviewResponse,
  StatusUpdateListResponse,
  StatusUpdateRequest,
  StatusUpdateResponse,
  SubscribeRequest,
  UpdateAgentRequest,
  UpdateAlertRulesRequest,
  UpdateChannelRequest,
  UpdateMonitorRequest,
  UpdateProjectRequest,
} from "./types";

/** The API is under the panel's own prefix, behind the same Access application (src/index.ts). */
export const API = "/admin/api";

/** Any failed API call. `status` 0 means the request never got an answer. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function isApiError(value: unknown): value is ApiError {
  return isObject(value) && isObject(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string";
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * One request to /admin/api. JSON in and out, same-origin credentials (Access's cookie). Errors become
 * an `ApiRequestError` with the API's code and message.
 */
export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", headers: { Accept: "application/json" } };
  if (body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(`${API}${path}`, init);
  } catch {
    // Also what an expired Access session looks like: Access answers with a cross-site redirect to
    // its login page, which fetch cannot follow.
    throw new ApiRequestError(0, "network", "Finch could not be reached. Check your connection, or reload the page to sign in again.");
  }

  if (response.status === 204) return undefined as T;
  const answer = await readJson(response);
  if (response.ok) {
    // A sign-in page in the API's place, say. Taken for data, it would only fail further on, in words nobody understands.
    if (answer === undefined) throw new ApiRequestError(response.status, "not_json", "Finch gave an answer the panel cannot read. Reload the page; you may have to sign in again.");
    return answer as T;
  }
  if (isApiError(answer)) throw new ApiRequestError(response.status, answer.error.code, answer.error.message, answer.error.details);
  throw new ApiRequestError(
    response.status,
    "http_error",
    `The server answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
  );
}

function query(params: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

const enc = encodeURIComponent;

export interface AlertQuery {
  project_id?: string;
  monitor_id?: string;
  incident_id?: string;
  limit?: number;
}

export interface IncidentQuery {
  project_id: string;
  open?: boolean;
  limit?: number;
}

/** Every API call the panel makes. Shapes are the backend's (see src/api/app.ts). */
export const api = {
  health: () => request<HealthResponse>("GET", "/health"),
  attention: () => request<AttentionResponse>("GET", "/attention"),

  listProjects: () => request<ProjectListResponse>("GET", "/projects"),
  createProject: (body: CreateProjectRequest) => request<ProjectResponse>("POST", "/projects", body),
  updateProject: (id: string, body: UpdateProjectRequest) => request<ProjectResponse>("PATCH", `/projects/${enc(id)}`, body),
  deleteProject: (id: string) => request<void>("DELETE", `/projects/${enc(id)}`),
  startProjectDeployment: (id: string, minutes: number) => request<ProjectResponse>("POST", `/projects/${enc(id)}/deployment`, { minutes }),
  endProjectDeployment: (id: string) => request<ProjectResponse>("DELETE", `/projects/${enc(id)}/deployment`),

  listMonitors: (projectId?: string) => request<MonitorListResponse>("GET", `/monitors${query({ project_id: projectId })}`),
  getMonitor: (id: string) => request<MonitorDetailResponse>("GET", `/monitors/${enc(id)}`),
  getHistory: (id: string, hours: number) => request<HistoryResponse>("GET", `/monitors/${enc(id)}/history${query({ hours })}`),
  createMonitor: (body: CreateMonitorRequest) => request<MonitorResponse>("POST", "/monitors", body),
  updateMonitor: (id: string, body: UpdateMonitorRequest) => request<MonitorResponse>("PATCH", `/monitors/${enc(id)}`, body),
  deleteMonitor: (id: string) => request<void>("DELETE", `/monitors/${enc(id)}`),
  pauseMonitor: (id: string) => request<MonitorResponse>("POST", `/monitors/${enc(id)}/pause`),
  resumeMonitor: (id: string) => request<MonitorResponse>("POST", `/monitors/${enc(id)}/resume`),
  checkNow: (id: string) => request<CheckNowResponse>("POST", `/monitors/${enc(id)}/check`),
  rotateIngest: (id: string) => request<MonitorResponse>("POST", `/monitors/${enc(id)}/rotate-ingest`),
  startDeployment: (id: string, minutes: number) => request<MonitorResponse>("POST", `/monitors/${enc(id)}/deployment`, { minutes }),
  endDeployment: (id: string) => request<MonitorResponse>("DELETE", `/monitors/${enc(id)}/deployment`),

  acknowledge: (incidentId: string) => request<IncidentResponse>("POST", `/incidents/${enc(incidentId)}/acknowledge`),
  previewStatusPage: (projectId: string) => request<StatusPagePreviewResponse>("GET", `/projects/${enc(projectId)}/status-page`),
  listIncidents: (filter: IncidentQuery) => request<IncidentListResponse>("GET", `/incidents${query(filter)}`),
  listStatusUpdates: (incidentId: string) => request<StatusUpdateListResponse>("GET", `/incidents/${enc(incidentId)}/updates`),
  postStatusUpdate: (incidentId: string, body: StatusUpdateRequest) => request<StatusUpdateResponse>("POST", `/incidents/${enc(incidentId)}/updates`, body),

  listAlerts: (filter: AlertQuery) => request<AlertListResponse>("GET", `/alerts${query(filter)}`),
  getAlertRules: () => request<AlertRulesResponse>("GET", "/alert-rules"),
  updateAlertRules: (body: UpdateAlertRulesRequest) => request<AlertRulesResponse>("PATCH", "/alert-rules", body),
  listChannels: () => request<ChannelListResponse>("GET", "/channels"),
  createChannel: (body: CreateChannelRequest) => request<ChannelResponse>("POST", "/channels", body),
  updateChannel: (id: string, body: UpdateChannelRequest) => request<ChannelResponse>("PATCH", `/channels/${enc(id)}`, body),
  deleteChannel: (id: string) => request<void>("DELETE", `/channels/${enc(id)}`),
  testChannel: (id: string) => request<ChannelTestResponse>("POST", `/channels/${enc(id)}/test`),

  pushStatus: () => request<PushStatusResponse>("GET", "/push"),
  subscribeDevice: (body: SubscribeRequest) => request<DeviceResponse>("POST", "/push/subscriptions", body),
  removeDevice: (id: string) => request<void>("DELETE", `/push/subscriptions/${enc(id)}`),

  listAgents: () => request<AgentListResponse>("GET", "/agents"),
  getAgent: (id: string) => request<AgentResponse>("GET", `/agents/${enc(id)}`),
  createAgent: (body: CreateAgentRequest) => request<AgentWithKeyResponse>("POST", "/agents", body),
  updateAgent: (id: string, body: UpdateAgentRequest) => request<AgentResponse>("PATCH", `/agents/${enc(id)}`, body),
  rotateAgent: (id: string) => request<AgentWithKeyResponse>("POST", `/agents/${enc(id)}/rotate`),
  revokeAgent: (id: string) => request<AgentResponse>("POST", `/agents/${enc(id)}/revoke`),
  deleteAgent: (id: string) => request<void>("DELETE", `/agents/${enc(id)}`),
};
