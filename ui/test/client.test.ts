import { describe, expect, it, vi } from "vitest";
import { api, ApiRequestError, request } from "../src/api/client";

function respond(status: number, body?: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    status === 204 ? new Response(null, { status }) : new Response(body === undefined ? "" : JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (error: ApiRequestError) => error);

describe("api client", () => {
  it("calls /admin/api, with JSON and same-origin credentials", async () => {
    const fetchMock = respond(201, { monitor: { id: "m1" } });
    const body = { type: "certificate", name: "site", host: "site.example" } as const;
    await api.createMonitor(body);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/admin/api/monitors");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", body: JSON.stringify(body) });
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
  });

  it("sends no Content-Type without a body, and escapes ids and queries", async () => {
    const fetchMock = respond(200, {});
    await api.pauseMonitor("a/b?c");
    await api.listAlerts({ monitor_id: "a&b", limit: 5 });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).has("Content-Type")).toBe(false);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/admin/api/monitors/a%2Fb%3Fc/pause", "/admin/api/alerts?monitor_id=a%26b&limit=5"]);
  });

  it("answers nothing for a 204", async () => {
    respond(204);
    expect(await api.deleteMonitor("m1")).toBeUndefined();
  });

  it("turns the API's errors, others, and no answer at all into an ApiRequestError", async () => {
    respond(409, { error: { code: "conflict", message: "Changed meanwhile", details: { a: 1 } } });
    const refused = await failure(request("GET", "/x"));
    expect(refused).toBeInstanceOf(ApiRequestError);
    expect(refused).toMatchObject({ status: 409, code: "conflict", message: "Changed meanwhile", details: { a: 1 } });
    respond(502);
    expect(await failure(request("GET", "/x"))).toMatchObject({ status: 502, code: "http_error" });
    // A page in place of the API, or nothing at all.
    for (const body of ["<!doctype html><title>Sign in</title>", ""]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
      expect(await failure(api.listMonitors())).toMatchObject({ status: 200, code: "not_json", message: "Finch gave an answer the panel cannot read. Reload the page; you may have to sign in again." });
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    expect(await failure(request("GET", "/x"))).toMatchObject({ status: 0, code: "network" });
  });
});
