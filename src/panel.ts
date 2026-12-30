import { ownerFromRequest } from "./auth/access";
import type { Owner } from "./auth/actor";
import { OAUTH_PATHS } from "./auth/oauth";
import { connectPage } from "./connect-page";
import type { Env } from "./env";
import { respond } from "./page";

/*
 * The panel's policy: its own files and its own API, nothing else. No inline script or style is allowed.
 * React sets styles through the CSSOM, which this does not govern. img-src data: is for the small
 * images Vite may put into the CSS. worker-src and manifest-src are spelled out, though default-src covers
 * them, so that a later change to default-src cannot widen or break them unnoticed.
 */
export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": PANEL_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
};

const UNAUTHORIZED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Finch</title></head>
<body><h1>Sign in through Cloudflare Access</h1><p>This page is only available after signing in.</p></body>
</html>
`;

const BASE = "/admin";
/** Vite puts content-hashed files here; a browser can keep anything in it for good. */
const HASHED = "/assets/";
/** Private: they lie behind Access, so no cache on the way may hand them to somebody else. */
const IMMUTABLE = "private, max-age=31536000, immutable";

/**
 * What makes the panel an installable app. Their types are said here, not left to the asset server, and one
 * that is missing is a 404: index.html in its place would be taken for a broken service worker or manifest.
 * The worker needs no Service-Worker-Allowed: it lies in /admin/, which is as far as its scope may go.
 */
const APP_FILES: Record<string, string> = {
  "/sw.js": "text/javascript; charset=utf-8",
  "/manifest.webmanifest": "application/manifest+json; charset=utf-8",
  "/icons/icon-192.png": "image/png",
  "/icons/icon-512.png": "image/png",
  "/icons/icon-maskable-512.png": "image/png",
  "/icons/apple-touch-icon.png": "image/png",
};

const isHtml = (response: Response) => (response.headers.get("Content-Type") ?? "").startsWith("text/html");

/** A file of ui/dist by its path in there. */
function asset(request: Request, env: Env, path: string): Promise<Response> {
  // Set on the URL, not resolved against it: "//host" would name another host.
  const url = new URL(request.url);
  url.pathname = path;
  url.search = "";
  return env.ASSETS.fetch(new Request(url, { method: request.method, headers: request.headers }));
}

/**
 * Everything under /admin except /admin/api, behind the same Access check: the page where the owner
 * approves a Claude app, and the built panel. The Worker runs first for every request
 * (`run_worker_first` in wrangler.jsonc) and nothing else reads ASSETS, so no file of the panel is served
 * without this check or anywhere but under /admin/.
 *
 * The files lie in ui/dist without the prefix, which is taken off here. A path that is no file is one of
 * the panel's own routes and gets index.html.
 */
export async function servePanel(request: Request, env: Env): Promise<Response> {
  let owner: Owner;
  try {
    owner = await ownerFromRequest(request, env);
  } catch {
    // No reason given: whoever is asking has not signed in.
    return respond(request, 401, UNAUTHORIZED_PAGE, "text/html");
  }
  const { pathname } = new URL(request.url);
  if (pathname === OAUTH_PATHS.authorize) return connectPage(request, env, owner);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond(request, 405, "Method not allowed\n", "text/plain", { Allow: "GET, HEAD" });
  }
  if (pathname === BASE) return respond(request, 302, "", "text/plain", { Location: `${BASE}/` });

  const path = pathname.slice(BASE.length);
  let response = await asset(request, env, path);
  // The asset server tidies some paths with a redirect ("/index.html" to "/") that knows nothing of /admin.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel();
    response = await asset(request, env, "/");
  }
  const hashed = path.startsWith(HASHED);
  // A missing script is a 404. The panel's HTML in its place would fail in confusing ways.
  const type = Object.hasOwn(APP_FILES, path) ? APP_FILES[path] : undefined;
  if ((hashed || type !== undefined) && isHtml(response)) {
    await response.body?.cancel();
    return respond(request, 404, "Not found\n", "text/plain");
  }
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (type !== undefined && response.ok) headers.set("Content-Type", type);
  headers.set("Cache-Control", hashed && response.ok ? IMMUTABLE : "no-cache");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
