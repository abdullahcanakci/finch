import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Permission } from "../src/auth/actor";
import { OAUTH_PATHS, OAUTH_PUBLIC_PATHS } from "../src/auth/oauth";
import { REGISTRATION_LIMITS } from "../src/auth/oauth-endpoints";
import type { Env } from "../src/env";
import { sha256Hex } from "../src/lib/util";
import { QUERY_MAX } from "../src/services/connect";
import { first } from "../src/services/db";
import { accessEnv, call, json, ORIGIN, token } from "./api-helpers";
import { count, env, insertProject } from "./helpers";
import { agentKey, callTool, mcpFetch, permissionInput, rpc } from "./mcp-helpers";
import {
  AUTHORIZE, authorization, codeFrom, connect, decide, openPage, pkce, readPage, REDIRECT_URI, register, registerClient, RESOURCE, tokenRequest, workerFetch,
} from "./oauth-helpers";

// Every test here registers clients; the registration limits have their own file (oauth-limits.test.ts).
const limits = { ...REGISTRATION_LIMITS };
beforeAll(() => Object.assign(REGISTRATION_LIMITS, { perHour: 1000, maxClients: 1000 }));
afterAll(() => Object.assign(REGISTRATION_LIMITS, limits));
const noOAuth: Env = { ...accessEnv, OAUTH_KV: undefined };

const projectsSeenBy = async (accessToken: string) =>
  (await callTool(accessToken, "list_projects")).data.projects as { id: string; permissions: string[] }[];

describe("routing and Access", () => {
  it("pins the paths outside Access, and the approval page under /admin", () => {
    expect([...OAUTH_PUBLIC_PATHS].sort()).toEqual([
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/oauth/register",
      "/oauth/token",
    ]);
    expect(OAUTH_PATHS.authorize).toBe("/admin/oauth/authorize");
  });

  it("answers the public endpoints without any Access token", async () => {
    for (const path of OAUTH_PUBLIC_PATHS.filter((path) => path.startsWith("/.well-known"))) {
      const response = await workerFetch(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
    }
    expect((await register()).status).toBe(201);
    const refused = await tokenRequest({ grant_type: "authorization_code", code: "x:y:z", client_id: "nobody", redirect_uri: REDIRECT_URI, code_verifier: "v" });
    expect([400, 401]).toContain(refused.status);
    expect(refused.body.error).toMatch(/invalid_(client|grant)/);
  });

  it("the approval page is unreachable without Access, to open and to post", async () => {
    const auth = await authorization(await registerClient());
    const page = await openPage(auth);
    const { key } = await agentKey({ "*": ["read"] });
    for (const options of [{ auth: false as const }, { auth: "not-a-jwt" }, { auth: await token({ aud: "other" }) }, { auth: false as const, headers: { Authorization: `Bearer ${key}` } }]) {
      const opened = await openPage(auth, options);
      expect([opened.status, opened.title, opened.handle, opened.cookie]).toEqual([401, "Sign in through Cloudflare Access", "", ""]);
      expect((await decide(auth, page, {}, options)).status).toBe(401);
    }
    // None of that used the handle.
    expect((await decide(auth, page)).status).toBe(200);
  });

  it("serves the page so that it cannot be framed or run anything, and its form says where it came from", async () => {
    const { response, status } = await openPage(await authorization(await registerClient()));
    expect(status).toBe(200);
    const csp = response.headers.get("Content-Security-Policy")!;
    for (const rule of ["default-src 'none'", "form-action 'self'", "frame-ancestors 'none'"]) expect(csp).toContain(rule);
    expect(csp).not.toContain("script-src");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    // With no-referrer a browser would post "Origin: null", which is refused.
    expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
    // Kept open for a popup flow: the app's callback must still reach its opener. Only on this page.
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("unsafe-none");
    expect((await call("/admin/")).headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  });

  it("404s other /oauth/ paths, the one without /admin included", async () => {
    for (const path of ["/oauth", "/oauth/", "/oauth/authorize", "/oauth/revoke", "/oauth/token/", "/.well-known/openid-configuration"]) expect((await call(path)).status, path).toBe(404);
  });
});

describe("discovery", () => {
  it("answers an unauthenticated /mcp request with the RFC 9728 challenge", async () => {
    const response = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="finch", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    // A refused credential says so.
    const refused = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: "owner:abc:def" });
    expect(refused.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("publishes protected resource metadata for /mcp, at the path-inserted and the root URL", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const body = await (await workerFetch(path)).json<any>();
      expect(body).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        bearer_methods_supported: ["header"],
        resource_name: "Finch",
      });
    }
  });

  it("publishes authorization server metadata that Claude's clients need", async () => {
    const body = await (await workerFetch("/.well-known/oauth-authorization-server")).json<any>();
    expect(body.issuer).toBe(ORIGIN);
    expect(body.authorization_endpoint).toBe(`${ORIGIN}/admin/oauth/authorize`);
    expect(body.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.response_types_supported).toEqual(["code"]);
    expect(body.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
    // Claude picks a metadata document (CIMD) only when both of these are advertised.
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.token_endpoint_auth_methods_supported).toContain("none");
    expect(body.scopes_supported).toEqual(["mcp"]);
  });
});

