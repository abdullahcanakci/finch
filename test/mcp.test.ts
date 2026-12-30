import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Permission, PERMISSIONS } from "../src/auth/actor";
import { generateKey } from "../src/auth/keys";
import { revokeAgent } from "../src/services/agents";
import { createProject } from "../src/services/projects";
import { insertChannel, wipeAlerts } from "./alert-helpers";
import { token } from "./api-helpers";
import { callback, dump, env, insert, insertMonitor, insertProject, newId, now, owner } from "./helpers";
import { agentKey, callTool, LEGACY_VERSION, mcpFetch, modernRpc, rpc, rpcBody } from "./mcp-helpers";

const CONFIG = '{"url":"https://site.example/","method":"GET","expected_status":"200-299","body_contains":null,"timeout_seconds":10,"failure_threshold":2,"watch_certificate":false}';

/** What must never reach an agent that has no business with it. */
const SECRET = {
  otherName: "Sentinel other project",
  otherMonitor: "Sentinel other monitor",
  otherIngest: "sentinel-other-ingest",
  ingest: "sentinel-own-ingest",
  address: "sentinel-owner@finch.example",
  push: "https://push.example/sentinel-endpoint",
  update: "Sentinel other update",
  author: "Sentinel other agent",
};

let project: string;
let slug: string;
let other: string;
let site: string;
let job: string;
let incident: string;
let otherSite: string;
let otherIncident: string;
let channel: string;

beforeEach(async () => {
  await wipeAlerts();
  await env.DB.prepare("DELETE FROM agents").run();
  slug = `shop-${newId()}`;
  project = await insertProject({ name: "Shop", slug });
  other = await insertProject({ name: SECRET.otherName, slug: `other-${newId()}` });
  site = await insertMonitor(project, { type: "http", interval_seconds: 60, name: "Site", config: CONFIG, state: "down", state_since: now() });
  job = await insertMonitor(project, callback({ name: "Job", ingest_id: SECRET.ingest }));
  otherSite = await insertMonitor(other, { type: "http", interval_seconds: 60, name: SECRET.otherMonitor, config: CONFIG, state: "down" });
  await insertMonitor(other, callback({ name: SECRET.otherMonitor, ingest_id: SECRET.otherIngest }));
  [incident, otherIncident] = [newId(), newId()];
  await insert("incidents", { id: incident, monitor_id: site, opened_at: now(), cause: "HTTP 500" });
  await insert("incidents", { id: otherIncident, monitor_id: otherSite, opened_at: now(), cause: "HTTP 500" });
  await insert("incident_updates", { id: newId(), incident_id: otherIncident, stage: "investigating", body: SECRET.update, created_at: now() });
  await insert("incident_updates", { id: newId(), incident_id: incident, stage: "investigating", body: "Looking into it.", author_agent_id: "sentinel-agent-id", author_name: SECRET.author, created_at: now() });
  // Turned off, so that the real queue has nothing to send.
  channel = await insertChannel("email", { config: JSON.stringify({ to: SECRET.address, from: SECRET.address }), enabled: 0 });
  await insert("push_subscriptions", { id: newId(), endpoint: SECRET.push, p256dh: "x", auth: "x", created_at: now() });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
});
afterEach(() => vi.restoreAllMocks());

