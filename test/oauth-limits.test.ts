import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REGISTRATION_BYTES, MAX_TOKEN_REQUEST_BYTES, REGISTRATION_LIMITS } from "../src/auth/oauth-endpoints";
import { CLIENT_REGISTRATION_TTL, oauthStore } from "../src/auth/oauth";
import type { Env } from "../src/env";
import { accessEnv } from "./api-helpers";
import { env } from "./helpers";
import { connect, register, workerFetch } from "./oauth-helpers";

/*
 * Registration is public, so it is limited. Its own file: storage starts empty here, and the
 * hourly count is not disturbed by other tests' clients.
 */

const defaults = { ...REGISTRATION_LIMITS };
afterEach(async () => {
  Object.assign(REGISTRATION_LIMITS, defaults);
  vi.restoreAllMocks();
  for (const id of await clientIds()) await oauthStore(env).deleteClient(id);
});

const kv = env.OAUTH_KV!;
const valid = JSON.stringify({ client_name: "Test", redirect_uris: ["http://localhost:1/cb"], token_endpoint_auth_method: "none" });

async function post(body: string): Promise<{ status: number; error?: string }> {
  const response = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body });
  return { status: response.status, error: (await response.json<any>()).error };
}

/** Makes a client look registered this many hours ago: its key expires that much sooner. */
async function age(clientId: string, hours: number): Promise<void> {
  const expiration = Math.floor(Date.now() / 1000) + CLIENT_REGISTRATION_TTL - hours * 60 * 60;
  await kv.put(`client:${clientId}`, (await kv.get(`client:${clientId}`)) ?? "{}", { expiration });
}

/** Clients nobody approved, registered this many hours ago. */
const flood = (clients: number, hours: number) => Promise.all(Array.from({ length: clients }, (_, i) => age(`flood${i}`, hours)));

/** Counts what is asked of KV from here on. */
function watched() {
  const spies = { list: vi.spyOn(kv, "list"), get: vi.spyOn(kv, "get"), put: vi.spyOn(kv, "put"), delete: vi.spyOn(kv, "delete") };
  return { calls: () => Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length])) };
}

async function clientIds(): Promise<string[]> {
  return (await env.OAUTH_KV!.list({ prefix: "client:" })).keys.map(({ name }) => name.slice("client:".length));
}