describe("approval", () => {
  it("shows the client as it registered, and creates an oauth agent with exactly the chosen permissions", async () => {
    const [project, other] = [await insertProject({ name: "Shop <i>" }), await insertProject()];
    const client = await registerClient({ client_name: "Claude <b>Code</b>" });
    const auth = await authorization(client);
    const page = await openPage(auth);
    expect(page.title).toBe("Claude <b>Code</b> wants to connect");
    expect(page.html).not.toMatch(/<b>Code|<i>/);
    expect(page.html).toContain("Finch cannot check it");
    expect(page.html).toContain(">localhost</strong>");
    expect(page.html).toContain("a program on this computer");
    expect(page.ticked).toEqual([]);
    expect(page.cookie).toMatch(/^__Host-oauth-consent/);

    const allowed = await decide(auth, page, { name: "Laptop Claude", grants: { [project]: ["read", "operate"] } });
    expect(allowed.status).toBe(200);
    expect(allowed.next!.startsWith(`${REDIRECT_URI}?`)).toBe(true);
    expect(codeFrom(allowed.next!)).toEqual({ code: expect.any(String), state: auth.state, iss: ORIGIN, error: null });

    const row = await first<any>(env.DB, "SELECT * FROM agents WHERE oauth_client_id = ?", client.client_id);
    expect(row).toMatchObject({ name: "Laptop Claude", kind: "oauth", key_hash: null, key_hint: null, oauth_client_name: "Claude <b>Code</b>", oauth_redirect_host: "localhost" });
    const { agent } = (await json(`/admin/api/agents/${row.id}`)).body;
    expect(agent.all_projects).toEqual({ read: false, operate: false, manage: false, status: false });
    expect(agent.grants).toEqual([{ project_id: project, project_name: "Shop <i>", permissions: { read: true, operate: true, manage: false, status: false } }]);
    expect(agent.client).toEqual({ name: "Claude <b>Code</b>", redirect_host: "localhost", verified_domain: null });
    expect(JSON.stringify(agent)).not.toContain(other);
  });

  it("caps a long client name and keeps it on one line", async () => {
    const page = await openPage(await authorization(await registerClient({ client_name: `Evil\napp ${"x".repeat(300)}` })));
    expect(page.title.length).toBeLessThanOrEqual(80 + " wants to connect".length);
    expect(page.title).not.toContain("\n");
  });

  it("shows the form again, as it was filled in, when something in it is wrong, and saves nothing", async () => {
    const project = await insertProject();
    const client = await registerClient();
    const auth = await authorization(client);
    const page = await openPage(auth);
    const nameless = await decide(auth, page, { name: " ", grants: { "*": ["status"], [project]: ["read"] } });
    expect(nameless.status).toBe(400);
    expect(nameless.html).toContain("name is required");
    expect(nameless.ticked).toEqual(["all_projects status", `project:${project} read`]);
    const nothing = await decide(auth, nameless, { grants: {} });
    expect(nothing.html).toContain("Pick at least one permission");
    expect((await decide(auth, nothing, { grants: { "no-such-project": ["read"] } })).html).toContain("Project not found");
    expect((await decide(auth, nothing, { grants: { "*": ["admin" as never] } })).status).toBe(400);
    expect(await count("agents", "oauth_client_id = ?", client.client_id)).toBe(0);
    expect((await decide(auth, nothing)).status).toBe(200);
  });

  it("refuses an invalid authorization request: unregistered redirect URI, no PKCE, plain PKCE, unknown client, wrong resource", async () => {
    const client = await registerClient();
    const cases: Record<string, string | null>[] = [
      { redirect_uri: "https://evil.example/callback" },
      { code_challenge: null, code_challenge_method: null },
      { code_challenge_method: "plain" },
      { client_id: "no-such-client" },
      { resource: "https://other.example/mcp" },
      { response_type: "token" },
    ];
    for (const overrides of cases) {
      const page = await openPage(await authorization(client, overrides));
      expect([page.status, page.handle, page.cookie], JSON.stringify(overrides)).toEqual([400, "", ""]);
      // Back to the client only when its exact registered redirect URI was validated.
      if (overrides.redirect_uri || overrides.client_id) expect(page.next).toBeNull();
    }
    expect((await readPage(await call(AUTHORIZE))).title).toBe("Nothing to approve");
  });

  it("refuses an authorization request that is too long, before anything is looked up", async () => {
    const auth = await authorization(await registerClient());
    const padded = (length: number) => ({ query: `${auth.query}&x=${"x".repeat(length - auth.query.length - 4)}` });
    expect((await openPage(padded(QUERY_MAX))).status).toBe(200);
    const page = await openPage(padded(QUERY_MAX + 1));
    expect([page.status, page.handle]).toEqual([400, ""]);
    expect(page.html).toContain("too long");
  });

  it("redirects: a loopback client may use any port (RFC 8252) but not another path or host; https is exact", async () => {
    const status = async (client: { client_id: string }, redirect_uri: string) => (await openPage(await authorization(client, { redirect_uri }))).status;
    const native = await registerClient();
    expect(await status(native, "http://localhost:5555/callback")).toBe(200);
    for (const uri of ["http://localhost:3118/other", "http://evil.example:3118/callback"]) expect(await status(native, uri), uri).toBe(400);
    const hosted = await registerClient({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(await status(hosted, "https://claude.ai/api/mcp/auth_callback")).toBe(200);
    for (const uri of ["https://claude.ai/api/mcp/auth_callback/x", "https://claude.ai:8443/api/mcp/auth_callback", "https://evil.example/api/mcp/auth_callback"]) expect(await status(hosted, uri), uri).toBe(400);
    expect((await register({ redirect_uris: ["javascript:alert(1)"] })).status).toBe(400);
  });

  it("deny returns access_denied with the state to the client and saves nothing", async () => {
    const client = await registerClient();
    const auth = await authorization(client);
    const page = await openPage(auth);
    const denied = await decide(auth, page, { decision: "deny" });
    expect(denied.status).toBe(200);
    expect(codeFrom(denied.next!)).toEqual({ error: "access_denied", state: auth.state, iss: ORIGIN, code: null });
    expect(await count("agents", "oauth_client_id = ?", client.client_id)).toBe(0);
    // The handle is spent.
    expect((await decide(auth, page)).status).toBe(400);
  });

  it("CSRF: refuses a post from another site or of no stated origin, without the browser's cookie, with a forged handle, or twice", async () => {
    const client = await registerClient();
    const auth = await authorization(client);
    const page = await openPage(auth);
    for (const Origin of ["https://evil.example", "null", ""]) {
      for (const decision of ["allow", "deny"]) expect((await decide(auth, page, { decision }, { headers: { Origin } })).status, Origin).toBe(403);
    }
    // Without the header at all, which `decide` always sends.
    const form = new URLSearchParams({ handle: page.handle, name: "x", decision: "allow", all_projects: "read" }).toString();
    const bare = await call(`${AUTHORIZE}?${auth.query}`, { method: "POST", rawBody: form, headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: page.cookie } });
    expect(bare.status).toBe(403);
    const typed = await call(`${AUTHORIZE}?${auth.query}`, { method: "POST", body: { handle: page.handle, decision: "allow" }, headers: { Origin: ORIGIN, Cookie: page.cookie } });
    expect(typed.status).toBe(415);
    expect((await decide(auth, { ...page, cookie: "" })).status).toBe(400);
    expect((await decide(auth, { ...page, handle: "forged-handle" })).status).toBe(400);
    expect((await decide(auth, page, { decision: "perhaps" })).status).toBe(400);
    expect(await count("agents", "oauth_client_id = ?", client.client_id)).toBe(0);
    expect((await decide(auth, page)).status).toBe(200);
    expect((await decide(auth, page)).status).toBe(400);
  });

  it("a registered client that authorizes again updates its agent; the page starts from its permissions", async () => {
    const project = await insertProject();
    const client = await registerClient();
    const before = await connect(client, { name: "First", grants: { [project]: ["read"] } });
    const again = await openPage(await authorization(client));
    expect(again.html).toContain("already connected as First");
    expect(again.ticked).toEqual([`project:${project} read`]);
    const after = await connect(client, { name: "Second", grants: { [project]: ["operate"] } });
    expect(after.agentId).toBe(before.agentId);
    expect(await count("agents", "oauth_client_id = ?", client.client_id)).toBe(1);
    // The earlier grant was replaced: its token no longer works, the new one does.
    expect((await rpc(before.tokens.access_token, "tools/list")).status).toBe(401);
    expect(await projectsSeenBy(after.tokens.access_token)).toMatchObject([{ id: project, permissions: ["operate"] }]);
  });

  it("reports itself unavailable without OAUTH_KV, and Finch keys keep working", async () => {
    const page = await openPage({ query: "a=b" }, { env: noOAuth });
    expect(page.status).toBe(503);
    expect(page.html).toContain("not set up");
    for (const path of OAUTH_PUBLIC_PATHS) expect((await workerFetch(path, {}, { env: noOAuth })).status, path).toBe(503);
    const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const unauthenticated = await mcpFetch(listTools, { env: noOAuth });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("WWW-Authenticate")).toBe('Bearer realm="finch"');
    const { key } = await agentKey();
    expect((await mcpFetch(listTools, { key, env: noOAuth })).status).toBe(200);
  });
});

