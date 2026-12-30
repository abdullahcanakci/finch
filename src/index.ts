import { api } from "./api/app";
import { v1 } from "./api/v1";
import { OAUTH_PUBLIC_PATHS } from "./auth/oauth";
import { oauthEndpoint } from "./auth/oauth-endpoints";
import type { Env } from "./env";
import { mcpEndpoint } from "./mcp/endpoint";
import { servePanel } from "./panel";
import { icon } from "./public/icons";
import { ingest } from "./public/ingest";
import { statusPage } from "./public/status";
import { handleQueue } from "./services/delivery";
import { JOBS } from "./services/schedule";

const notFound = () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });

/** True for the prefix itself and anything below it, not for lookalikes such as /administrator. */
const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

export default {
  /**
   * Routes by prefix. Only /admin is behind Cloudflare Access, and both of its branches verify the
   * Access token themselves before anything else. Everything outside it is public or takes
   * Finch's own credentials: agents bring Finch keys or OAuth tokens, not Access tokens. The OAuth
   * endpoints outside /admin are exactly OAUTH_PUBLIC_PATHS; the page where the owner approves an app
   * is under it. /icons is Finch's mark and nothing else of the panel (src/public/icons.ts). Nothing falls
   * through to /admin; an unknown path is a 404.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (under(pathname, "/in")) return ingest(request, env, undefined, ctx);
    if (under(pathname, "/status")) return statusPage(request, env, ctx);
    if (under(pathname, "/admin/api")) return api.fetch(request, env, ctx);
    if (under(pathname, "/admin")) return servePanel(request, env);
    if (under(pathname, "/icons")) return icon(request, env);
    if (pathname === "/mcp") return mcpEndpoint(request, env, ctx);
    if (under(pathname, "/api/v1")) return v1.fetch(request, env, ctx);
    if (OAUTH_PUBLIC_PATHS.includes(pathname)) return oauthEndpoint(request, env, ctx);
    if (pathname === "/") return Response.redirect(new URL("/admin/", request.url).href, 302);
    return notFound();
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const job = JOBS[controller.cron];
    // Thrown, so a trigger that does not match shows as a failed run and not as a quiet success.
    if (!job) throw new Error(`No job for the cron trigger "${controller.cron}"`);
    await job(env);
  },

  async queue(batch: MessageBatch<unknown>, env: Env, _ctx: ExecutionContext): Promise<void> {
    await handleQueue(batch, env);
  },
} satisfies ExportedHandler<Env>;
