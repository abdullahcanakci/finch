import { describe, expect, it, vi } from "vitest";
import { accessEnv, call } from "./api-helpers";

/* The icons of test/fixtures/panel/icons, through the real ASSETS binding (see panel.test.ts). */

describe("public icons", () => {
  it("serves the mark to anyone, by its type, and without the panel's headers for a session", async () => {
    for (const [path, type, content] of [["/icons/icon-192.png", "image/png", "PNG"], ["/icons/finch.svg", "image/svg+xml", "<svg"]] as const) {
      for (const auth of [false, undefined] as const) {
        const response = await call(path, { auth });
        expect(response.status, path).toBe(200);
        expect(response.headers.get("Content-Type")).toBe(type);
        expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(response.headers.get("Set-Cookie")).toBeNull();
        expect(await response.text()).toContain(content);
      }
    }
  });

  it("answers 304 to who has it already", async () => {
    const etag = (await call("/icons/finch.svg", { auth: false })).headers.get("ETag");
    if (etag) expect((await call("/icons/finch.svg", { auth: false, headers: { "If-None-Match": etag } })).status).toBe(304);
  });

  it("gives out nothing that is not on its list, and never the panel's page", async () => {
    const ASSETS = { fetch: vi.fn(async () => new Response("leaked")) } as unknown as Fetcher;
    for (const path of ["/icons", "/icons/", "/icons/index.html", "/icons/../index.html", "/icons/%2e%2e/sw.js", "/icons/no-such.png", "/icons/icon-192.png/x", "/icons//sw.js"]) {
      const response = await call(path, { env: { ...accessEnv, ASSETS } });
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("leaked");
    }
    expect(ASSETS.fetch).not.toHaveBeenCalled();

    // On the list but not in the build (the fixture has no such file): the asset server answers index.html.
    const missing = await call("/icons/apple-touch-icon.png", { auth: false, headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("Finch test panel");
  });

  it("passes on no cookie or token, and takes GET and HEAD only", async () => {
    const fetch = vi.fn(async (_request: Request) => new Response("PNG", { headers: { "Content-Type": "image/png" } }));
    const ASSETS = { fetch } as unknown as Fetcher;
    await call("/icons/icon-192.png?x=1", { env: { ...accessEnv, ASSETS }, headers: { Cookie: "CF_Authorization=secret" } });
    const asked = fetch.mock.calls[0]![0];
    expect(new URL(asked.url).pathname + new URL(asked.url).search).toBe("/icons/icon-192.png");
    expect([...asked.headers.keys()]).toEqual([]);

    const post = await call("/icons/icon-192.png", { method: "POST", auth: false });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
  });
});