/** Every tool: what it takes, on something of `project`, and the permission it needs there. */
const TOOLS: Record<string, { needs: Permission | null; args: () => Record<string, unknown> }> = {
  list_projects: { needs: null, args: () => ({}) },
  get_attention: { needs: "read", args: () => ({ project }) },
  list_monitors: { needs: "read", args: () => ({ project: slug }) },
  get_monitor: { needs: "read", args: () => ({ monitor: job }) },
  get_monitor_history: { needs: "read", args: () => ({ monitor: site, hours: 24 }) },
  create_monitor: { needs: "manage", args: () => ({ project, type: "http", name: "New", url: "https://new.example/" }) },
  update_monitor: { needs: "manage", args: () => ({ monitor: job, name: "Renamed" }) },
  delete_monitor: { needs: "manage", args: () => ({ monitor: site }) },
  pause_monitor: { needs: "operate", args: () => ({ monitor: job }) },
  resume_monitor: { needs: "operate", args: () => ({ monitor: job }) },
  check_now: { needs: "operate", args: () => ({ monitor: site }) },
  start_deployment: { needs: "operate", args: () => ({ project: slug, minutes: 5 }) },
  end_deployment: { needs: "operate", args: () => ({ project }) },
  list_incidents: { needs: "read", args: () => ({ project }) },
  list_alerts: { needs: "read", args: () => ({ project }) },
  acknowledge_incident: { needs: "operate", args: () => ({ incident }) },
  list_status_updates: { needs: "read", args: () => ({ incident }) },
  post_status_update: { needs: "status", args: () => ({ incident, stage: "investigating", body: "We are looking into it." }) },
};
const NAMES = Object.keys(TOOLS).sort();
/** The other form of the tools that take a monitor or a project. */
const DEPLOY_MONITOR: [name: string, args: () => Record<string, unknown>][] = [
  ["start_deployment", () => ({ monitor: job, minutes: 5 })],
  ["end_deployment", () => ({ monitor: job })],
];
const MATRIX = [
  ...Object.entries(TOOLS).flatMap(([name, { needs, args }]) => (needs === null ? [] : [[name, needs, args] as const])),
  ...DEPLOY_MONITOR.map(([name, args]) => [name, "operate" as Permission, args] as const),
];

