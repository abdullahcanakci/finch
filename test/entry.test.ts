import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { PANEL_CSP } from "../src/panel";
import { runDueChecks } from "../src/services/checks";
import { runDaily } from "../src/services/daily";
import { ALERT_RETRIES, ALERTS_QUEUE, CHECKS_CRON, DAILY_CRON, DEAD_ALERTS_QUEUE, JOBS } from "../src/services/schedule";
import { accessEnv, call, json, ORIGIN, OWNER_EMAIL } from "./api-helpers";
import { PERMISSIONS } from "../src/auth/actor";
import { insertChannel, log } from "./alert-helpers";
import { env, insert, insertMonitor, insertProject, newId, now } from "./helpers";
import { agentKey } from "./mcp-helpers";

/** Access not configured: a route that reaches the Access check answers 401 whatever it is sent. */
const noAccess: Env = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: undefined };

const PUBLIC: [path: string, status: number][] = [
  ["/", 302],
  ["/in/some-id", 200],
  ["/status/some-project", 404],
  ["/status", 404],
  ["/mcp", 405],
  ["/mcp/", 404],
  ["/mcp/x", 404],
  ["/api/v1", 401],
  ["/api/v1/", 401],
  ["/api/v1/monitors/x", 401],
  ["/api/v1x", 404],
  ["/api", 404],
  ["/api/v2", 404],
  ["/oauth/token", 405],
  ["/oauth/register", 405],
  ["/oauth/authorize", 404],
  ["/oauth/token/x", 404],
  ["/.well-known/oauth-authorization-server", 200],
  ["/.well-known/oauth-protected-resource", 200],
  ["/.well-known/oauth-protected-resource/mcp", 200],
  ["/.well-known/oauth-protected-resource/admin", 404],
  ["/favicon.ico", 404],
  // The panel's files exist under these names in the assets directory. Outside /admin they are nothing.
  ["/index.html", 404],
  ["/assets/app-test1234.js", 404],
  ["/finch.svg", 404],
  // Finch's mark is public, and only that (icons.test.ts).
  ["/icons/icon-192.png", 200],
  ["/icons/index.html", 404],
  ["/icons", 404],
  ["/iconsx", 404],
  ["/monitors/abc", 404],
  // Lookalikes of a prefix are not the prefix.
  ["/administrator", 404],
  ["/admin.", 404],
  ["/Admin", 404],
  ["/%61dmin", 404],
  ["//admin", 404],
  ["/index", 404],
  ["/statuses", 404],
  ["/mcpx", 404],
];

/** In the page of test/fixtures/panel. */
const PANEL = "Finch test panel";
const ADMIN = ["/admin", "/admin/", "/admin/monitors/abc", "/admin/oauth/authorize/x", "/admin/mcp", "/admin/oauth/token", "/admin/apix", "/admin//api/health"];
const ADMIN_API = ["/admin/api", "/admin/api/", "/admin/api/health", "/admin/api/agents", "/admin/api/v1/monitors/x", "/admin/api/no-such-route"];

describe("routing", () => {
  it("answers every public path the same with a token, without one, and with Access not configured", async () => {
    for (const [path, status] of PUBLIC) {
      const signedIn = await call(path);
      const anonymous = await call(path, { auth: false });
      const unconfigured = await call(path, { auth: false, env: noAccess });
      const body = await signedIn.text();
      expect(signedIn.status, path).toBe(status);
      for (const response of [anonymous, unconfigured]) {
        expect(response.status, path).toBe(status);
        expect(await response.text(), path).toBe(body);
      }
      // Neither the panel nor its sign-in page.
      expect(body, path).not.toContain("panel");
      expect(body, path).not.toContain("Access");
    }
  });

  it("redirects / to the panel", async () => {
    const response = await call("/", { auth: false });
    expect(response.headers.get("Location")).toBe(`${ORIGIN}/admin/`);
  });

  it("answers any status page slug with one fixed 404 page", async () => {
    const pages = await Promise.all(["/status/a", "/status/some-project", "/status/a/b", "/status/%3Cscript%3E"].map((path) => call(path, { auth: false })));
    const bodies = await Promise.all(pages.map((page) => page.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("There is no status page here");
    for (const page of pages) {
      expect(page.status).toBe(404);
      expect(page.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    }
  });

  it("serves nothing under /admin without Access, whatever the method, and takes no Finch key for it", async () => {
    const { key } = await agentKey({ "*": PERMISSIONS });
    for (const path of [...ADMIN, ...ADMIN_API, "/admin/oauth/authorize", "/admin/oauth/authorize?client_id=x"]) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
        for (const options of [{ auth: false as const }, { auth: "not-a-jwt" }, { env: noAccess }, { auth: false as const, headers: { Authorization: `Bearer ${key}` } }, { auth: key }]) {
          const response = await call(path, { method, ...options });
          expect(response.status, `${method} ${path}`).toBe(401);
          const body = await response.text();
          expect(body).not.toContain(PANEL);
          expect(body).not.toContain(OWNER_EMAIL);
        }
      }
    }
  });

  it("serves the panel under /admin to the owner", async () => {
    // Without its slash it is sent on to /admin/ (test/panel.test.ts).
    for (const path of ADMIN.filter((path) => path !== "/admin")) {
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("Cache-Control")).toBe("no-cache");
      expect(response.headers.get("Content-Security-Policy")).toBe(PANEL_CSP);
      expect(await response.text(), path).toContain(PANEL);
    }
    const post = await call("/admin/", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("serves the API under /admin/api, with a JSON 404 for an unknown route", async () => {
    const health = await json("/admin/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, email: OWNER_EMAIL });
    const missing = await json("/admin/api/no-such-route");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("not_found");
  });
});

describe("scheduled()", () => {
  const run = async (cron: string) => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron, scheduledTime: new Date() }), accessEnv, ctx);
    await waitOnExecutionContext(ctx);
  };

  it("has a job for exactly the triggers in wrangler.jsonc", () => {
    expect(Object.keys(JOBS).sort()).toEqual((JSON.parse(env.TEST_CRONS) as string[]).sort());
    expect(JOBS[CHECKS_CRON]).toBe(runDueChecks);
    expect(JOBS[DAILY_CRON]).toBe(runDaily);
  });

  it("runs both, and fails on a trigger it does not know", async () => {
    await run(CHECKS_CRON);
    await run(DAILY_CRON);
    await expect(run("0 0 1 1 *")).rejects.toThrow("No job for the cron trigger");
  });
});

