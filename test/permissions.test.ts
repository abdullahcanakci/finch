import { beforeEach, describe, expect, it } from "vitest";
import { type Actor, type Permission, PERMISSIONS } from "../src/auth/actor";
import { listAlerts } from "../src/services/alerts";
import { getAttention } from "../src/services/attention";
import { createChannel, deleteChannel, listChannels, testChannel, updateChannel } from "../src/services/channels";
import { acknowledgeIncident, listIncidents } from "../src/services/incidents";
import { createMonitor, deleteMonitor, getMonitor, listMonitors, rotateIngest, updateMonitor } from "../src/services/monitors";
import {
  checkNow, endMonitorDeployment, endProjectDeployment, pauseMonitor, resumeMonitor, startMonitorDeployment, startProjectDeployment,
} from "../src/services/operate";
import { createProject, deleteProject, getProject, listProjects, resolveProject, updateProject } from "../src/services/projects";
import { pushStatus, removeDevice, subscribeDevice } from "../src/services/push";
import { getAlertRules, updateAlertRules } from "../src/services/rules";
import { postStatusUpdate } from "../src/services/status-updates";
import { insertChannel, wipeAlerts } from "./alert-helpers";
import { agent, appError, callback, dump, env, fakeFetch, insert, insertMonitor, insertProject, newId, now, owner } from "./helpers";

let project: string;
let other: string;
let site: string;
let job: string;
let incident: string;

const CONFIG = '{"url":"https://site.example/","method":"GET","expected_status":"200-299","body_contains":null,"timeout_seconds":10,"failure_threshold":2,"watch_certificate":false}';

beforeEach(async () => {
  await wipeAlerts();
  [project, other] = [await insertProject(), await insertProject()];
  site = await insertMonitor(project, { type: "http", interval_seconds: 60, config: CONFIG, state: "down" });
  job = await insertMonitor(project, callback());
  incident = newId();
  await insert("incidents", { id: incident, monitor_id: site, opened_at: now(), cause: "HTTP 500" });
});

const deps = { fetcher: fakeFetch().fetcher };

/** Every operation on a project's monitors, and the one permission it takes there. */
const OPERATIONS: [name: string, needs: Permission, run: (actor: Actor) => Promise<unknown>][] = [
  ["getMonitor", "read", (actor) => getMonitor(env, actor, site)],
  ["listMonitors", "read", (actor) => listMonitors(env, actor, { project_id: project })],
  ["listIncidents of a project", "read", (actor) => listIncidents(env, actor, { project_id: project })],
  ["listIncidents of a monitor", "read", (actor) => listIncidents(env, actor, { monitor_id: site })],
  ["listAlerts of a project", "read", (actor) => listAlerts(env, actor, { project_id: project })],
  ["listAlerts of a monitor", "read", (actor) => listAlerts(env, actor, { monitor_id: site })],
  ["listAlerts of an incident", "read", (actor) => listAlerts(env, actor, { incident_id: incident })],
  ["getAttention", "read", (actor) => getAttention(env, actor, { project_id: project })],
  ["pauseMonitor", "operate", (actor) => pauseMonitor(env, actor, site)],
  ["resumeMonitor", "operate", (actor) => resumeMonitor(env, actor, site)],
  ["checkNow", "operate", (actor) => checkNow(env, actor, site, deps)],
  ["startMonitorDeployment", "operate", (actor) => startMonitorDeployment(env, actor, site)],
  ["endMonitorDeployment", "operate", (actor) => endMonitorDeployment(env, actor, site)],
  ["startProjectDeployment", "operate", (actor) => startProjectDeployment(env, actor, project)],
  ["endProjectDeployment", "operate", (actor) => endProjectDeployment(env, actor, project)],
  ["acknowledgeIncident", "operate", (actor) => acknowledgeIncident(env, actor, incident)],
  ["postStatusUpdate", "status", (actor) => postStatusUpdate(env, actor, incident, { stage: "identified", body: "x" })],
  ["createMonitor", "manage", (actor) => createMonitor(env, actor, { type: "http", name: "x", url: "https://site.example", project_id: project })],
  ["updateMonitor", "manage", (actor) => updateMonitor(env, actor, site, { name: "x" })],
  ["rotateIngest", "manage", (actor) => rotateIngest(env, actor, job)],
  ["deleteMonitor", "manage", (actor) => deleteMonitor(env, actor, site)],
];

