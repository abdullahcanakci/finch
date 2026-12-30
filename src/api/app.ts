import { type Context, Hono } from "hono";
import { ownerFromRequest } from "../auth/access";
import type { Owner } from "../auth/actor";
import type { Env } from "../env";
import { AppError } from "../lib/util";
import { createAgent, deleteAgent, getAgent, listAgents, revokeAgent, rotateAgentKey, updateAgent } from "../services/agents";
import { type AlertFilter, listAlerts } from "../services/alerts";
import { getAttention } from "../services/attention";
import { createChannel, deleteChannel, listChannels, testChannel, updateChannel } from "../services/channels";
import type { Deps } from "../services/deps";
import { getHistory } from "../services/history";
import { acknowledgeIncident, type IncidentFilter, listIncidents } from "../services/incidents";
import { createMonitor, deleteMonitor, getMonitor, listMonitors, type MonitorFilter, rotateIngest, updateMonitor } from "../services/monitors";
import {
  checkNow,
  endMonitorDeployment,
  endProjectDeployment,
  pauseMonitor,
  resumeMonitor,
  startMonitorDeployment,
  startProjectDeployment,
} from "../services/operate";
import { createProject, deleteProject, getProject, listProjects, updateProject } from "../services/projects";
import { pushStatus, removeDevice, subscribeDevice } from "../services/push";
import { getAlertRules, updateAlertRules } from "../services/rules";
import { previewStatusPage } from "../services/status-page";
import { listStatusUpdates, postStatusUpdate } from "../services/status-updates";
import { answerError, errorBody, parseObject } from "./http";
import type {
  AgentListResponse,
  AgentResponse,
  AgentWithKeyResponse,
  AlertListResponse,
  AlertRulesResponse,
  AttentionResponse,
  ChannelListResponse,
  ChannelResponse,
  ChannelTestResponse,
  CheckNowResponse,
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
  StatusUpdateListResponse,
  StatusPagePreviewResponse,
  StatusUpdateResponse,
} from "./types";

type ApiEnv = { Bindings: Env; Variables: { actor: Owner } };
type Ctx = Context<ApiEnv>;

const body = async (c: Ctx): Promise<Record<string, unknown>> => parseObject(await c.req.text());

/** A query parameter; an empty one counts as not given. */
const query = (c: Ctx, name: string): string | undefined => c.req.query(name) || undefined;

/** Alerts are queued, and a new certificate is looked at, after the answer is sent. */
const deferred = (c: Ctx): Deps => ({ defer: (work) => c.executionCtx.waitUntil(work) });

/** What is not a number or a boolean goes on as it is, for the service to refuse. */
function incidentFilter(c: Ctx): IncidentFilter {
  const open = query(c, "open");
  const limit = query(c, "limit");
  return {
    project_id: query(c, "project_id"),
    monitor_id: query(c, "monitor_id"),
    open: open === "true" ? true : open === "false" ? false : (open as boolean | undefined),
    limit: limit === undefined ? undefined : Number(limit),
  };
}

export const api = new Hono<ApiEnv>().basePath("/admin/api");