describe("token endpoint", () => {
  async function approvedCode(client: { client_id: string }) {
    const auth = await authorization(client);
    const allowed = await decide(auth, await openPage(auth));
    return { code: codeFrom(allowed.next!).code!, verifier: auth.verifier };
  }

  it("exchanges a code with PKCE, once", async () => {
    const client = await registerClient();
    const { code, verifier } = await approvedCode(client);
    const form = { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE };
    const exchanged = await tokenRequest(form);
    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ token_type: "bearer", expires_in: 3600, scope: "mcp", resource: RESOURCE });
    expect(exchanged.body.refresh_token).toBeTruthy();
    const replay = await tokenRequest(form);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("refuses a wrong verifier, a different redirect URI and another resource", async () => {
    const client = await registerClient();
    const base = (code: string, verifier: string) => ({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    const a = await approvedCode(client);
    expect((await tokenRequest({ ...base(a.code, a.verifier), code_verifier: "x".repeat(43) })).body.error).toBe("invalid_grant");
    const b = await approvedCode(client);
    expect((await tokenRequest({ ...base(b.code, b.verifier), redirect_uri: "http://localhost:9999/other" })).status).toBe(400);
    const c = await approvedCode(client);
    expect((await tokenRequest({ ...base(c.code, c.verifier), resource: "https://other.example/mcp" })).body.error).toBe("invalid_target");
  });

  it("refreshes: the new access token works, with the agent's current grants", async () => {
    const project = await insertProject();
    const client = await registerClient();
    const { tokens } = await connect(client, { grants: { [project]: ["read"] } });
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client.client_id, resource: RESOURCE });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(tokens.access_token);
    expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await projectsSeenBy(refreshed.body.access_token)).map((p) => p.id)).toEqual([project]);
  });

  it("takes forms only, so the client check cannot be skipped by another body type", async () => {
    const multipart = new FormData();
    multipart.set("grant_type", "authorization_code");
    multipart.set("client_id", "https://attacker.example/client.json");
    const response = await workerFetch("/oauth/token", { method: "POST", body: multipart });
    expect(response.status).toBe(400);
    expect((await response.json<any>()).error).toBe("invalid_request");
    const json = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", client_id: "https://attacker.example/client.json" }),
    });
    expect(json.status).toBe(400);
  });

  it("checks every client id a request names: a second client_id or a Basic user cannot smuggle a URL past", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const smuggled = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa("https%3A%2F%2Fattacker.example%2Fc:x")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "a:b:c", client_id: "", redirect_uri: REDIRECT_URI }).toString(),
    });
    expect(smuggled.status).toBe(401);
    const twice = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=a:b:c&client_id=plain&client_id=https%3A%2F%2Fattacker.example%2Fc",
    });
    expect(twice.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  /** An unsigned JWT with this payload, as raw text. */
  const assertion = (payload: string) => {
    const part = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${part('{"alg":"ES256"}')}.${part(payload)}.${part("signature")}`;
  };

  it("makes no request and writes nothing for a client URL the owner has not approved, however it is given", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    const kv = env.OAUTH_KV!;
    const [puts, gets] = [vi.spyOn(kv, "put"), vi.spyOn(kv, "get")];
    const urls = ["https://attacker.example/", "https://attacker.example", "https://attacker.example/?n=1", "https://attacker.example:8443/?a=b", "HTTPS://attacker.example/c"];
    const iss = JSON.stringify({ iss: "https://attacker.example/c" });
    const jwt = { client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" };
    const requests: [what: string, form: Record<string, string>, basic?: string][] = [
      ...urls.map((url): [string, Record<string, string>] => [`form ${url}`, { client_id: url }]),
      ...urls.map((url): [string, Record<string, string>, string] => [`basic ${url}`, {}, btoa(`${encodeURIComponent(url)}:x`)]),
      ["assertion", { ...jwt, client_assertion: assertion(iss) }],
      ["assertion with a byte order mark", { ...jwt, client_assertion: assertion(`\uFEFF${iss}`) }],
      ["assertion with an issuer ending in /", { ...jwt, client_assertion: assertion('{"iss":"https://attacker.example/"}') }],
      // Finch cannot tell whom these name, so the library does not get to try.
      ["assertion that is no JSON", { ...jwt, client_assertion: assertion("nope") }],
      ["assertion that is no JWT", { ...jwt, client_assertion: "nope" }],
      ["assertion without an issuer", { ...jwt, client_id: "plain", client_assertion: assertion("{}") }],
    ];
    for (const [what, form, basic] of requests) {
      const response = await workerFetch("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...(basic ? { Authorization: `Basic ${basic}` } : {}) },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "a:b:c", redirect_uri: REDIRECT_URI, ...form }).toString(),
      });
      expect(response.status, what).toBe(401);
      expect((await response.json<any>()).error, what).toBe("invalid_client");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(puts).not.toHaveBeenCalled();
    // Finch refused each itself: the library never got as far as looking for the client.
    expect(gets.mock.calls.filter(([key]) => !String(key).startsWith("finch:"))).toEqual([]);
    for (const spy of [fetchSpy, puts, gets]) spy.mockRestore();
  });

  it("looks up a client id once, however often a request repeats it", async () => {
    const id = "https://app.example/repeated";
    await env.OAUTH_KV!.put(`finch:approved-client:${await sha256Hex(id)}`, "1");
    const gets = vi.spyOn(env.OAUTH_KV!, "get");
    const body = `grant_type=authorization_code&code=a:b:c${`&client_id=${encodeURIComponent(id)}`.repeat(200)}`;
    const response = await workerFetch("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    expect(response.status).toBe(400);
    expect(gets).toHaveBeenCalledTimes(1);
    gets.mockRestore();
  });

  it("does not fetch an unapproved metadata-document client: same answer as an unknown client", async () => {
    const refused = await tokenRequest({
      grant_type: "authorization_code",
      code: "owner:a:b",
      client_id: "https://attacker.example/client.json",
      redirect_uri: REDIRECT_URI,
      code_verifier: "x".repeat(43),
    });
    expect(refused.status).toBe(401);
    expect(refused.body.error).toBe("invalid_client");
  });
});

describe("the token on /mcp", () => {
  it("can do exactly what the agent was allowed", async () => {
    const [project, hidden] = [await insertProject(), await insertProject()];
    const { tokens } = await connect(await registerClient(), { grants: { [project]: ["read", "operate"] } });
    expect(await projectsSeenBy(tokens.access_token)).toMatchObject([{ id: project, permissions: ["read", "operate"] }]);
    const denied = await callTool(tokens.access_token, "create_monitor", { project, type: "http", name: "x", url: "https://x.example" });
    expect(denied.data.error.code).toBe("forbidden");
    expect(denied.text).toContain("needs manage");
    expect((await callTool(tokens.access_token, "get_attention", { project: hidden })).data.error.code).toBe("not_found");
  });

  it("follows edits to the agent on the very next call", async () => {
    const project = await insertProject();
    const { tokens, agentId } = await connect(await registerClient(), { grants: { [project]: ["read"] } });
    const edit = (grants: Parameters<typeof permissionInput>[0]) => call(`/admin/api/agents/${agentId}`, { method: "PATCH", body: permissionInput(grants) });
    expect((await edit({ [project]: ["manage", "status"] })).status).toBe(200);
    expect(await projectsSeenBy(tokens.access_token)).toMatchObject([{ permissions: ["manage", "status"] }]);
    await edit({});
    expect(await projectsSeenBy(tokens.access_token)).toEqual([]);
  });

  it("is refused at /api/v1: it was issued for /mcp", async () => {
    const project = await insertProject();
    const { tokens } = await connect(await registerClient(), { grants: { "*": ["read", "operate"] } });
    const response = await workerFetch(`/api/v1/projects/${project}/attention`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect(response.status).toBe(401);
  });

  it("records last_used_at", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await first<any>(env.DB, "SELECT last_used_at FROM agents WHERE id = ?", agentId)).last_used_at).toBeNull();
    await rpc(tokens.access_token, "tools/list");
    expect((await first<any>(env.DB, "SELECT last_used_at FROM agents WHERE id = ?", agentId)).last_used_at).toBeTruthy();
  });

  it("disconnecting (revoke) stops the token at once, and the refresh token and grant with it", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    const listed = await json("/admin/api/agents");
    expect(listed.body.agents.find((agent: any) => agent.id === agentId).connected).toBe(true);

    expect((await call(`/admin/api/agents/${agentId}/revoke`, { method: "POST" })).status).toBe(200);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client.client_id });
    expect(refreshed.body.error).toBe("invalid_grant");
    const after = await json(`/admin/api/agents/${agentId}`);
    expect(after.body.agent).toMatchObject({ connected: false, revoked_at: expect.any(String) });
    // A connected app has no key to replace.
    expect((await call(`/admin/api/agents/${agentId}/rotate`, { method: "POST" })).status).toBe(409);
  });

  it("a revoked agent's token stays refused even if its grant were still in storage", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    // Revoke in D1 only, as if the KV step had failed: the row is the gate.
    await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), agentId).run();
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
  });

  it("a token works only for the agent of the app it was issued to", async () => {
    const { tokens, agentId } = await connect(await registerClient());
    await env.DB.prepare("UPDATE agents SET oauth_client_id = 'another-app' WHERE id = ?").bind(agentId).run();
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
  });

  it("deleting the agent revokes its grant and forgets the registered client", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    expect((await call(`/admin/api/agents/${agentId}`, { method: "DELETE" })).status).toBe(204);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    // The client registration is gone: it cannot even start a new authorization.
    expect((await openPage(await authorization(client))).status).toBe(400);
  });

  it("the app signing out (RFC 7009 revocation) leaves the agent shown as not connected", async () => {
    const client = await registerClient();
    const { tokens, agentId } = await connect(client);
    const revoked = await workerFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token!, token_type_hint: "refresh_token", client_id: client.client_id }).toString(),
    });
    expect(revoked.status).toBe(200);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const { body } = await json(`/admin/api/agents/${agentId}`);
    expect(body.agent).toMatchObject({ connected: false, revoked_at: null });
  });

  it("never accepts a Cloudflare Access token, alone or as a bearer", async () => {
    const accessJwt = await token();
    const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await mcpFetch(listTools, { headers: { "Cf-Access-Jwt-Assertion": accessJwt } })).status).toBe(401);
    expect((await mcpFetch(listTools, { key: accessJwt })).status).toBe(401);
  });

  it("refuses a token for another origin's /mcp (audience)", async () => {
    const client = await registerClient();
    const { tokens } = await connect(client);
    const elsewhere = await mcpFetch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: tokens.access_token, origin: "https://other-finch.example" });
    expect(elsewhere.status).toBe(401);
  });

  it("stands beside keys, and a connected app has none", async () => {
    const { key } = await agentKey();
    expect((await rpc(key, "tools/list")).status).toBe(200);
    const { agentId, tokens } = await connect(await registerClient());
    expect(await first(env.DB, "SELECT key_hash FROM agents WHERE id = ?", agentId)).toEqual({ key_hash: null });
    // Neither token is stored in clear.
    const { keys } = await env.OAUTH_KV!.list();
    const values = await Promise.all(keys.map(({ name }) => env.OAUTH_KV!.get(name)));
    const stored = JSON.stringify([keys, values]);
    for (const secret of [tokens.access_token, tokens.refresh_token!]) expect(stored).not.toContain(secret.split(":")[2]);
  });
});

describe("a metadata-document client (CIMD), as Claude's apps use", () => {
  /*
   * The library fetches the client_id URL. Here global fetch serves the document, so the whole
   * flow runs as it would for Claude Code, whose client_id is a claude.ai URL.
   */
  const CLIENT_ID = "https://app.example/oauth/client-metadata.json";
  /** An app that publishes its document at the root of its domain. */
  const ROOT_ID = "https://root.example/";
  const doc = {
    client_id: CLIENT_ID,
    client_name: "Example App",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  let fetched: string[] = [];

  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      fetched.push(url);
      if (url === CLIENT_ID || url === ROOT_ID) return Response.json({ ...doc, client_id: url }, { headers: { "Cache-Control": "no-store" } });
      return new Response("not found", { status: 404 });
    });
  });
  afterAll(() => vi.restoreAllMocks());
  afterEach(() => {
    fetched = [];
  });

  async function connectCimd(redirect: string, name = "Claude Code", clientId = CLIENT_ID, permissions: Permission[] = ["read"]) {
    const { verifier, challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: RESOURCE,
    }).toString();
    const page = await openPage({ query });
    expect(page.status, page.html).toBe(200);
    const allowed = await decide({ query }, page, { name, grants: { "*": permissions } });
    expect(allowed.status).toBe(200);
    const exchanged = await tokenRequest({
      grant_type: "authorization_code",
      code: codeFrom(allowed.next!).code!,
      redirect_uri: redirect,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    return { page, tokens: exchanged.body };
  }

  it("gives two installations two agents when the app's client id is the root of a domain, too", async () => {
    await insertProject();
    const one = await connectCimd("http://localhost:54321/callback", "Root laptop", ROOT_ID);
    const two = await connectCimd("http://localhost:54322/callback", "Root desktop", ROOT_ID, ["read", "manage"]);
    expect(two.page.html).not.toContain("already connected");
    expect(two.page.html).toContain('Published by <strong class="mono">root.example</strong>');
    expect(await count("agents", "oauth_client_id = ?", ROOT_ID)).toBe(2);
    // What the second was given is not the first one's.
    expect((await projectsSeenBy(one.tokens.access_token))[0]!.permissions).toEqual(["read"]);
    expect((await projectsSeenBy(two.tokens.access_token))[0]!.permissions).toEqual(["read", "manage"]);
  });

  it("shows the verified domain, accepts a loopback redirect on any port, and makes an agent per approval", async () => {
    const one = await connectCimd("http://localhost:54321/callback", "Laptop");
    expect(fetched).toContain(CLIENT_ID);
    expect(one.page.html).toContain('Published by <strong class="mono">app.example</strong>');
    expect(one.page.html).not.toContain("already connected");
    const two = await connectCimd("http://127.0.0.1:61000/callback", "Desktop");
    // One client_id for every installation: each approval is its own agent, and both keep working.
    const rows = await env.DB.prepare("SELECT name FROM agents WHERE oauth_client_id = ? ORDER BY name").bind(CLIENT_ID).all();
    expect(rows.results).toEqual([{ name: "Desktop" }, { name: "Laptop" }]);
    expect((await rpc(one.tokens.access_token, "tools/list")).status).toBe(200);
    expect((await rpc(two.tokens.access_token, "tools/list")).status).toBe(200);
    const listed = await json("/admin/api/agents");
    const laptop = listed.body.agents.find((agent: any) => agent.name === "Laptop");
    expect(laptop.client).toEqual({ name: "Example App", redirect_host: "localhost", verified_domain: "app.example" });

    // The approved client gets through the token endpoint's gate: a refresh works.
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: one.tokens.refresh_token, client_id: CLIENT_ID });
    expect(refreshed.status).toBe(200);
  });

  it("refuses a redirect URI the document does not list", async () => {
    const { challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: "https://evil.example/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: RESOURCE,
    }).toString();
    expect(await openPage({ query })).toMatchObject({ status: 400, next: null });
  });

  it("after Disconnect the app's refresh gets invalid_grant (it signs in again), and after Delete the client is forgotten", async () => {
    const { tokens } = await connectCimd("http://localhost:40000/callback", "Disconnect me");
    const row = await first<any>(env.DB, "SELECT id FROM agents WHERE name = 'Disconnect me'");
    await call(`/admin/api/agents/${row.id}/revoke`, { method: "POST" });
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT_ID });
    expect(refreshed.body.error).toBe("invalid_grant");

    // Delete every agent of this client: its approved mark goes, and the gate answers invalid_client.
    const agents = await env.DB.prepare("SELECT id FROM agents WHERE oauth_client_id = ?").bind(CLIENT_ID).all<{ id: string }>();
    for (const agent of agents.results) await call(`/admin/api/agents/${agent.id}`, { method: "DELETE" });
    fetched = [];
    const after = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT_ID });
    expect(after).toMatchObject({ status: 401, body: { error: "invalid_client" } });
    expect(fetched).toEqual([]);
  });
});