describe("queue()", () => {
  const handle = async (queue: string, body: unknown) => {
    const ctx = createExecutionContext();
    const batch = createMessageBatch(queue, [{ id: "message", timestamp: new Date(), attempts: 1, body }]);
    await worker.queue(batch, accessEnv, ctx);
    return getQueueResult(batch, ctx);
  };

  it("has the names and the retries of wrangler.jsonc, whose consumers are both this Worker", () => {
    const { producers, consumers } = JSON.parse(env.TEST_QUEUES) as {
      producers: { binding: string; queue: string }[];
      consumers: { queue: string; max_retries?: number; dead_letter_queue?: string }[];
    };
    expect(producers).toEqual([{ binding: "ALERTS", queue: ALERTS_QUEUE }]);
    expect(consumers.map(({ queue }) => queue)).toEqual([ALERTS_QUEUE, DEAD_ALERTS_QUEUE]);
    expect(consumers[0]).toMatchObject({ max_retries: ALERT_RETRIES, dead_letter_queue: DEAD_ALERTS_QUEUE });
  });

  it("answers real messages: a retry with its delay, one for the dead letters, and an ack for what is final", async () => {
    const monitor = await insertMonitor(await insertProject(), { state: "down" });
    const channel_id = await insertChannel("email", { config: '{"to":"owner@finch.example","from":"alerts@finch.example"}' });
    const incident = newId();
    await insert("incidents", { id: incident, monitor_id: monitor, opened_at: now(), cause: "HTTP 500" });
    await insert("alert_log", { id: "alert", monitor_id: monitor, subject: incident, event: "down", channel_id, step: 0, created_at: now() });
    const deliver = async (code: string, attempts: number) => {
      const ctx = createExecutionContext();
      const batch = createMessageBatch(ALERTS_QUEUE, [{ id: "message", timestamp: new Date(), attempts, body: { alert: "alert" } }]);
      const EMAIL = { send: async () => { throw Object.assign(new Error("no"), { code }); } } as unknown as SendEmail;
      // The result says which messages are retried, not after how long.
      const retry = vi.spyOn(batch.messages[0]!, "retry");
      await worker.queue(batch, { ...accessEnv, EMAIL }, ctx);
      const { explicitAcks, retryMessages } = await getQueueResult(batch, ctx);
      return { acks: explicitAcks, retries: retryMessages.map(({ msgId }) => msgId), asked: retry.mock.calls };
    };
    expect(await deliver("E_RATE_LIMIT_EXCEEDED", 1)).toEqual({ acks: [], retries: ["message"], asked: [[{ delaySeconds: 30 }]] });
    expect(await deliver("E_RATE_LIMIT_EXCEEDED", ALERT_RETRIES + 1)).toEqual({ acks: [], retries: ["message"], asked: [[]] });
    expect(await deliver("E_RECIPIENT_NOT_ALLOWED", 1)).toEqual({ acks: ["message"], retries: [], asked: [] });
    expect(await log("id = 'alert'")).toMatchObject([{ status: "failed", attempts: 3 }]);
  });

  it("acknowledges what it has no row for, or cannot read, and fails on a queue it does not know", async () => {
    for (const queue of [ALERTS_QUEUE, DEAD_ALERTS_QUEUE]) {
      for (const body of [{ alert: "no-such-row" }, {}, null, "x", { alert: 1 }]) {
        expect(await handle(queue, body)).toMatchObject({ outcome: "ok", explicitAcks: ["message"], retryMessages: [] });
      }
    }
    await expect(handle("another-queue", { alert: "x" })).rejects.toThrow('No consumer for the queue "another-queue"');
  });
});
