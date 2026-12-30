import { type Context, Hono } from "hono";
import type { Actor } from "../auth/actor";
import { agentFromKey } from "../auth/bearer";
import { HTTPS_ONLY, issuerFor } from "../auth/oauth";
import type { Env } from "../env";
import { readLimited } from "../lib/body";
import { onlyFields } from "../lib/input";
import { AppError } from "../lib/util";
import { getAttention } from "../services/attention";
import type { Deps } from "../services/deps";
import { getHistory } from "../services/history";
import { getMonitor } from "../services/monitors";
import { checkNow, endMonitorDeployment, endProjectDeployment, startMonitorDeployment, startProjectDeployment } from "../services/operate";
import { resolveProject } from "../services/projects";
import { answerError, errorBody, parseObject } from "./http";

/*
 * /api/v1: a few operations for scripts, chiefly a deploy script that wants one curl. Outside Access;
 * the caller brings a Finch key, as at /mcp, and the services check what it may do. A project is
 * addressed by its slug or its id.
 *
 * No cookie or other thing a browser adds by itself counts here, so there is nothing for another site
 * to ride on, and a body is JSON whatever its Content-Type says: plain `curl -d` calls it a form.
 */

type V1Env = { Bindings: Env; Variables: { actor: Actor } };
type Ctx = Context<V1Env>;

const MAX_BODY_BYTES = 16 * 1024;

export const v1 = new Hono<V1Env>().basePath("/api/v1");

v1.use("*", async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

// Before anything else, unknown paths included: without a key there is nothing here to see.
v1.use("*", async (c, next) => {
  if (!issuerFor(c.req.raw)) return c.json(errorBody("https_required", HTTPS_ONLY), 403);
  const { actor } = await agentFromKey(c.req.raw, c.env);
  if (!actor) {
    c.header("WWW-Authenticate", 'Bearer realm="finch"');
    return c.json(errorBody("unauthorized", "Send a Finch key that is not revoked, as Authorization: Bearer <key>"), 401);
  }
  c.set("actor", actor);
  await next();
});

v1.onError(answerError);
v1.notFound((c) => c.json(errorBody("not_found", "No such API route"), 404));

/** `{"minutes": 10}`, or no body at all for the default. */
async function minutes(c: Ctx): Promise<unknown> {
  const text = await readLimited(c.req.raw, MAX_BODY_BYTES);
  if (text === null) throw new AppError(413, "too_large", `The request body is at most ${MAX_BODY_BYTES} bytes`);
  const body = parseObject(text);
  onlyFields(body, ["minutes"], "A deployment");
  return body.minutes;
}

function deps(c: Ctx): Deps {
  const colo = c.req.raw.cf?.colo;
  return { defer: (work) => c.executionCtx.waitUntil(work), colo: typeof colo === "string" ? colo : null };
}

const projectId = async (c: Ctx): Promise<string> => (await resolveProject(c.env, c.get("actor"), c.req.param("project"))).id;

v1.get("/projects/:project/attention", async (c) => c.json(await getAttention(c.env, c.get("actor"), { project_id: await projectId(c) })));
v1.post("/projects/:project/deployment", async (c) =>
  c.json({ project: await startProjectDeployment(c.env, c.get("actor"), await projectId(c), await minutes(c)) }),
);
v1.delete("/projects/:project/deployment", async (c) => c.json({ project: await endProjectDeployment(c.env, c.get("actor"), await projectId(c)) }));

v1.get("/monitors/:id", async (c) => c.json({ monitor: await getMonitor(c.env, c.get("actor"), c.req.param("id")) }));
v1.get("/monitors/:id/history", async (c) => {
  const hours = c.req.query("hours");
  return c.json({ history: await getHistory(c.env, c.get("actor"), c.req.param("id"), hours ? Number(hours) : undefined) });
});
v1.post("/monitors/:id/check", async (c) => {
  const result = await checkNow(c.env, c.get("actor"), c.req.param("id"), deps(c));
  return c.json("monitor" in result ? result : { monitor: result });
});
v1.post("/monitors/:id/deployment", async (c) =>
  c.json({ monitor: await startMonitorDeployment(c.env, c.get("actor"), c.req.param("id"), await minutes(c)) }),
);
v1.delete("/monitors/:id/deployment", async (c) => c.json({ monitor: await endMonitorDeployment(c.env, c.get("actor"), c.req.param("id")) }));