describe("client registration limits", () => {
  it("refuses a body over the size limit, declared or streamed, and stores nothing", async () => {
    const big = JSON.stringify({ client_name: "x".repeat(MAX_REGISTRATION_BYTES), redirect_uris: ["http://localhost:1/cb"] });
    const declared = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: big });
    expect(declared.status).toBe(413);
    expect((await declared.json<any>()).error).toBe("invalid_client_metadata");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const streamed = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(await clientIds()).toEqual([]);
  });

  it("caps the token request body", async () => {
    const response = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=authorization_code&code=${"x".repeat(MAX_TOKEN_REQUEST_BYTES)}`,
    });
    expect(response.status).toBe(413);
  });

  it("allows ten registrations an hour, then answers 429 with Retry-After", async () => {
    for (let i = 0; i < REGISTRATION_LIMITS.perHour; i++) expect((await register({ client_name: `c${i}` })).status).toBe(201);
    const response = await workerFetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "one too many", redirect_uris: ["http://localhost:1/cb"], token_endpoint_auth_method: "none" }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3600");
  });

  it("at the cap, evicts old clients that never got a grant, keeps approved ones, and refuses when none can go", async () => {
    Object.assign(REGISTRATION_LIMITS, { maxClients: 3, perHour: 100 });
    const approved = (await register({ client_name: "approved" })).body;
    await connect(approved);
    const stale = (await register({ client_name: "stale" })).body;
    for (const client of [approved, stale]) await age(client.client_id, 3);
    const fresh = (await register({ client_name: "fresh" })).body;
    expect((await clientIds()).sort()).toEqual([approved.client_id, stale.client_id, fresh.client_id].sort());

    // At the cap: the stale client without a grant goes; the approved one and the fresh one stay.
    const newcomer = await register({ client_name: "newcomer" });
    expect(newcomer.status).toBe(201);
    expect((await clientIds()).sort()).toEqual([approved.client_id, fresh.client_id, newcomer.body.client_id].sort());

    // Nothing left to evict: the fresh ones are under an hour old, the approved one has a grant.
    const refused = await register({ client_name: "refused" });
    expect(refused.status).toBe(429);
  });

  it("refuses junk without reading storage", async () => {
    const kv = watched();
    for (const body of ["not json", "null", "[]", "{}", '{"redirect_uris":[]}', '{"redirect_uris":"http://localhost/cb"}', '{"redirect_uris":["nope"]}']) {
      const { status, error } = await post(body);
      expect([status, error], body).toEqual([400, "invalid_client_metadata"]);
    }
    expect(kv.calls()).toEqual({ list: 0, get: 0, put: 0, delete: 0 });
  });

  it("a refusal costs one list, however many clients are stored", async () => {
    await flood(60, 0);
    const kv = watched();
    expect((await post(valid)).status).toBe(429);
    expect(kv.calls()).toEqual({ list: 1, get: 0, put: 0, delete: 0 });
  });

  it("clears up after a flood a few clients at a time, and then takes registrations again", async () => {
    const connected = (await register({ client_name: "connected" })).body;
    await connect(connected);
    await age(connected.client_id, 48);
    await flood(69, 2); // 70 stored, 50 allowed
    const kv = watched();
    expect((await post(valid)).status).toBe(429);
    expect(kv.calls().delete).toBe(REGISTRATION_LIMITS.evictAtOnce);
    expect((await post(valid)).status).toBe(429);
    expect(await clientIds()).toHaveLength(50);
    vi.restoreAllMocks();
    expect((await post(valid)).status).toBe(201);
    expect(await clientIds()).toHaveLength(50);
    expect(await clientIds()).toContain(connected.client_id);
  });
});

describe("the rate limit in front of registration and tokens", () => {
  /** Allows `allowed` requests per key, and notes the keys. */
  function limiter(allowed: number) {
    const seen = new Map<string, number>();
    const limit = async ({ key = "" }: RateLimitOptions) => {
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return { success: seen.get(key)! <= allowed };
    };
    return { seen, env: { ...accessEnv, OAUTH_LIMITER: { limit } } };
  }
  const token = (limited: Env, ip: string) =>
    workerFetch("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip }, body: "grant_type=refresh_token" }, { env: limited });

  it("answers 429 before the body or storage is read, and holds all registrations to one allowance", async () => {
    const { env: limited, seen } = limiter(0);
    const kv = watched();
    for (const ip of ["192.0.2.1", "192.0.2.2"]) {
      const response = await workerFetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: valid }, { env: limited });
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
    }
    expect([...seen]).toEqual([["finch:register", 2]]);
    expect((await token(limited, "192.0.2.1")).status).toBe(429);
    expect(kv.calls()).toEqual({ list: 0, get: 0, put: 0, delete: 0 });
  });

  it("counts token requests per caller, an IPv6 one by its /64, and leaves metadata alone", async () => {
    const { env: limited, seen } = limiter(1);
    expect((await token(limited, "192.0.2.1")).status).not.toBe(429);
    expect((await token(limited, "192.0.2.1")).status).toBe(429);
    expect((await token(limited, "192.0.2.2")).status).not.toBe(429);
    expect((await token(limited, "2001:db8:1:2:3:4:5:6")).status).not.toBe(429);
    expect((await token(limited, "2001:db8:1:2::9")).status).toBe(429);
    expect((await token(limited, "2001:db8::9")).status).not.toBe(429);
    expect([...seen.keys()]).toEqual(["finch:token:192.0.2.1", "finch:token:192.0.2.2", "finch:token:2001:db8:1:2", "finch:token:2001:db8:0:0"]);
    for (let i = 0; i < 3; i++) expect((await workerFetch("/.well-known/oauth-authorization-server", {}, { env: limited })).status).toBe(200);
  });

  it("works with the binding as wrangler.jsonc configures it", async () => {
    const statuses: number[] = [];
    // Two minutes' worth, in case the minute turns meanwhile.
    for (let i = 0; i < 61; i++) statuses.push((await token({ ...accessEnv, OAUTH_LIMITER: env.OAUTH_LIMITER }, "192.0.2.9")).status);
    expect(statuses[0]).not.toBe(429);
    expect(statuses).toContain(429);
  });
});
