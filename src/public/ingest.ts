import type { Env } from "../env";
import { recordPing } from "../services/callbacks";

type RecordPing = (env: Env, ingestId: string) => Promise<void>;

/**
 * /in/<id>, where scheduled jobs report that they ran. Public, with no key beyond the id. The caller
 * is a cron job that must never fail because of Finch, and the answer must not say whether an id
 * exists: so it is always this same empty 200, for any id, any method and any internal error.
 * The answer does not wait for the recording either: that goes on in ctx.waitUntil, so a caller that
 * gives up early loses nothing. One slash after the id is ignored, as people paste URLs with one.
 */
export async function ingest(
  request: Request,
  env: Env,
  record: RecordPing = (env, id) => recordPing(env, id),
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const work = (async () => {
    try {
      const id = new URL(request.url).pathname.slice("/in/".length).replace(/\/$/, "");
      if (id && !id.includes("/") && (request.method === "GET" || request.method === "POST")) await record(env, id);
    } catch (error) {
      // Without the id: it is the only secret a caller has.
      console.error("Ingest failed", error);
    }
  })();
  if (ctx) ctx.waitUntil(work);
  else await work;
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
