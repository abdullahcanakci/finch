/**
 * Request and response bodies of the panel's HTTP API (`/admin/api`). The panel imports these, never
 * redeclares them. Services validate everything themselves; the request types say what they expect.
 */
import type { Permission } from "../auth/actor";
import type { AgentView, AgentWithKey } from "../services/agents";
import type { AlertLogEntry } from "../services/alerts";
import type { Attention } from "../services/attention";
import type { ChannelKind, ChannelTest, ChannelView } from "../services/channels";
import type { MonitorHistory } from "../services/history";
import type { Incident } from "../services/incidents";
import type { CallbackFields, CertificateFields, HttpFields } from "../services/monitor-fields";
import type { Check, Monitor, MonitorDetail } from "../services/monitors";
import type { Project, ProjectColor } from "../services/projects";
import type { PushDevice, PushStatus } from "../services/push";
import type { AlertRules } from "../services/rules";
import type { StatusPage } from "../services/status-page";
import type { StatusStage, StatusUpdate } from "../services/status-updates";

export type { Permission } from "../auth/actor";
export type { CheckError } from "../checks/http";
export type { AgentGrantView, AgentKind, AgentView, AgentWithKey, OAuthClientView, PermissionFlags } from "../services/agents";
export type { AlertEvent, AlertLogEntry, AlertStatus } from "../services/alerts";
export type { Attention, AttentionItem } from "../services/attention";
export type { Certificate, CertificateState } from "../services/certificates";
export type { ChannelKind, ChannelTest, ChannelView } from "../services/channels";
export type { HistoryPoint, MonitorHistory } from "../services/history";
export type { Incident } from "../services/incidents";
export type { CallbackFields, CertificateFields, HttpFields } from "../services/monitor-fields";
export type { DayLevel, PublicDay, PublicIncident, PublicService, PublicState, StatusPage } from "../services/status-page";
export type { MonitorType } from "../services/monitor-rows";
export type {
  CallbackMonitor,
  CertificateMonitor,
  Check,
  Deployment,
  HttpMonitor,
  LastResult,
  Monitor,
  MonitorDetail,
  MonitorState,
} from "../services/monitors";
export type { Project, ProjectColor } from "../services/projects";
export type { PushDevice, PushStatus } from "../services/push";
export type { AlertRules } from "../services/rules";
export type { StatusStage, StatusUpdate } from "../services/status-updates";

/** Every error response. */
export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

export interface HealthResponse {
  ok: true;
  /** The signed-in owner's email, from the Access token. */
  email: string;
}

// ---- Attention

/** GET /attention?project_id= */
export type AttentionResponse = Attention;

// ---- Projects

export interface CreateProjectRequest {
  name: string;
  /** Made from the name when left out. */
  slug?: string;
  color?: ProjectColor;
  status_public?: boolean;
  status_title?: string | null;
  /** Plain text under the title, up to 500 characters, line breaks kept. */
  status_intro?: string | null;
  /** The alert channels it uses: null for every one, those added later included; [] for none. */
  channel_ids?: string[] | null;
}
export type UpdateProjectRequest = Partial<CreateProjectRequest>;
export interface ProjectListResponse {
  projects: Project[];
}
export interface ProjectResponse {
  project: Project;
}
/** GET /projects/:id/status-page: what visitors get, also while the page is not public. */
export interface StatusPagePreviewResponse {
  page: StatusPage;
}

// ---- Monitors

interface MonitorCommonRequest {
  name: string;
  /** The default project when left out. */
  project_id?: string;
  public_name?: string | null;
  is_public?: boolean;
}
export type CreateMonitorRequest = MonitorCommonRequest &
  (
    | ({ type: "http"; url: string } & Partial<HttpFields>)
    | ({ type: "callback" } & Partial<CallbackFields>)
    | ({ type: "certificate"; host: string } & Partial<CertificateFields>)
  );