/** Everything stored, but for when an agent was last used. */
const stored = async () => (await dump()).replace(/"last_used_at":("[^"]*"|null)/g, "");

describe("/mcp transport", () => {
  it("answers initialize and tools/list over the 2025 stateless path", async () => {
    const { key } = await agentKey({ [project]: PERMISSIONS });
    const init = await mcpFetch(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "finch-test", version: "1.0.0" } } },
      { key },
    );
    expect(init.status).toBe(200);
    const { result } = await rpcBody(init);
    expect(result.protocolVersion).toBe(LEGACY_VERSION);
    expect(result.serverInfo.name).toBe("finch");
    expect(result.capabilities.tools).toBeDefined();
    expect(result.instructions).toMatch(/uptime monitor/);

    const initialized = await mcpFetch({ jsonrpc: "2.0", method: "notifications/initialized" }, { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } });
    expect(initialized.status).toBe(202);

    const { status, body } = await rpc(key, "tools/list");
    expect(status).toBe(200);
    expect(body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(NAMES);
    expect((await rpc(key, "ping")).body.result).toEqual({});
  });

  it("describes every tool and every argument, says which permission it needs, and uses no top-level oneOf", async () => {
    const { key } = await agentKey();
    const { tools } = (await rpc(key, "tools/list")).body.result;
    for (const { name, description, inputSchema } of tools) {
      expect(description.length, name).toBeGreaterThan(80);
      expect(description, name).toMatch(TOOLS[name]!.needs === null ? /Needs no permission/ : new RegExp(`Needs ${TOOLS[name]!.needs}\\b`));
      expect(inputSchema, name).toMatchObject({ type: "object", additionalProperties: false });
      for (const banned of ["oneOf", "anyOf", "allOf"]) expect(inputSchema, name).not.toHaveProperty(banned);
      for (const [field, schema] of Object.entries<{ description?: string }>(inputSchema.properties)) {
        expect(schema.description?.length ?? 0, `${name}.${field}`).toBeGreaterThan(10);
      }
    }
  });

  it("serves 2026-07-28 requests: server/discover, tools/list and tools/call", async () => {
    const { key } = await agentKey({ [project]: ["read"] });
    const discover = await modernRpc(key, "server/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.result.supportedVersions).toContain("2026-07-28");
    expect(discover.body.result.capabilities.tools.listChanged).toBe(false);
    const list = await modernRpc(key, "tools/list");
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(NAMES);
    const called = await modernRpc(key, "tools/call", { name: "list_projects", arguments: {} }, { "Mcp-Name": "list_projects" });
    expect(called.status).toBe(200);
    expect(called.body.result.structuredContent.projects.map((p: { id: string }) => p.id)).toEqual([project]);
  });

  it("does not open notification streams: subscriptions/listen is refused", async () => {
    const { key } = await agentKey();
    const listen = await modernRpc(key, "subscriptions/listen", { notifications: { toolsListChanged: true } });
    expect(listen.status).toBe(404);
    expect(listen.body.error.code).toBe(-32601);
    // A listen body behind another Mcp-Method header is refused by the SDK as a mismatch.
    expect((await modernRpc(key, "subscriptions/listen", { notifications: {} }, { "Mcp-Method": "tools/list" })).status).toBe(400);
  });

  it("answers an unexpected failure before the tools with a plain JSON-RPC 500 and logs it", async () => {
    const { key } = await agentKey();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error("D1_ERROR: secret detail");
    });
    const response = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    expect(log).toHaveBeenCalled();
  });

  it("refuses GET and DELETE with 405", async () => {
    const { key } = await agentKey();
    for (const method of ["GET", "DELETE"]) {
      const response = await mcpFetch(undefined, { key, method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  it("answers malformed JSON-RPC with JSON-RPC errors", async () => {
    const { key } = await agentKey();
    const headers = { "MCP-Protocol-Version": LEGACY_VERSION };
    const bad = await mcpFetch("{not json", { key, headers });
    expect(bad.status).toBe(400);
    expect((await rpcBody(bad)).error.code).toBe(-32700);
    const notRpc = await mcpFetch({ hello: "world" }, { key, headers });
    expect(notRpc.status).toBe(400);
    expect((await rpcBody(notRpc)).error).toBeDefined();
    expect((await rpc(key, "no/such/method")).body.error.code).toBe(-32601);
    expect((await rpc(key, "tools/call", { name: "format_disk", arguments: {} })).body.error.code).toBe(-32602);
    expect((await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key, headers: { "MCP-Protocol-Version": "1999-01-01" } })).status).toBe(400);
  });

  it("refuses a body over 256 KiB", async () => {
    const { key } = await agentKey();
    const headers = { "MCP-Protocol-Version": LEGACY_VERSION };
    const sized = (bytes: number) => {
      const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      return message + " ".repeat(bytes - message.length);
    };
    expect((await mcpFetch(sized(256 * 1024), { key, headers })).status).toBe(200);
    expect((await mcpFetch(sized(257 * 1024), { key, headers })).status).toBe(413);
  });

  it("refuses a batch, and runs nothing in it", async () => {
    const { key } = await agentKey({ [project]: PERMISSIONS });
    const before = await stored();
    const pause = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pause_monitor", arguments: { monitor: site } } };
    for (const batch of [JSON.stringify([pause]), ` \r\n\t${JSON.stringify([pause, { ...pause, id: 2 }])}`, `\uFEFF${JSON.stringify([pause])}`, "[]"]) {
      const response = await mcpFetch(batch, { key, headers: { "MCP-Protocol-Version": LEGACY_VERSION } });
      expect(response.status).toBe(400);
      expect((await response.json<any>()).error.code).toBe(-32600);
    }
    expect(await stored()).toBe(before);
  });

  it("sets no-store and nosniff on answers, errors included", async () => {
    const { key } = await agentKey();
    for (const response of [await mcpFetch(undefined, { method: "GET" }), await mcpFetch({}, {}), await mcpFetch({ jsonrpc: "2.0", id: 1, method: "ping" }, { key })]) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
});

describe("/mcp authentication", () => {
  async function expectUnauthorized(response: Response) {
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
    expect(await response.json<any>()).toMatchObject({ jsonrpc: "2.0", error: { code: -32001 } });
  }
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  it("refuses a request without a key, and with a malformed or unknown one", async () => {
    await expectUnauthorized(await mcpFetch(listTools));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: "Bearer not-a-key" } }));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: "Basic ZmluY2g6eA==" } }));
    await expectUnauthorized(await mcpFetch(listTools, { key: generateKey() }));
  });

  it("refuses a revoked agent on the very next request", async () => {
    const { key, agentId } = await agentKey();
    expect((await mcpFetch(listTools, { key })).status).toBe(200);
    await revokeAgent(env, owner(), agentId);
    await expectUnauthorized(await mcpFetch(listTools, { key }));
  });

  it("does not accept a Cloudflare Access token, alone or in the Authorization header", async () => {
    const access = await token();
    await expectUnauthorized(await mcpFetch(listTools, { headers: { "Cf-Access-Jwt-Assertion": access } }));
    await expectUnauthorized(await mcpFetch(listTools, { headers: { Authorization: `Bearer ${access}` } }));
    // Even with DEV_OWNER_EMAIL on localhost (which /admin accepts), /mcp wants an agent's credential.
    const dev = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@finch.example" };
    await expectUnauthorized(await mcpFetch(listTools, { env: dev, origin: "http://localhost:8787" }));
  });

  it("refuses a foreign Origin before looking at the key", async () => {
    const { key } = await agentKey();
    for (const Origin of ["https://evil.example", "https://evilfinch.example", "https://finch.example.evil.example", "http://finch.example", "https://finch.example:8443", "null"]) {
      expect((await mcpFetch(listTools, { key, headers: { Origin } })).status, Origin).toBe(403);
    }
    expect((await mcpFetch(listTools, { key, headers: { Origin: "https://finch.example" } })).status).toBe(200);
  });

  it("refuses plain http on a real host, whatever the credential; localhost works", async () => {
    const { key } = await agentKey();
    expect((await mcpFetch(listTools, { key, origin: "http://finch.example" })).status).toBe(403);
    expect((await mcpFetch(listTools, { origin: "http://finch.example" })).status).toBe(403);
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787"]) expect((await mcpFetch(listTools, { key, origin })).status, origin).toBe(200);
  });

  it("shows every agent the same tools; permissions are enforced when a tool is called", async () => {
    const [none, reader] = [await agentKey(), await agentKey({ [project]: ["read"] })];
    const lists = await Promise.all([none, reader].map(async ({ key }) => (await rpc(key, "tools/list")).body.result.tools));
    expect(lists[0]).toEqual(lists[1]);
  });
});

