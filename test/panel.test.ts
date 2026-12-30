import { describe, expect, it, vi } from "vitest";
import { accessEnv, call, ORIGIN, token } from "./api-helpers";
import { env } from "./helpers";

/*
 * The ASSETS binding here is the real one Miniflare builds from wrangler.jsonc's `assets`, pointed
 * at test/fixtures/panel by vitest.config.ts, so these tests need no panel build. Which paths lead here at
 * all, and that none does without Access, is in entry.test.ts.
 */

/** Written out, not imported: a change to the policy has to be made here as well, on purpose. */
const PANEL_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; " +
  "manifest-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const MARKER = "Finch test panel";
const SCRIPT = "/admin/assets/app-test1234.js";
const APP_FILES = [
  ["/admin/sw.js", "text/javascript; charset=utf-8", "finch test worker"],
  ["/admin/manifest.webmanifest", "application/manifest+json; charset=utf-8", "Finch test manifest"],
] as const;
const FILES = ["/admin/", "/admin/index.html", "/admin/monitors/abc", SCRIPT, "/admin/icons/finch.svg", ...APP_FILES.map(([path]) => path)];

describe("panel", () => {
  it("without an Access token answers the 401 page and none of the panel", async () => {
    const wrongAudience = await token({ aud: "another-app" });
    for (const path of [...FILES, "/admin"]) {
      for (const auth of [false, "not-a-jwt", wrongAudience] as const) {
        const response = await call(path, { auth });
        expect(response.status, path).toBe(401);
        expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        const body = await response.text();
        expect(body).toContain("Sign in through Cloudflare Access");
        expect(body).not.toContain(MARKER);
        expect(body).not.toContain("<script");
      }
    }
  });

  it("does not even look at the panel's files for anybody else, or for a path outside /admin", async () => {
    const ASSETS = { fetch: vi.fn(async () => new Response("leaked")) } as unknown as Fetcher;
    const spied = { ...accessEnv, ASSETS };
    for (const path of FILES) await call(path, { auth: false, env: spied });
    for (const path of ["/", "/index.html", "/assets/app-test1234.js", "/finch.svg", "/icons/index.html", "/icons/../index.html", "/icons/no-such.png", "/monitors/abc", "/administrator", "/status/assets/app-test1234.js", "/in/index.html", "/admin/api/index.html", "/sw.js", "/manifest.webmanifest", "/status/sw.js"]) {
      const response = await call(path, { env: spied });
      expect(await response.text(), path).not.toContain("leaked");
    }
    expect(ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("serves index.html with the security headers and no-cache, also for a deep link and by its own name", async () => {
    for (const path of ["/admin/", "/admin/monitors/abc", "/admin/monitors/new?type=callback", "/admin/index.html", "/admin/assets", "/admin//elsewhere.example/x"]) {
      const response = await call(path, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } });
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain(MARKER);
      expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        "content-security-policy": PANEL_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "cross-origin-opener-policy": "same-origin",
        "cache-control": "no-cache",
      });
    }
  });

  it("sends /admin on to /admin/, where the panel's scope begins", async () => {
    const response = await call("/admin");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/admin/");
  });

  it("lets the browser, and no shared cache, keep hashed files for good, and answers 404 for one that is gone, never index.html", async () => {
    const script = await call(SCRIPT);
    expect(script.status).toBe(200);
    expect(script.headers.get("Content-Type")).toMatch(/javascript/);
    expect(script.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(script.headers.get("Content-Security-Policy")).toBe(PANEL_CSP);
    expect(await script.text()).toContain("finch test script");

    const missing = await call("/admin/assets/app-missing.js", { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    expect(await missing.text()).not.toContain(MARKER);
  });

  it("serves other files as what they are, asking again each time", async () => {
    const icon = await call("/admin/icons/finch.svg");
    expect(icon.headers.get("Content-Type")).toMatch(/^image\/svg\+xml/);
    expect(icon.headers.get("Cache-Control")).toBe("no-cache");
    expect(await icon.text()).toContain("<svg");
    const etag = icon.headers.get("ETag");
    if (etag) expect((await call("/admin/icons/finch.svg", { headers: { "If-None-Match": etag } })).status).toBe(304);
  });

  it("serves what makes it an app by its type, never kept, and with no wider scope than /admin/", async () => {
    for (const [path, type, content] of APP_FILES) {
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type"), path).toBe(type);
      expect(response.headers.get("Cache-Control"), path).toBe("no-cache");
      expect(response.headers.get("Service-Worker-Allowed"), path).toBeNull();
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await response.text(), path).toContain(content);
    }
  });

  it("answers 404 for one of them that is missing, never index.html", async () => {
    // What the asset server answers for a file it does not have: the panel's page.
    const ASSETS = { fetch: async () => new Response(MARKER, { headers: { "Content-Type": "text/html; charset=utf-8" } }) } as unknown as Fetcher;
    for (const [path] of APP_FILES) {
      const response = await call(path, { env: { ...accessEnv, ASSETS }, headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
      expect(response.status, path).toBe(404);
      expect(await response.text()).not.toContain(MARKER);
    }
  });

  it("has none of them at the root, not even for the owner", async () => {
    for (const [path] of APP_FILES) expect((await call(path.slice("/admin".length))).status, path).toBe(404);
  });

  it("allows HEAD, and answers 405 to other methods without serving anything", async () => {
    const head = await call("/admin/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await call("/admin/monitors/abc", { method, body: {} });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
      expect(await response.text()).not.toContain(MARKER);
    }
  });

  it("leaves the API and the approval page to themselves", async () => {
    const unknown = await call("/admin/api/unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Content-Type")).toMatch(/^application\/json/);
    const approval = await call("/admin/oauth/authorize", { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
    const body = await approval.text();
    expect(body).not.toContain(MARKER);
    expect(body).toContain("<main>");
    expect(approval.headers.get("Content-Security-Policy")).not.toBe(PANEL_CSP);
  });

  it("acts as DEV_OWNER_EMAIL on localhost only when Access is not configured", async () => {
    const dev = { ...accessEnv, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@finch.example" };
    const local = await call("/admin/alerts", { auth: false, env: dev, origin: "http://localhost:8787" });
    expect(local.status).toBe(200);
    expect(await local.text()).toContain(MARKER);
    expect((await call("/admin/", { auth: false, env: dev, origin: ORIGIN })).status).toBe(401);
  });
});

describe("panel config", () => {
  /*
   * That the Worker runs before any file is served is decided by Cloudflare's asset router from
   * wrangler.jsonc. Tests call the Worker directly and never pass through that router, so the config is
   * pinned here. Without run_worker_first: true, the panel would be served at the root, with no Access check.
   */
  it("runs the Worker first for every request and serves the panel as a single-page app", () => {
    expect(JSON.parse(env.TEST_ASSETS_CONFIG)).toEqual({
      directory: "./ui/dist",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: true,
    });
  });
});
