import type { Env } from "../env";

/*
 * Finch's mark, as the tab's icon and the icon of the installed panel. Public, unlike the rest of the panel's
 * files: a phone fetches a Home Screen icon, and the system a notification's, without the owner's Access
 * session, and behind Access they got the sign-in page (docs/cloudflare-notes.md, "Installable panel"). They are
 * the same picture for every deploy and say nothing about this one.
 */

/** Exactly these, by their path in ui/dist, which is also their URL. A new icon has to be added here. */
const ICONS: Record<string, string> = {
  "/icons/finch.svg": "image/svg+xml",
  "/icons/icon-192.png": "image/png",
  "/icons/icon-512.png": "image/png",
  "/icons/icon-maskable-512.png": "image/png",
  "/icons/apple-touch-icon.png": "image/png",
};

/** Not hashed, so not for good: a new mark shows within the hour. */
const CACHE = "public, max-age=3600";

const plain = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...headers } });

/**
 * The only reader of ASSETS besides the panel (src/panel.ts), and the only one without the Access check. It asks
 * for nothing but the paths above, so no other file of the panel can be had here, whatever the path says.
 */
export async function icon(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const type = Object.hasOwn(ICONS, pathname) ? ICONS[pathname] : undefined;
  if (type === undefined) return plain(404, "Not found\n");
  if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed\n", { Allow: "GET, HEAD" });

  const url = new URL(request.url);
  url.search = "";
  // Only what makes a 304 possible is passed on: no cookie, no Access token.
  const headers = new Headers();
  const etag = request.headers.get("If-None-Match");
  if (etag) headers.set("If-None-Match", etag);
  const response = await env.ASSETS.fetch(new Request(url, { method: request.method, headers }));
  // A file that is missing comes back as index.html (the panel's router), which is never given out here.
  if (response.status !== 200 && response.status !== 304) {
    await response.body?.cancel();
    return plain(404, "Not found\n");
  }
  if (response.status === 200 && (response.headers.get("Content-Type") ?? "").startsWith("text/html")) {
    await response.body?.cancel();
    return plain(404, "Not found\n");
  }
  const out = new Headers({ "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": CACHE });
  const tag = response.headers.get("ETag");
  if (tag) out.set("ETag", tag);
  return new Response(response.body, { status: response.status, headers: out });
}
