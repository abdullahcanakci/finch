import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS, type Permission } from "../src/auth/actor";
import { generateKey } from "../src/auth/keys";
import { revokeAgent } from "../src/services/agents";
import { createMonitor, getMonitor } from "../src/services/monitors";
import { alertWorld, insertChannel, wipeAlerts } from "./alert-helpers";
import { json, token } from "./api-helpers";
import { callback, count, dump, env, insert, insertMonitor, insertProject, newId, now, owner } from "./helpers";
import { agentKey } from "./mcp-helpers";

const CONFIG = '{"url":"https://site.example/","method":"GET","expected_status":"200-299","body_contains":null,"timeout_seconds":10,"failure_threshold":2,"watch_certificate":false}';
const V1 = "/api/v1";

/** As curl would: a key, and with `-d` a body that calls itself a form. */
const api = (key: string | null, method: string, path: string, rawBody?: string) =>
  json(`${V1}${path}`, {
    method, rawBody, auth: false,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(rawBody === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) },
  });

let project: string;
let other: string;
let site: string;
let job: string;
let foreign: string;
beforeEach(async () => {
  await wipeAlerts();
  project = await insertProject({ name: "Shop", slug: "shop" });
  other = await insertProject({ name: "Sentinel other project", slug: "other" });
  site = await insertMonitor(project, { type: "http", interval_seconds: 60, name: "Site", config: CONFIG, state_since: now() });
  job = await insertMonitor(project, callback({ name: "Job", ingest_id: "sentinel-ingest" }));
  foreign = await insertMonitor(other, callback({ name: "Sentinel other monitor", ingest_id: "sentinel-other-ingest" }));
  // Turned off, so that the real queue has nothing to send.
  await insertChannel("email", { config: JSON.stringify({ to: "sentinel@finch.example", from: "sentinel@finch.example" }), enabled: 0 });
  await insert("push_subscriptions", { id: newId(), endpoint: "https://push.example/sentinel", p256dh: "x", auth: "x", created_at: now() });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ROUTES: [method: string, path: (projectRef: string, monitor: string) => string, needs: Permission][] = [
  ["GET", (ref) => `/projects/${ref}/attention`, "read"],
  ["POST", (ref) => `/projects/${ref}/deployment`, "operate"],
  ["DELETE", (ref) => `/projects/${ref}/deployment`, "operate"],
  ["GET", (_, monitor) => `/monitors/${monitor}`, "read"],
  ["GET", (_, monitor) => `/monitors/${monitor}/history`, "read"],
  ["POST", (_, monitor) => `/monitors/${monitor}/check`, "operate"],
  ["POST", (_, monitor) => `/monitors/${monitor}/deployment`, "operate"],
  ["DELETE", (_, monitor) => `/monitors/${monitor}/deployment`, "operate"],
];
const stored = async () => (await dump()).replace(/"last_used_at":("[^"]*"|null)/g, "");

describe("/api/v1", () => {
  it("a deploy script's one request silences a project for ten minutes, and what still fails afterwards opens its incident", async () => {
    await wipeAlerts();
    const w = alertWorld("2027-03-01T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: w.clock.now() });
    await insertChannel("email");
    const shop = await insertProject({ slug: "shop" });
    const { id } = await createMonitor(env, owner(), { type: "http", name: "Site", url: "https://site.example/", project_id: shop }, w.deps);
    const { key } = await agentKey({ [shop]: ["operate"] }, "deploy");
    const started = await api(key, "POST", "/projects/shop/deployment", '{"minutes": 10}');
    expect(started).toMatchObject({ status: 200, body: { project: { slug: "shop", deploying_until: "2027-03-01T12:10:00.000Z" } } });

    w.status = 502;
    await w.minute(9); // 12:01 to 12:09
    expect(await count("checks", "ok = 0 AND deploying = 1")).toBe(9);
    expect(await count("incidents")).toBe(0);
    expect(await count("alert_log")).toBe(0);
    await w.minute(2); // 12:10 and 12:11: over, and still failing
    expect(await getMonitor(env, owner(), id, w.deps)).toMatchObject({ state: "down", incidents: [{ closed_at: null }] });
    expect(w.take()).toEqual(["email down"]);
  });

  it("DELETE ends it; without a body it lasts ten minutes; a project goes by slug or id", async () => {
    const { key } = await agentKey({ [project]: ["operate"] });
    for (const ref of ["shop", project]) {
      const started = await api(key, "POST", `/projects/${ref}/deployment`);
      expect(Date.parse(started.body.project.deploying_until) - Date.now()).toBeGreaterThan(9 * 60_000);
      expect((await api(key, "DELETE", `/projects/${ref}/deployment`)).body.project.deploying_until).toBeNull();
    }
  });

  it("operates and reads one monitor, and a project's attention list", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate"] });
    expect((await api(key, "POST", `/monitors/${site}/deployment`, '{"minutes":1}')).body.monitor.deployment.scope).toBe("monitor");
    expect((await api(key, "DELETE", `/monitors/${site}/deployment`)).body.monitor.deployment).toBeNull();
    expect((await api(key, "POST", `/monitors/${site}/check`)).body).toMatchObject({ check: { ok: true }, monitor: { state: "up" } });
    expect((await api(key, "GET", `/monitors/${site}`)).body.monitor).toMatchObject({ name: "Site", checks: [{ ok: true }] });
    expect((await api(key, "GET", "/projects/shop/attention")).body.quiet).toEqual(expect.arrayContaining([expect.objectContaining({ monitor_id: site })]));
  });

  it("refuses bad input", async () => {
    const { key } = await agentKey({ [project]: ["operate"] });
    for (const [body, status] of [['{"minutes":61}', 400], ['{"minutes":"10"}', 400], ['{"minuts":10}', 400], ["minutes=10", 400], ["[]", 400], [`"${"x".repeat(17_000)}"`, 413]] as const) {
      expect((await api(key, "POST", "/projects/shop/deployment", body)).status, body.slice(0, 20)).toBe(status);
    }
    expect((await api(key, "GET", "/projects/shop")).status).toBe(404);
  });

  it("takes a Finch key and nothing else, on every path", async () => {
    const access = await token();
    for (const [method, path] of [...ROUTES.map(([method, path]) => [method, path("shop", site)] as const), ["GET", ""] as const, ["GET", "/nope"] as const]) {
      for (const headers of [{}, { "Cf-Access-Jwt-Assertion": access }, { Authorization: `Bearer ${access}` }, { Authorization: `Bearer ${generateKey()}` }] as Record<string, string>[]) {
        const { status, body, response } = await json(V1 + path, { method, headers, auth: false });
        expect(status, `${method} ${path}`).toBe(401);
        expect(body.error.code).toBe("unauthorized");
        expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="finch"');
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    }
  });

  it("refuses plain http on a real host, whatever the credential; localhost works", async () => {
    const { key } = await agentKey({ [project]: ["read"] });
    const headers = { Authorization: `Bearer ${key}` };
    const refused = await json(`${V1}/monitors/${site}`, { headers, auth: false, origin: "http://finch.example" });
    expect([refused.status, refused.body.error.code]).toEqual([403, "https_required"]);
    expect((await json(`${V1}/monitors/${site}`, { auth: false, origin: "http://finch.example" })).status).toBe(403);
    expect((await json(`${V1}/monitors/${site}`, { headers, auth: false, origin: "http://localhost:8787" })).status).toBe(200);
  });

  it("refuses a revoked agent on the very next request", async () => {
    const { key, agentId } = await agentKey({ [project]: ["read"] });
    expect((await api(key, "GET", `/monitors/${site}`)).status).toBe(200);
    await revokeAgent(env, owner(), agentId);
    expect((await api(key, "GET", `/monitors/${site}`)).status).toBe(401);
  });

  it("needs the permission in that project, and says the same of another project's things and of nothing", async () => {
    for (const [method, path, needs] of ROUTES) {
      const what = `${method} ${path("shop", site)}`;
      const here = await agentKey({ [project]: PERMISSIONS.filter((permission) => permission !== needs), [other]: PERMISSIONS });
      const elsewhere = await agentKey({ [other]: PERMISSIONS });
      const before = await stored();
      expect((await api(here.key, method, path("shop", site))).status, what).toBe(403);
      const refused = await api(elsewhere.key, method, path("shop", site));
      const missing = await api(elsewhere.key, method, path("nope", newId()));
      expect(refused.status, what).toBe(404);
      expect(refused.body, what).toEqual(missing.body);
      expect(await stored(), what).toBe(before);
    }
  });

  it("shows nothing of another project, and no ingest path without manage", async () => {
    const { key } = await agentKey({ [project]: ["read", "operate"] });
    for (const [method, path] of ROUTES) {
      for (const [ref, monitor] of [["shop", job], [project, site], ["other", foreign]] as const) {
        const { response, body } = await api(key, method, path(ref, monitor));
        expect(JSON.stringify(body), `${method} ${response.url}`).not.toMatch(/sentinel/i);
      }
    }
    const manager = await agentKey({ [project]: ["read", "manage"] });
    expect((await api(manager.key, "GET", `/monitors/${job}`)).body.monitor.ingest_path).toBe("/in/sentinel-ingest");
  });

  it("answers an agent that may not read with a receipt", async () => {
    const { key } = await agentKey({ [project]: ["operate"] });
    expect((await api(key, "POST", `/monitors/${site}/check`)).body).toEqual({ monitor: { id: site, ok: true } });
  });
});