describe("permissions", () => {
  for (const [name, needs, run] of OPERATIONS) {
    it(`${name} needs ${needs}, in that project`, async () => {
      const before = await dump();
      const others = PERMISSIONS.filter((permission) => permission !== needs);
      // Every other permission here, and all of them elsewhere, are not enough.
      expect((await appError(run(agent({ [project]: others, [other]: PERMISSIONS })))).status).toBe(403);
      expect([403, 404]).toContain((await appError(run(agent({ [other]: PERMISSIONS })))).status);
      expect([403, 404]).toContain((await appError(run(agent()))).status);
      expect(await dump()).toBe(before);
      await run(agent({ [project]: [needs] }));
    });
  }

  it("gives an outsider the same answer for another project's things and for things that do not exist", async () => {
    const outsider = agent({ [other]: PERMISSIONS });
    const same = async (real: Promise<unknown>, missing: Promise<unknown>) => {
      const [a, b] = [await appError(real), await appError(missing)];
      expect([a.status, a.message]).toEqual([b.status, b.message]);
    };
    await same(getMonitor(env, outsider, site), getMonitor(env, outsider, "nope"));
    await same(updateMonitor(env, outsider, site, {}), updateMonitor(env, outsider, "nope", {}));
    await same(acknowledgeIncident(env, outsider, incident), acknowledgeIncident(env, outsider, "nope"));
    const update = { stage: "resolved", body: "x" };
    await same(postStatusUpdate(env, outsider, incident, update), postStatusUpdate(env, outsider, "nope", update));
    await same(resolveProject(env, outsider, project), resolveProject(env, outsider, "nope"));
    await same(listAlerts(env, outsider, { incident_id: incident }), listAlerts(env, outsider, { incident_id: "nope" }));
    await same(getProject(env, outsider, project), getProject(env, outsider, "nope"));
    await same(listMonitors(env, outsider, { project_id: project }), listMonitors(env, outsider, { project_id: "nope" }));
    await same(startProjectDeployment(env, outsider, project), startProjectDeployment(env, outsider, "nope"));
  });

  it("lists nothing of another project", async () => {
    const outsider = agent({ [other]: ["read"], [project]: ["operate", "manage", "status"] });
    expect(await listMonitors(env, outsider)).toEqual([]);
    expect(await listIncidents(env, outsider)).toEqual([]);
    await insert("alert_log", { id: newId(), monitor_id: site, subject: incident, event: "down", channel_id: await insertChannel("email"), step: 0, created_at: now() });
    expect(await listAlerts(env, owner())).toHaveLength(1);
    expect(await listAlerts(env, outsider)).toEqual([]);
    expect(await getAttention(env, outsider)).toMatchObject({ now: [], coming_up: [], quiet: [], paused: [], later: { count: 0 } });
    expect((await listProjects(env, agent({ [other]: ["read"] }))).map((item) => [item.id, item.permissions])).toEqual([[other, ["read"]]]);
  });

  it("answers an agent that may not read with a receipt that says nothing about the monitor", async () => {
    // These answer with a project, which any grant in it shows, with what the agent itself wrote, or with nothing.
    const reading = new Set(["startProjectDeployment", "endProjectDeployment", "postStatusUpdate", "deleteMonitor"]);
    for (const [name, needs, run] of OPERATIONS) {
      if (needs === "read" || reading.has(name)) continue;
      // Pausing closed it; acknowledging needs it open.
      await env.DB.prepare("UPDATE incidents SET closed_at = NULL, close_reason = NULL").run();
      const blind = (await run(agent({ [project]: [needs] }))) as Record<string, unknown>;
      expect(blind, name).toMatchObject({ id: expect.any(String), ok: true });
      expect(Object.keys(blind).sort(), name).toEqual(name === "rotateIngest" ? ["id", "ingest_path", "ok"] : ["id", "ok"]);
      const seeing = (await run(agent({ [project]: [needs, "read"] }))) as Record<string, unknown>;
      expect(seeing, name).not.toHaveProperty("ok");
    }
    // An agent that makes a callback gets the URL it made it for.
    const made = await createMonitor(env, agent({ [project]: ["manage"] }), { type: "callback", name: "x", interval_seconds: 60, project_id: project });
    expect(made).toEqual({ id: expect.any(String), ok: true, ingest_path: expect.stringMatching(/^\/in\/.{32}$/) });
    // Reading elsewhere does not help; moving a monitor to where it can be read does.
    expect(await pauseMonitor(env, agent({ [project]: ["operate"], [other]: ["read"] }), site)).toEqual({ id: site, ok: true });
  });

  it("moving a monitor needs manage in both projects", async () => {
    expect((await appError(updateMonitor(env, agent({ [project]: ["manage"], [other]: ["read"] }), site, { project_id: other }))).status).toBe(403);
    await updateMonitor(env, agent({ [project]: ["manage"], [other]: ["manage"] }), site, { project_id: other });
    expect((await getMonitor(env, owner(), site)).project_id).toBe(other);
  });

  it("leaves projects themselves to the owner", async () => {
    const all = agent({ [project]: PERMISSIONS });
    for (const attempt of [createProject(env, all, { name: "x" }), updateProject(env, all, project, { name: "x" }), deleteProject(env, all, other)]) {
      expect((await appError(attempt)).status).toBe(403);
    }
    await updateProject(env, owner(), project, { name: "x" });
  });

  it("leaves channels, devices and the timings to the owner, whatever an agent was granted", async () => {
    const all = agent({ [project]: PERMISSIONS, [other]: PERMISSIONS });
    const channel = await insertChannel("email", { config: '{"to":"owner@finch.example","from":"alerts@finch.example"}' });
    await insert("push_subscriptions", { id: "device", endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: "x", auth: "x", created_at: now() });
    const attempts: (() => Promise<unknown>)[] = [
      () => listChannels(env, all), () => createChannel(env, all, { kind: "webpush" }), () => updateChannel(env, all, channel, { enabled: false }),
      () => deleteChannel(env, all, channel), () => testChannel(env, all, channel),
      // The same for one that does not exist: nothing to learn from the answer.
      () => deleteChannel(env, all, "nope"), () => testChannel(env, all, "nope"), () => removeDevice(env, all, "nope"),
      () => pushStatus(env, all), () => subscribeDevice(env, all, {}), () => removeDevice(env, all, "device"),
      () => getAlertRules(env, all), () => updateAlertRules(env, all, { down_repeat_minutes: 5 }), () => updateProject(env, all, project, { channel_ids: [] }),
    ];
    const before = await dump();
    for (const attempt of attempts) expect((await appError(attempt())).status, String(attempt)).toBe(403);
    expect(await dump()).toBe(before);
  });

  it("shows an agent that alerts went out, but not the owner's channels or why one failed", async () => {
    const channel = await insertChannel("email", { config: '{"to":"owner@finch.example"}' });
    await insert("alert_log", { id: "failed", monitor_id: site, subject: incident, event: "down", channel_id: channel, step: 0, created_at: now(), status: "failed", attempts: 1, error: "The recipient is on Cloudflare's suppression list" });
    const [seen] = await listAlerts(env, agent({ [project]: ["read"] }), { incident_id: incident });
    expect(seen).toEqual({ id: "failed", monitor_id: site, incident_id: incident, event: "down", step: 0, channel: { kind: "email" }, status: "failed", created_at: expect.any(String), sent_at: null, attempts: 1, error: null });
    const [own] = await listAlerts(env, owner(), { incident_id: incident });
    expect(own!.error).toContain("suppression list");
    expect(own!.channel).toEqual({ id: channel, kind: "email" });
    expect(await getProject(env, agent({ [project]: ["read"] }), project)).not.toHaveProperty("channel_ids");
    expect(await getProject(env, owner(), project)).toHaveProperty("channel_ids", null);
  });
});