describe("/mcp permissions", () => {
  it("has a permission test for every tool", async () => {
    const { key } = await agentKey();
    expect((await rpc(key, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(NAMES);
  });

  for (const [name, needs, args] of MATRIX) {
    it(`${name} (${Object.keys(args()).join(", ")}) needs ${needs} in that project, and no other permission or project will do`, async () => {
      const here = await agentKey({ [project]: PERMISSIONS.filter((permission) => permission !== needs), [other]: PERMISSIONS });
      const elsewhere = await agentKey({ [other]: PERMISSIONS });
      const nowhere = await agentKey();
      const allowed = await agentKey({ [project]: [needs] });
      const before = await stored();

      const refused = await callTool(here.key, name, args());
      expect(refused).toMatchObject({ isError: true, data: { error: { code: "forbidden" } } });
      expect(refused.text).toContain(`needs ${needs}`);
      for (const { key } of [elsewhere, nowhere]) expect(await callTool(key, name, args())).toMatchObject({ isError: true, data: { error: { code: "not_found" } } });
      expect(await stored()).toBe(before);

      expect(await callTool(allowed.key, name, args())).toMatchObject({ isError: false });
    });
  }

  it("says the same of another project's things and of things that do not exist", async () => {
    const { key } = await agentKey({ [other]: PERMISSIONS });
    for (const [name, , args] of MATRIX) {
      const real = args();
      const missing = Object.fromEntries(Object.entries(real).map(([field, value]) => [field, ["project", "monitor", "incident"].includes(field) ? "nope" : value]));
      expect((await callTool(key, name, real)).data, name).toEqual((await callTool(key, name, missing)).data);
    }
  });

  it("refuses a list over all projects to an agent that may read none, instead of an empty one that looks like good news", async () => {
    const { key } = await agentKey({ [project]: ["operate", "manage", "status"] });
    for (const name of ["get_attention", "list_monitors", "list_incidents", "list_alerts"]) {
      const refused = await callTool(key, name);
      expect(refused, name).toMatchObject({ isError: true, data: { error: { code: "forbidden" } } });
      expect(refused.text).toContain("needs read");
    }
  });

  it("an all-projects agent reaches a project made after the grant; a single-project agent does not", async () => {
    const everywhere = await agentKey({ "*": ["read"] });
    const single = await agentKey({ [project]: ["read"] });
    const later = await createProject(env, owner(), { name: "Later" });
    expect(await callTool(everywhere.key, "get_attention", { project: later.slug })).toMatchObject({ isError: false });
    expect((await callTool(everywhere.key, "list_projects")).raw).toContain(later.id);
    expect(await callTool(single.key, "get_attention", { project: later.slug })).toMatchObject({ isError: true, data: { error: { code: "not_found" } } });
    expect((await callTool(single.key, "list_projects")).raw).not.toContain(later.id);
  });
});

describe("/mcp results", () => {
  it("no tool shows another project, an address, a push endpoint, or an ingest path without manage", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate", "status"] });
    const manager = await agentKey({ [project]: ["read", "manage"] });
    const hidden = [other, otherSite, otherIncident, SECRET.otherName, SECRET.otherMonitor, SECRET.otherIngest, SECRET.address, SECRET.push, SECRET.update, SECRET.author, "sentinel-agent-id"];
    const calls: [name: string, args: Record<string, unknown>][] = [
      ...Object.entries(TOOLS).map(([name, { args }]): [string, Record<string, unknown>] => [name, args()]),
      ...DEPLOY_MONITOR.map(([name, args]): [string, Record<string, unknown>] => [name, args()]),
      // Without the filter, over everything the agent may read.
      ["get_attention", {}], ["list_monitors", {}], ["list_incidents", {}],
      ["get_monitor", { monitor: otherSite }], ["get_monitor_history", { monitor: otherSite }], ["get_attention", { project: other }], ["list_incidents", { monitor: otherSite }],
      ["list_status_updates", { incident: otherIncident }],
      ["list_alerts", {}], ["list_alerts", { project: other }], ["list_alerts", { monitor: otherSite }], ["list_alerts", { incident: otherIncident }],
    ];
    for (const [monitor_id, incident_id] of [[site, incident], [otherSite, otherIncident]] as const) {
      await insert("alert_log", {
        id: newId(), monitor_id, subject: incident_id, event: "down", step: 0, channel_id: channel, created_at: now(),
        status: "failed", error: `Refused for ${SECRET.address} at ${SECRET.push}`,
      });
    }
    // The deletion last: the others need the monitor.
    calls.sort(([a], [b]) => Number(a === "delete_monitor") - Number(b === "delete_monitor"));
    for (const [name, args] of calls) {
      for (const secret of [...hidden, SECRET.ingest, "/in/"]) expect((await callTool(key, name, args)).raw, `${name} shows ${secret}`).not.toContain(secret);
      const seen = await callTool(manager.key, name, args);
      for (const secret of hidden) expect(seen.raw, `${name} shows a manager ${secret}`).not.toContain(secret);
    }
    // It is there for who may manage, so the test above looks for the right thing.
    expect((await callTool(manager.key, "get_monitor", { monitor: job })).data.monitor.ingest_path).toBe(`/in/${SECRET.ingest}`);
    expect((await callTool(manager.key, "list_monitors")).raw).toContain(SECRET.ingest);
  });

  it("list_alerts tells what was sent about what, newest first and no more than asked for, without the reason a send failed", async () => {
    const add = (created_at: string, row: Record<string, unknown>) =>
      insert("alert_log", { id: newId(), monitor_id: site, subject: incident, event: "down", step: 0, channel_id: channel, created_at, ...row });
    await add("2027-03-01T12:00:00.000Z", { status: "sent", sent_at: "2027-03-01T12:00:05.000Z" });
    await add("2027-03-01T12:30:00.000Z", { step: 1, status: "failed", error: SECRET.address });
    await add("2027-03-01T12:31:00.000Z", { monitor_id: job, subject: "x", event: "late", status: "pending" });
    const { key } = await agentKey({ [project]: ["read"] });
    const list = async (args: Record<string, unknown>) => (await callTool(key, "list_alerts", args)).data.alerts as Record<string, unknown>[];
    expect((await list({})).map(({ event, step, status, error, channel }) => [event, step, status, error, channel])).toEqual([
      ["late", 0, "pending", null, { kind: "email" }], ["down", 1, "failed", null, { kind: "email" }], ["down", 0, "sent", null, { kind: "email" }],
    ]);
    expect(await list({ project: slug, limit: 1 })).toHaveLength(1);
    expect((await list({ monitor: job })).map(({ event }) => event)).toEqual(["late"]);
    expect(await list({ incident })).toHaveLength(2);
    for (const limit of [0, 201]) expect((await callTool(key, "list_alerts", { limit })).isError, String(limit)).toBe(true);
  });

  it("an operation answers an agent that may not read with a receipt", async () => {
    const { key } = await agentKey({ [project]: ["operate"] });
    const { data, text } = await callTool(key, "pause_monitor", { monitor: job });
    expect(data).toEqual({ monitor: { id: job, ok: true } });
    expect(text).not.toContain('"Job"');
    expect((await callTool(key, "check_now", { monitor: site })).data).toEqual({ monitor: { id: site, ok: true } });
  });

  it("carries the same data as text and as structured content", async () => {
    const { key } = await agentKey({ [project]: ["read"] });
    const { text, data } = await callTool(key, "list_monitors");
    expect(JSON.parse(text.slice(text.indexOf("{")))).toEqual(data);
  });
});

describe("/mcp tools", () => {
  it("an agent lists what needs attention, pauses a monitor, and creates one", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate", "manage"] });
    const attention = await callTool(key, "get_attention");
    expect(attention.text).toMatch(/^1 open incident\(s\)/);
    expect(attention.data.now).toMatchObject([{ monitor_id: site, name: "Site", detail: "HTTP 500", incident: { id: incident } }]);

    const paused = await callTool(key, "pause_monitor", { monitor: attention.data.now[0].monitor_id });
    expect(paused.data.monitor).toMatchObject({ id: site, state: "paused" });
    const after = (await callTool(key, "get_attention", { project: slug })).data;
    expect(after.now).toEqual([]);
    expect(after.paused).toMatchObject([{ monitor_id: site }]);

    const created = await callTool(key, "create_monitor", { project: slug, type: "callback", name: "Backup", cron: "0 2 * * *", grace_seconds: 600 });
    expect(created.data.monitor).toMatchObject({ project_id: project, type: "callback", cron: "0 2 * * *", grace_seconds: 600, ingest_path: expect.stringMatching(/^\/in\/.{32}$/) });
    expect((await callTool(key, "list_monitors", { type: "callback" })).data.monitors.map((m: { name: string }) => m.name)).toEqual(["Backup", "Job"]);
  });

  it("list_projects shows the projects an agent can reach and what it may do there, without the owner's channels", async () => {
    const { key } = await agentKey({ [project]: ["status", "read"] });
    const { data } = await callTool(key, "list_projects");
    expect(data.projects).toEqual([
      { id: project, slug, name: "Shop", color: "#2F8FE8", status_public: false, status_title: null, deploying_until: null, created_at: expect.any(String), permissions: ["read", "status"] },
    ]);
  });

  it("update_monitor changes, resume_monitor restarts, check_now checks, delete_monitor deletes", async () => {
    const { key } = await agentKey({ [project]: PERMISSIONS });
    expect((await callTool(key, "update_monitor", { monitor: site, name: "Main site", timeout_seconds: 5 })).data.monitor).toMatchObject({ name: "Main site", timeout_seconds: 5, url: "https://site.example/" });
    const checked = await callTool(key, "check_now", { monitor: site });
    expect(checked.text).toMatch(/^The check passed/);
    expect(checked.data).toMatchObject({ check: { ok: true, status: 200 }, monitor: { state: "up" } });
    await callTool(key, "pause_monitor", { monitor: site });
    expect((await callTool(key, "check_now", { monitor: site })).data.error).toEqual({ code: "conflict", message: "This monitor is paused. Resume it first" });
    expect((await callTool(key, "resume_monitor", { monitor: site })).data.monitor.state).toBe("pending");
    expect((await callTool(key, "delete_monitor", { monitor: site })).data).toEqual({ deleted: true, id: site });
    expect((await callTool(key, "get_monitor", { monitor: site })).data.error).toEqual({ code: "not_found", message: "Monitor not found" });
  });

  it("update_monitor moves a monitor only between projects the agent may manage", async () => {
    const { key } = await agentKey({ [project]: ["manage"], [other]: ["read"] });
    expect((await callTool(key, "update_monitor", { monitor: site, project: other })).data.error.code).toBe("forbidden");
    const both = await agentKey({ [project]: ["manage", "read"], [other]: ["manage", "read"] });
    expect((await callTool(both.key, "update_monitor", { monitor: site, project: other })).data.monitor.project_id).toBe(other);
  });

  it("start_deployment and end_deployment take a monitor or a project, never both or neither", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate"] });
    const started = await callTool(key, "start_deployment", { project: slug });
    expect(Date.parse(started.data.project.deploying_until) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect((await callTool(key, "start_deployment", { monitor: site, minutes: 60 })).data.monitor.deployment.scope).toBe("monitor");
    expect((await callTool(key, "end_deployment", { monitor: site })).data.monitor.deployment.scope).toBe("project");
    expect((await callTool(key, "end_deployment", { project })).data.project.deploying_until).toBeNull();
    for (const name of ["start_deployment", "end_deployment"]) {
      for (const args of [{}, { project, monitor: site }]) expect((await callTool(key, name, args)).data.error, name).toEqual({ code: "bad_request", message: "Give either monitor or project, not both" });
    }
    expect((await callTool(key, "start_deployment", { project, minutes: 61 })).isError).toBe(true);
  });

  it("list_incidents filters, acknowledge_incident acknowledges", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate"] });
    expect((await callTool(key, "list_incidents", { open: true })).data.incidents.map((i: { id: string }) => i.id)).toEqual([incident]);
    expect((await callTool(key, "list_incidents", { monitor: job })).data.incidents).toEqual([]);
    expect((await callTool(key, "acknowledge_incident", { incident })).data.incident.acknowledged_at).not.toBeNull();
    await callTool(key, "pause_monitor", { monitor: site });
    expect((await callTool(key, "acknowledge_incident", { incident })).data.error.code).toBe("conflict");
    expect((await callTool(key, "list_incidents", { open: false, project })).data.incidents).toMatchObject([{ id: incident, close_reason: "paused" }]);
  });

  it("list_status_updates shows the latest first, a bounded number of them, and not which agent wrote one", async () => {
    const { key } = await agentKey({ [project]: ["read", "status"] });
    await callTool(key, "post_status_update", { incident, stage: "identified", body: "A disk is full." });
    const { data } = await callTool(key, "list_status_updates", { incident });
    expect(data).toEqual({
      updates: [
        { id: expect.any(String), incident_id: incident, stage: "identified", body: "A disk is full.", by: "agent", created_at: expect.any(String) },
        { id: expect.any(String), incident_id: incident, stage: "investigating", body: "Looking into it.", by: "agent", created_at: expect.any(String) },
      ],
      total: 2,
    });
    await env.DB.batch(Array.from({ length: 70 }, () =>
      env.DB.prepare("INSERT INTO incident_updates (id, incident_id, stage, body, created_at) VALUES (?, ?, 'monitoring', ?, ?)").bind(newId(), incident, "x".repeat(2000), now())));
    expect((await callTool(key, "list_status_updates", { incident })).data.updates).toHaveLength(20);
    const most = (await callTool(key, "list_status_updates", { incident, limit: 50 })).data;
    expect([most.updates.length, most.total, most.updates[0].by]).toEqual([50, 72, "owner"]);
    expect((await callTool(key, "list_status_updates", { incident, limit: 51 })).isError).toBe(true);
  });

  it("get_monitor_history shows response times and outages, and stays small however much happened", async () => {
    const { key } = await agentKey({ [project]: ["read"] });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await insert("checks", { monitor_id: site, checked_at: ago(10), ok: 1, status_code: 200, duration_ms: 120 });
    const one = (await callTool(key, "get_monitor_history", { monitor: site })).data.history;
    expect(one).toMatchObject({ step_seconds: 180, median_ms: 120, points: [{ ms: 120, checks: 1, failures: 0 }], outages: [{ to: null }], outages_total: 1 });

    const week = 7 * 24 * 60;
    await env.DB.batch(Array.from({ length: 1000 }, (_, i) =>
      env.DB.prepare("INSERT INTO checks (monitor_id, checked_at, ok, duration_ms) VALUES (?, ?, 1, 100)").bind(site, ago((i * week) / 1000 + 1))));
    await env.DB.batch(Array.from({ length: 80 }, (_, i) =>
      env.DB.prepare("INSERT INTO incidents (id, monitor_id, opened_at, closed_at, close_reason, cause) VALUES (?, ?, ?, ?, 'recovered', 'x')").bind(newId(), site, ago(i * 10 + 20), ago(i * 10 + 15))));
    const { data, raw } = await callTool(key, "get_monitor_history", { monitor: site, hours: 168 });
    expect(data.history.points.length).toBeGreaterThan(100);
    expect(data.history.points.length).toBeLessThanOrEqual(121);
    // The latest ones: the one still open is the last.
    expect(data.history.outages).toHaveLength(50);
    expect(data.history.outages.at(-1).to).toBeNull();
    expect(data.history.outages_total).toBe(81);
    expect(raw.length).toBeLessThan(64 * 1024);
  });

  it("rejects bad arguments with a clear tool error", async () => {
    const { key } = await agentKey({ [project]: PERMISSIONS });
    const before = await stored();
    const wrong: [name: string, args: Record<string, unknown>, says: RegExp][] = [
      ["get_monitor", {}, /monitor/],
      ["get_monitor", { monitor: site, raw: true }, /raw|additional/i],
      ["get_monitor_history", { monitor: site, hours: 5 }, /hours|enum/i],
      ["get_monitor_history", { monitor: job }, /Only an HTTP monitor/],
      ["list_incidents", { limit: "ten" }, /limit|integer/i],
      ["create_monitor", { project, type: "http", name: "x", url: "nope" }, /Not a URL/],
      ["create_monitor", { project, type: "http", name: "x", url: "https://x.example", cron: "* * * * *" }, /has no field "cron"/],
      ["create_monitor", { project, type: "callback", name: "x" }, /needs a schedule/],
      ["create_monitor", { project, type: "http", name: "x", url: "https://x.example", is_public: true }, /The public name is required/],
      ["update_monitor", { monitor: site, is_public: true }, /The public name is required/],
      ["update_monitor", { monitor: site, type: "callback" }, /type|additional/i],
      ["post_status_update", { incident, stage: "fine", body: "x" }, /stage|enum/i],
    ];
    for (const [name, args, says] of wrong) {
      const result = await callTool(key, name, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toMatch(says);
    }
    expect(await stored()).toBe(before);
  });

  it("hides unexpected errors behind a generic tool error and logs them", async () => {
    const { key } = await agentKey({ [project]: PERMISSIONS });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const realPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM incidents i")) throw new Error("D1_ERROR: secret table detail");
      return realPrepare(sql);
    });
    const result = await callTool(key, "list_incidents");
    expect(result.data.error).toEqual({ code: "internal", message: "Something went wrong" });
    expect(result.raw).not.toMatch(/D1_ERROR|secret/);
    expect(log).toHaveBeenCalled();
  });
});