/** Only the fields of the monitor's own type. Giving `cron` replaces an interval, and the other way round. */
export type UpdateMonitorRequest = Partial<MonitorCommonRequest> & (Partial<HttpFields> | Partial<CallbackFields> | Partial<CertificateFields>);

/** GET /monitors?project_id=&type=&state= */
export interface MonitorListResponse {
  monitors: Monitor[];
}
export interface MonitorResponse {
  monitor: Monitor;
}
export interface MonitorDetailResponse {
  monitor: MonitorDetail;
}
/** GET /monitors/:id/history?hours=1|6|24|168, default 6. HTTP monitors only. */
export interface HistoryResponse {
  history: MonitorHistory;
}
/** POST /monitors/:id/check */
export interface CheckNowResponse {
  monitor: Monitor;
  /** null for a certificate monitor: what was read is in `monitor.certificate`. */
  check: Check | null;
}

/** POST /monitors/:id/deployment and /projects/:id/deployment. DELETE ends it. */
export interface StartDeploymentRequest {
  /** 1 to 60, default 10. */
  minutes?: number;
}

// ---- Incidents

/** GET /incidents?project_id=&monitor_id=&open=true|false&limit= */
export interface IncidentListResponse {
  incidents: Incident[];
}
export interface IncidentResponse {
  incident: Incident;
}

/** POST /incidents/:id/updates: text for the public status page. The incident itself does not change. */
export interface StatusUpdateRequest {
  stage: StatusStage;
  /** Plain text, up to 2000 characters. */
  body: string;
}
/** GET /incidents/:id/updates, newest first */
export interface StatusUpdateListResponse {
  updates: StatusUpdate[];
}
export interface StatusUpdateResponse {
  update: StatusUpdate;
}

// ---- Alerts

/** GET /alerts?project_id=&monitor_id=&incident_id=&limit= */
export interface AlertListResponse {
  alerts: AlertLogEntry[];
}
/** GET and PATCH /alert-rules */
export interface AlertRulesResponse {
  rules: AlertRules;
}
export type UpdateAlertRulesRequest = Partial<AlertRules>;

/** GET /channels */
export interface ChannelListResponse {
  channels: ChannelView[];
  /** What can be added. */
  kinds: ChannelKind[];
}
export interface CreateChannelRequest {
  kind: string;
  /** Email: { to, from }. Web push: nothing. */
  config?: Record<string, unknown>;
  enabled?: boolean;
}
export interface UpdateChannelRequest {
  /** Only the settings that change. */
  config?: Record<string, unknown>;
  enabled?: boolean;
}
export interface ChannelResponse {
  channel: ChannelView;
}
/** POST /channels/:id/test: 200 with `sent: false` when the channel refused, 409 when it is not set up. */
export type ChannelTestResponse = ChannelTest;

// ---- Web push

/** GET /push */
export type PushStatusResponse = PushStatus;
/** POST /push/subscriptions */
export interface SubscribeRequest {
  /** `PushSubscription.toJSON()`. */
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  /** On `pushsubscriptionchange`: the endpoint this one replaces. */
  old_endpoint?: string;
  label?: string;
}
export interface DeviceResponse {
  device: PushDevice;
}

// ---- Agents

/** What an agent may do. Permissions left out are false. */
export interface AgentPermissionsRequest {
  /** In every project, those made later included. */
  all_projects?: Partial<Record<Permission, boolean>>;
  /** In single projects, on top of that. On update the list replaces the one there was. */
  grants?: { project_id: string; permissions: Partial<Record<Permission, boolean>> }[];
}
/** POST /agents: a headless one. Claude apps are added by connecting them from the app. */
export interface CreateAgentRequest extends AgentPermissionsRequest {
  name: string;
}
export type UpdateAgentRequest = Partial<CreateAgentRequest>;
export interface AgentListResponse {
  agents: AgentView[];
}
export interface AgentResponse {
  agent: AgentView;
}
/** POST /agents and /agents/:id/rotate: the only answers with a key in them. */
export type AgentWithKeyResponse = AgentWithKey;
