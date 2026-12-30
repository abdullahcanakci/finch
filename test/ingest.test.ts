import { afterEach, describe, expect, it, vi } from "vitest";
import { ingest } from "../src/public/ingest";
import { call, ORIGIN } from "./api-helpers";
import { callback, env, insertMonitor, insertProject } from "./helpers";

/** Everything a caller can see of an answer. */
const seen = async (response: Response) => ({
  status: response.status,
  headers: [...response.headers],
  body: await response.text(),
});

afterEach(() => vi.restoreAllMocks());

describe("ingest", () => {
  it("answers the same empty 200 to any id, any method and any body", async () => {
    const known = crypto.randomUUID();
    await insertMonitor(await insertProject(), callback({ ingest_id: known }));
    const expected = await seen(await call(`/in/${known}`, { auth: false }));
    expect(expected).toEqual({ status: 200, headers: [["cache-control", "no-store"]], body: "" });

    for (const path of [`/in/${known}`, `/in/${crypto.randomUUID()}`, "/in/x", "/in/x/y", "/in/", "/in", "/in/%", "/in/%00", `/in/${"x".repeat(4000)}`, "/in/x?y=1"]) {
      for (const method of ["GET", "POST", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        expect(await seen(await call(path, { method, auth: false })), `${method} ${path.slice(0, 40)}`).toEqual(expected);
      }
    }
    expect(await seen(await call(`/in/${known}`, { method: "POST", rawBody: "exit code 1", auth: false }))).toEqual(expected);
  });

  it("answers the same 200 when recording the ping fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const expected = await seen(await call("/in/x", { auth: false }));
    const record = vi.fn(async () => {
      throw new Error("D1 is down");
    });
    expect(await seen(await ingest(new Request(`${ORIGIN}/in/secret-id`), env, record))).toEqual(expected);
    expect(record).toHaveBeenCalledWith(env, "secret-id");
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-id");
  });

  it("records a ping for GET and POST on one id only", async () => {
    const record = vi.fn(async () => {});
    for (const [method, path] of [["GET", "/in/a"], ["POST", "/in/a"], ["HEAD", "/in/a"], ["DELETE", "/in/a"], ["GET", "/in/"], ["GET", "/in"], ["GET", "/in/a/b"]]) {
      await ingest(new Request(`${ORIGIN}${path}`, { method }), env, record);
    }
    expect(record.mock.calls).toEqual([[env, "a"], [env, "a"]]);
  });

  it("answers at once and records in the background, whether that works or not", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const expected = await seen(await call("/in/x", { auth: false }));
    let fail = (_: Error) => {};
    const background: Promise<unknown>[] = [];
    const record = () => new Promise<void>((_, reject) => (fail = reject));
    // Would hang here if the answer waited.
    const response = await ingest(new Request(`${ORIGIN}/in/secret-id`), env, record, { waitUntil: (work) => void background.push(work) });
    expect(await seen(response)).toEqual(expected);
    expect(background).toHaveLength(1);
    fail(new Error("D1 is down"));
    await background[0];
    expect(log).toHaveBeenCalledOnce();
  });
});
