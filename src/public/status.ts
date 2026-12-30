import type { Env } from "../env";
import { SECOND } from "../lib/time";
import { sha256Hex } from "../lib/util";
import { respond } from "../page";
import { clock, type Deps } from "../services/deps";
import { getStatusPage, type StatusPage } from "../services/status-page";
import { renderFeed } from "./status-feed";
import { renderPage, styleHash } from "./status-html";

/*
 * /status/<slug>, /status/<slug>.json and /status/<slug>/feed.xml: one StatusPage in three forms, for
 * anyone. What they may show is decided in services/status-page.ts, not here.
 */

/** Seconds from when a page is made to when nobody is served it any more: Finch's cache and the browser's together. */
export const MAX_AGE = 30;
/** Finch's own cache, apart from the zone's, where other things could answer for the same address. */
const CACHE = "finch-status";
/** On a stored answer only: when it was made. */
const MADE_AT = "X-Finch-Made-At";

/** `cache: null` turns the stored copies off. */
export type StatusDeps = Deps & { cache?: null };

const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title></head>
<body><h1>Not found</h1><p>There is no status page here.</p></body>
</html>
`;

interface Form {
  type: string;
  render: (page: StatusPage, address: string) => string;
}
const HTML: Form = { type: "text/html", render: renderPage };
const FORMS: [suffix: string, form: Form][] = [
  [".json", { type: "application/json", render: (page) => JSON.stringify(page) }],
  ["/feed.xml", { type: "application/atom+xml", render: renderFeed }],
];

/** No script and nothing from anywhere. The one <style> is allowed by its hash; the icon is a data: image. */
const policy = async () =>
  `default-src 'none'; style-src '${await styleHash()}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** Cloudflare makes an ETag weak when it compresses, so W/ is no difference. */
const matches = (header: string | null, etag: string) =>
  header !== null && header.split(",").some((one) => one.trim() === "*" || one.trim().replace(/^W\//, "") === etag);

function answer(request: Request, status: number, body: BodyInit | null, headers: Headers): Response {
  const etag = (headers.get("ETag") ?? "").replace(/^W\//, "");
  if (etag && matches(request.headers.get("If-None-Match"), etag)) {
    headers.delete("Content-Type");
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, { status, headers });
}

/** The stored copy, for as long as it has left. Its age is judged here and not left to the cache's settings. */
async function stored(request: Request, cache: Cache, key: string, now: number): Promise<Response | null> {
  const hit = await cache.match(key);
  if (!hit) return null;
  const age = Math.ceil((now - Number(hit.headers.get(MADE_AT) ?? NaN)) / SECOND);
  if (!(age >= 0 && age < MAX_AGE)) {
    await hit.body?.cancel();
    return null;
  }
  // What the cache adds. A browser would take the age off a second time by an old Date.
  const headers = new Headers(hit.headers);
  for (const name of [MADE_AT, "Age", "Date", "Expires", "Content-Length", "CF-Cache-Status"]) headers.delete(name);
  headers.set("Cache-Control", `public, max-age=${MAX_AGE - age}`);
  return answer(request, hit.status, hit.body, headers);
}

export async function statusPage(request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">, deps: StatusDeps = {}): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond(request, 405, "Method not allowed\n", "text/plain", { Allow: "GET, HEAD" });
  }
  const { origin, pathname } = new URL(request.url);
  const path = pathname.slice("/status/".length);
  // Never repeats the slug, nor says what kind of nothing is there.
  const none = () => respond(request, 404, NOT_FOUND_PAGE, "text/html");
  if (!path) return none();
  const [suffix, form] = FORMS.find(([end]) => path.endsWith(end)) ?? ["", HTML];
  const slug = path.slice(0, path.length - suffix.length);

  try {
    const now = clock(deps);
    // Without the query string, which changes nothing.
    const key = `${origin}${pathname}`;
    const cache = deps.cache === null ? null : await caches.open(CACHE);
    const hit = cache && (await stored(request, cache, key, now));
    if (hit) return hit;

    const page = await getStatusPage(env, slug, deps);
    if (!page) return none();
    const body = form.render(page, `${origin}/status/${slug}`);
    // Of the content, in which nothing depends on the moment it is made.
    const etag = `"${(await sha256Hex(body)).slice(0, 32)}"`;
    const fresh = respond(new Request(key), 200, body, form.type, {
      ...(form === HTML ? { "Content-Security-Policy": await policy() } : {}),
      "Cache-Control": `public, max-age=${MAX_AGE}`,
      ETag: etag,
    });
    if (cache) {
      const headers = new Headers(fresh.headers);
      headers.set(MADE_AT, String(now));
      const put = cache.put(key, new Response(body, { headers })).catch((error: unknown) => console.error("A status page could not be stored", error));
      if (ctx) ctx.waitUntil(put);
      else await put;
    }
    return answer(request, 200, body, new Headers(fresh.headers));
  } catch (error) {
    console.error("A status page could not be made", error);
    return respond(request, 503, "This page is not available right now. Try again in a minute.\n", "text/plain", { "Retry-After": "30" });
  }
}
