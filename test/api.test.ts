import { beforeEach, describe, expect, it } from "vitest";
import type { AgentWithKeyResponse, AlertListResponse, AlertRulesResponse, AttentionResponse, ChannelListResponse, ChannelResponse, DeviceResponse, IncidentListResponse, MonitorDetailResponse, MonitorResponse, ProjectListResponse, ProjectResponse, PushStatusResponse, StatusUpdateResponse } from "../src/api/types";
import { wipeAlerts } from "./alert-helpers";
import { accessEnv, call, json } from "./api-helpers";
import { env, insert, newId, now } from "./helpers";
import { endpoint, keys, pushEnv } from "./push-helpers";

beforeEach(wipeAlerts);
const API = "/admin/api";

describe("the panel API", () => {
  it("takes a project through its life", async () => {
    expect((await json<ProjectListResponse>(`${API}/projects`)).body.projects).toMatchObject([{ name: "Default" }]);
    const created = await json<ProjectResponse>(`${API}/projects`, { method: "POST", body: { name: "Shop" } });
    expect(created.status).toBe(201);
    const path = `${API}/projects/${created.body.project.id}`;
    expect((await json<ProjectResponse>(path, { method: "PATCH", body: { color: "#5A32A3" } })).body.project).toMatchObject({ slug: "shop", color: "#5A32A3" });
    expect((await json<ProjectResponse>(`${path}/deployment`, { method: "POST", body: { minutes: 5 } })).body.project.deploying_until).not.toBeNull();
    expect((await json<ProjectResponse>(`${path}/deployment`, { method: "DELETE" })).body.project.deploying_until).toBeNull();
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
    expect((await json(path)).status).toBe(404);
  });

  it("takes a callback monitor through its life, a ping included", async () => {
    const created = await json<MonitorResponse>(`${API}/monitors`, { method: "POST", body: { type: "callback", name: "Backup", cron: "0 2 * * *" } });
    expect(created.status).toBe(201);
    const { monitor } = created.body;
    if (monitor.type !== "callback") throw new Error("not a callback");
    expect((await call(monitor.ingest_path!, { method: "POST", auth: false })).status).toBe(200);
    const path = `${API}/monitors/${monitor.id}`;
    const detail = (await json<MonitorDetailResponse>(path)).body.monitor;
    expect(detail.state).toBe("up");
    expect(detail.pings).toHaveLength(1);
    expect((await json<AttentionResponse>(`${API}/attention`)).body.quiet).toMatchObject([{ name: "Backup", detail: "Cron 0 2 * * * UTC" }]);
    expect((await json(`${path}/pause`, { method: "POST" })).body.monitor.state).toBe("paused");
    expect((await json(`${API}/monitors?state=paused&type=callback`)).body.monitors).toHaveLength(1);
    expect((await json(`${API}/monitors?state=up`)).body.monitors).toEqual([]);
    expect((await json(`${path}/resume`, { method: "POST" })).body.monitor.state).toBe("pending");
    expect((await json(`${path}/rotate-ingest`, { method: "POST" })).body.monitor.ingest_path).not.toBe(monitor.ingest_path);
    expect((await json(`${path}/deployment`, { method: "POST" })).body.monitor.deployment.scope).toBe("monitor");
    expect((await json(`${path}/deployment`, { method: "DELETE" })).body.monitor.deployment).toBeNull();
    expect((await json(`${path}/check`, { method: "POST" })).status).toBe(400);
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
  });

  it("lists and acknowledges incidents", async () => {
    const { body } = await json<MonitorResponse>(`${API}/monitors`, { method: "POST", body: { type: "http", name: "Site", url: "https://site.example" } });
    const id = newId();
    await insert("incidents", { id, monitor_id: body.monitor.id, opened_at: now(), cause: "HTTP 500" });
    expect((await json<IncidentListResponse>(`${API}/incidents?open=true&limit=5`)).body.incidents).toMatchObject([{ id, acknowledged_at: null }]);
    expect((await json<IncidentListResponse>(`${API}/incidents?open=false`)).body.incidents).toEqual([]);
    expect((await json(`${API}/incidents/${id}/acknowledge`, { method: "POST" })).body.incident.acknowledged_at).not.toBeNull();
    expect((await json(`${API}/incidents?open=maybe`)).status).toBe(400);
    expect((await json(`${API}/incidents?limit=lots`)).status).toBe(400);
  });

  it("takes a channel through its life, and shows what went out over it", async () => {
    const config = { to: "owner@finch.example", from: "alerts@finch.example" };
    const created = await json<ChannelResponse>(`${API}/channels`, { method: "POST", body: { kind: "email", config } });
    expect(created).toMatchObject({ status: 201, body: { channel: { kind: "email", config, enabled: true, available: true } } });
    const { id } = created.body.channel;
    const path = `${API}/channels/${id}`;
    const sent: unknown[] = [];
    const EMAIL = { send: async (message: unknown) => void sent.push(message) } as unknown as SendEmail;
    expect(await json(`${path}/test`, { method: "POST", env: { ...accessEnv, EMAIL } })).toMatchObject({ status: 200, body: { sent: true, error: null } });
    expect(sent).toHaveLength(1);
    expect((await json<ChannelResponse>(path, { method: "PATCH", body: { enabled: false } })).body.channel.enabled).toBe(false);
    expect((await json<ChannelListResponse>(`${API}/channels`)).body).toMatchObject({ channels: [{ id, enabled: false }], kinds: [{ kind: "email" }, { kind: "webpush", available: false }] });

    const monitor = (await json<MonitorResponse>(`${API}/monitors`, { method: "POST", body: { type: "http", name: "Site", url: "https://site.example" } })).body.monitor;
    const incident = newId();
    await insert("incidents", { id: incident, monitor_id: monitor.id, opened_at: now(), cause: "HTTP 500" });
    const row = { monitor_id: monitor.id, channel_id: id, created_at: now(), status: "failed", error: "Busy" };
    await insert("alert_log", { id: "a", subject: incident, event: "down", step: 0, ...row });
    await insert("alert_log", { id: "b", subject: "2027-04-01T00:00:00.000Z", event: "certificate", step: 7, ...row });
    const alerts = async (query: string) => (await json<AlertListResponse>(`${API}/alerts?${query}`)).body.alerts.map((alert) => [alert.id, alert.incident_id, alert.error]);
    expect(await alerts(`incident_id=${incident}`)).toEqual([["a", incident, "Busy"]]);
    expect(await alerts(`monitor_id=${monitor.id}`)).toEqual([["b", null, "Busy"], ["a", incident, "Busy"]]);
    expect(await alerts(`project_id=${monitor.project_id}&limit=1`)).toHaveLength(1);
    expect((await json(`${API}/alerts?limit=many`)).status).toBe(400);
    expect((await json(`${API}/alerts?monitor_id=nope`)).status).toBe(404);

    const project = `${API}/projects/${monitor.project_id}`;
    expect((await json<ProjectResponse>(project, { method: "PATCH", body: { channel_ids: [id] } })).body.project.channel_ids).toEqual([id]);
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
    expect((await json<ProjectResponse>(project)).body.project.channel_ids).toEqual([]);
  });

  it("stores an update for the status page, for an incident open or closed", async () => {
    const { monitor } = (await json<MonitorResponse>(`${API}/monitors`, { method: "POST", body: { type: "http", name: "Site", url: "https://site.example" } })).body;
    const id = newId();
    await insert("incidents", { id, monitor_id: monitor.id, opened_at: now(), closed_at: now(), close_reason: "recovered", cause: "HTTP 500" });
    const post = (body: unknown, incident = id) => json<StatusUpdateResponse>(`${API}/incidents/${incident}/updates`, { method: "POST", body });
    const { status, body } = await post({ stage: "resolved", body: " Fixed.\n\nSorry <b>. " });
    expect(status).toBe(201);
    expect(body.update).toEqual({ id: expect.any(String), incident_id: id, stage: "resolved", body: "Fixed.\n\nSorry <b>.", author: { kind: "owner" }, created_at: expect.any(String) });
    const { author: _, ...stored } = body.update;
    expect((await env.DB.prepare("SELECT * FROM incident_updates").all()).results).toEqual([{ ...stored, author_agent_id: null, author_name: null }]);
    for (const wrong of [{}, { stage: "fine", body: "x" }, { stage: "resolved", body: " " }, { stage: "resolved", body: "x".repeat(2001) }, { stage: "resolved", body: "x", at: "now" }]) expect((await post(wrong)).status).toBe(400);
    expect((await post({ stage: "resolved", body: "x" }, "nope")).status).toBe(404);
    expect((await json(`${API}/incidents/${id}/updates`)).body).toEqual({ updates: [body.update] });
    // Only the text: the incident is what it was.
    expect((await json<IncidentListResponse>(`${API}/incidents?open=false`)).body.incidents).toMatchObject([{ id, close_reason: "recovered", acknowledged_at: null }]);
  });

  it("takes an agent through its life; its key is in the answers that made it and in no other", async () => {
    const created = await json<AgentWithKeyResponse>(`${API}/agents`, { method: "POST", body: { name: "Deploy", all_projects: { operate: true } } });
    expect(created).toMatchObject({ status: 201, body: { key: expect.stringMatching(/^finch_/), agent: { kind: "headless", all_projects: { operate: true, read: false } } } });
    const { key, agent } = created.body;
    const path = `${API}/agents/${agent.id}`;
    const others = [await json(path), await json(`${API}/agents`), await json(path, { method: "PATCH", body: { name: "Deployer" } })];
    expect(others.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(others[2]!.body.agent.name).toBe("Deployer");
    const rotated = await json<AgentWithKeyResponse>(`${path}/rotate`, { method: "POST" });
    expect(rotated.body.key).not.toBe(key);
    const revoked = await json(`${path}/revoke`, { method: "POST" });
    expect(revoked.body.agent.revoked_at).not.toBeNull();
    for (const { body } of [...others, revoked]) for (const secret of [key, rotated.body.key, "key_hash"]) expect(JSON.stringify(body)).not.toContain(secret);
    expect((await call(path, { method: "DELETE" })).status).toBe(204);
    expect((await json(path)).status).toBe(404);
  });

  it("reads and changes the timings", async () => {
    expect((await json<AlertRulesResponse>(`${API}/alert-rules`)).body.rules).toEqual({ down_repeat_minutes: 30, late_repeat_minutes: 60, certificate_days: [14, 7, 1], flap_incidents: 3, flap_window_minutes: 60, flap_quiet_minutes: 30 });
    expect((await json<AlertRulesResponse>(`${API}/alert-rules`, { method: "PATCH", body: { down_repeat_minutes: 10 } })).body.rules.down_repeat_minutes).toBe(10);
  });

  it("adds and removes this device for web push", async () => {
    expect((await json<PushStatusResponse>(`${API}/push`)).body).toMatchObject({ available: false, public_key: null });
    const { VAPID_PRIVATE_KEY, VAPID_SUBJECT } = pushEnv;
    const options = { env: { ...accessEnv, VAPID_PRIVATE_KEY, VAPID_SUBJECT } };
    const body = { subscription: { endpoint: endpoint("phone"), expirationTime: null, keys }, label: "Phone" };
    const { status, body: { device } } = await json<DeviceResponse>(`${API}/push/subscriptions`, { method: "POST", body, ...options });
    expect([status, device.label]).toEqual([201, "Phone"]);
    const { response } = await json<PushStatusResponse>(`${API}/push`, options);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await call(`${API}/push/subscriptions/${device.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await json<PushStatusResponse>(`${API}/push`, options)).body).toMatchObject({ available: true, devices: [] });
  });

  it("answers errors in one shape", async () => {
    const bad = await json(`${API}/monitors`, { method: "POST", body: { type: "http", name: "x", url: "nope" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: "bad_request", message: expect.any(String) });
    expect((await json(`${API}/monitors/nope`)).body).toEqual({ error: { code: "not_found", message: "Monitor not found" } });
    const headers = { "Content-Type": "application/json" };
    for (const rawBody of ["{", "[]", "5", "null"]) {
      const { status, body } = await json(`${API}/projects`, { method: "POST", rawBody, headers });
      expect([status, body.error.code]).toEqual([400, "invalid_json"]);
    }
  });

  it("refuses writes from another site, and any request without Access", async () => {
    const body = { name: "x" };
    const crossed = await json(`${API}/projects`, { method: "POST", body, headers: { Origin: "https://evil.example" } });
    expect([crossed.status, crossed.body.error.code]).toEqual([403, "cross_origin"]);
    // What a browser sends from a sandboxed frame, a data: URL or after some redirects.
    const opaque = await json(`${API}/projects`, { method: "POST", body, headers: { Origin: "null" } });
    expect([opaque.status, opaque.body.error.code]).toEqual([403, "cross_origin"]);
    const form = await json(`${API}/projects`, { method: "POST", rawBody: JSON.stringify(body), headers: { "Content-Type": "text/plain" } });
    expect(form.status).toBe(415);
    for (const path of ["/attention", "/projects", "/monitors", "/incidents", "/alerts", "/alert-rules", "/channels", "/push", "/agents"]) expect((await call(`${API}${path}`, { auth: false })).status).toBe(401);
    expect((await json<ProjectListResponse>(`${API}/projects`)).body.projects).toHaveLength(1);
  });
});