// Registered first, so every response gets them: errors, 401s and 404s included.
api.use("*", async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

// The only login. Nothing under /admin/api runs without it; agent keys are not accepted here.
// Runs before the body is read, so an unauthenticated caller cannot make the Worker read one.
api.use("*", async (c, next) => {
  c.set("actor", await ownerFromRequest(c.req.raw, c.env));
  await next();
});

/*
 * Cross-site requests. Access signs the browser in with a cookie and turns it into the
 * Cf-Access-Jwt-Assertion header at the edge, so a page on another site that makes the owner's
 * browser post here would arrive with a valid token. Two checks stop that: a state-changing request
 * that carries an Origin must come from this origin, and a body must be JSON, which a plain HTML form
 * cannot send and which makes browsers ask first (CORS preflight, which this API never grants).
 */
api.use("*", async (c, next) => {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      throw new AppError(403, "cross_origin", "Cross-site requests are not allowed");
    }
    // Read here (Hono keeps it for the route): a header can be missing or wrong, the body cannot.
    if ((await c.req.text()).length) {
      const type = (c.req.header("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== "application/json") throw new AppError(415, "unsupported_media_type", "Send the body as application/json");
    }
  }
  await next();
});

api.onError(answerError);
api.notFound((c) => c.json(errorBody("not_found", "No such API route"), 404));

api.get("/health", (c) => {
  const health: HealthResponse = { ok: true, email: c.get("actor").email };
  return c.json(health);
});

api.get("/attention", async (c) =>
  c.json<AttentionResponse>(await getAttention(c.env, c.get("actor"), { project_id: query(c, "project_id") })),
);

// ---- Projects

api.get("/projects", async (c) => c.json<ProjectListResponse>({ projects: await listProjects(c.env, c.get("actor")) }));
api.post("/projects", async (c) => c.json<ProjectResponse>({ project: await createProject(c.env, c.get("actor"), await body(c)) }, 201));
api.get("/projects/:id", async (c) => c.json<ProjectResponse>({ project: await getProject(c.env, c.get("actor"), c.req.param("id")) }));
api.patch("/projects/:id", async (c) =>
  c.json<ProjectResponse>({ project: await updateProject(c.env, c.get("actor"), c.req.param("id"), await body(c)) }),
);
api.delete("/projects/:id", async (c) => {
  await deleteProject(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.get("/projects/:id/status-page", async (c) =>
  c.json<StatusPagePreviewResponse>({ page: await previewStatusPage(c.env, c.get("actor"), c.req.param("id")) }),
);
api.post("/projects/:id/deployment", async (c) =>
  c.json<ProjectResponse>({ project: await startProjectDeployment(c.env, c.get("actor"), c.req.param("id"), (await body(c)).minutes) }),
);
api.delete("/projects/:id/deployment", async (c) =>
  c.json<ProjectResponse>({ project: await endProjectDeployment(c.env, c.get("actor"), c.req.param("id")) }),
);

// ---- Monitors

api.get("/monitors", async (c) => {
  const filter = { project_id: query(c, "project_id"), type: query(c, "type"), state: query(c, "state") } as MonitorFilter;
  return c.json<MonitorListResponse>({ monitors: await listMonitors(c.env, c.get("actor"), filter) });
});
api.post("/monitors", async (c) => c.json<MonitorResponse>({ monitor: await createMonitor(c.env, c.get("actor"), await body(c), deferred(c)) }, 201));
api.get("/monitors/:id", async (c) => c.json<MonitorDetailResponse>({ monitor: await getMonitor(c.env, c.get("actor"), c.req.param("id")) }));
api.get("/monitors/:id/history", async (c) => {
  const hours = query(c, "hours");
  return c.json<HistoryResponse>({ history: await getHistory(c.env, c.get("actor"), c.req.param("id"), hours === undefined ? undefined : Number(hours)) });
});
api.patch("/monitors/:id", async (c) =>
  c.json<MonitorResponse>({ monitor: await updateMonitor(c.env, c.get("actor"), c.req.param("id"), await body(c), deferred(c)) }),
);
api.delete("/monitors/:id", async (c) => {
  await deleteMonitor(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.post("/monitors/:id/pause", async (c) => c.json<MonitorResponse>({ monitor: await pauseMonitor(c.env, c.get("actor"), c.req.param("id"), deferred(c)) }));
api.post("/monitors/:id/resume", async (c) => c.json<MonitorResponse>({ monitor: await resumeMonitor(c.env, c.get("actor"), c.req.param("id"), deferred(c)) }));
api.post("/monitors/:id/check", async (c) => {
  const colo = c.req.raw.cf?.colo;
  return c.json<CheckNowResponse>(await checkNow(c.env, c.get("actor"), c.req.param("id"), { ...deferred(c), colo: typeof colo === "string" ? colo : null }));
});
api.post("/monitors/:id/rotate-ingest", async (c) =>
  c.json<MonitorResponse>({ monitor: await rotateIngest(c.env, c.get("actor"), c.req.param("id")) }),
);
api.post("/monitors/:id/deployment", async (c) =>
  c.json<MonitorResponse>({ monitor: await startMonitorDeployment(c.env, c.get("actor"), c.req.param("id"), (await body(c)).minutes) }),
);
api.delete("/monitors/:id/deployment", async (c) =>
  c.json<MonitorResponse>({ monitor: await endMonitorDeployment(c.env, c.get("actor"), c.req.param("id")) }),
);

// ---- Incidents

api.get("/incidents", async (c) => c.json<IncidentListResponse>({ incidents: await listIncidents(c.env, c.get("actor"), incidentFilter(c)) }));
api.post("/incidents/:id/acknowledge", async (c) =>
  c.json<IncidentResponse>({ incident: await acknowledgeIncident(c.env, c.get("actor"), c.req.param("id")) }),
);
api.get("/incidents/:id/updates", async (c) =>
  c.json<StatusUpdateListResponse>({ updates: await listStatusUpdates(c.env, c.get("actor"), c.req.param("id")) }),
);
api.post("/incidents/:id/updates", async (c) =>
  c.json<StatusUpdateResponse>({ update: await postStatusUpdate(c.env, c.get("actor"), c.req.param("id"), await body(c)) }, 201),
);

// ---- Alerts

api.get("/alerts", async (c) => {
  const limit = query(c, "limit");
  const filter: AlertFilter = {
    project_id: query(c, "project_id"),
    monitor_id: query(c, "monitor_id"),
    incident_id: query(c, "incident_id"),
    limit: limit === undefined ? undefined : Number(limit),
  };
  return c.json<AlertListResponse>({ alerts: await listAlerts(c.env, c.get("actor"), filter) });
});
api.get("/alert-rules", async (c) => c.json<AlertRulesResponse>({ rules: await getAlertRules(c.env, c.get("actor")) }));
api.patch("/alert-rules", async (c) => c.json<AlertRulesResponse>({ rules: await updateAlertRules(c.env, c.get("actor"), await body(c)) }));

api.get("/channels", async (c) => c.json<ChannelListResponse>(await listChannels(c.env, c.get("actor"))));
api.post("/channels", async (c) => c.json<ChannelResponse>({ channel: await createChannel(c.env, c.get("actor"), await body(c)) }, 201));
api.patch("/channels/:id", async (c) =>
  c.json<ChannelResponse>({ channel: await updateChannel(c.env, c.get("actor"), c.req.param("id"), await body(c)) }),
);
api.delete("/channels/:id", async (c) => {
  await deleteChannel(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
// The one request that waits for a send: the owner asked how it goes.
api.post("/channels/:id/test", async (c) => c.json<ChannelTestResponse>(await testChannel(c.env, c.get("actor"), c.req.param("id"))));

// ---- Web push

api.get("/push", async (c) => c.json<PushStatusResponse>(await pushStatus(c.env, c.get("actor"))));
api.post("/push/subscriptions", async (c) => c.json<DeviceResponse>({ device: await subscribeDevice(c.env, c.get("actor"), await body(c)) }, 201));
api.delete("/push/subscriptions/:id", async (c) => {
  await removeDevice(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});

// ---- Agents. A key is in the answer that made it, and in no other.

api.get("/agents", async (c) => c.json<AgentListResponse>({ agents: await listAgents(c.env, c.get("actor")) }));
api.post("/agents", async (c) => c.json<AgentWithKeyResponse>(await createAgent(c.env, c.get("actor"), await body(c)), 201));
api.get("/agents/:id", async (c) => c.json<AgentResponse>({ agent: await getAgent(c.env, c.get("actor"), c.req.param("id")) }));
api.patch("/agents/:id", async (c) => c.json<AgentResponse>({ agent: await updateAgent(c.env, c.get("actor"), c.req.param("id"), await body(c)) }));
api.delete("/agents/:id", async (c) => {
  await deleteAgent(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.post("/agents/:id/revoke", async (c) => c.json<AgentResponse>({ agent: await revokeAgent(c.env, c.get("actor"), c.req.param("id")) }));
api.post("/agents/:id/rotate", async (c) => c.json<AgentWithKeyResponse>(await rotateAgentKey(c.env, c.get("actor"), c.req.param("id"))));
