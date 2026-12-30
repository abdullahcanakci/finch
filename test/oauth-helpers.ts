import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/env";
import { accessEnv, call, type CallOptions, ORIGIN } from "./api-helpers";
import { env } from "./helpers";
import type { Grants } from "./mcp-helpers";

/*
 * A scripted OAuth client, as a Claude app would act: register (DCR), send the owner's browser to
 * /admin/oauth/authorize, fill in the form on that page, then exchange the code with PKCE. The page is
 * read and posted as a browser would. Every request goes through the Worker's fetch.
 */

export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "http://localhost:3118/callback";

/** One request to the Worker, without any Access token unless given in headers. */
export async function workerFetch(path: string, init: RequestInit = {}, options: { env?: Env; origin?: string } = {}): Promise<Response> {
  const request = new Request(`${options.origin ?? ORIGIN}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, options.env ?? accessEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

export interface Client {
  client_id: string;
  client_name?: string;
}

/** RFC 7591 registration of a public client, as Claude does it. */
export async function register(metadata: Record<string, unknown> = {}, env?: Env): Promise<{ status: number; body: any }> {
  const response = await workerFetch(
    "/oauth/register",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code (test)",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...metadata,
      }),
    },
    { env },
  );
  return { status: response.status, body: await response.json() };
}

export async function registerClient(metadata: Record<string, unknown> = {}): Promise<Client> {
  const { status, body } = await register(metadata);
  if (status !== 201) throw new Error(`registration answered ${status}: ${JSON.stringify(body)}`);
  return body;
}

export interface Authorization {
  query: string;
  state: string;
  verifier: string;
}

/** The query string a client sends the browser to the approval page with. */
export async function authorization(client: Client, overrides: Record<string, string | null> = {}): Promise<Authorization> {
  const { verifier, challenge } = await pkce();
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: RESOURCE,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  return { query: params.toString(), state, verifier };
}

/** The consent binding cookie(s) from Set-Cookie, as the browser would send them back. */
export function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

export const AUTHORIZE = "/admin/oauth/authorize";

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]!);

export interface Page {
  status: number;
  html: string;
  response: Response;
  /** The one-time handle in the form; "" when the page has no form. */
  handle: string;
  /** The binding cookie the page set. */
  cookie: string;
  title: string;
  /** Where the page sends the browser, or the link back to the app on an error page. */
  next: string | null;
  /** The checkboxes that are ticked, as "field permission". */
  ticked: string[];
}

export async function readPage(response: Response): Promise<Page> {
  const html = await response.text();
  const find = (pattern: RegExp) => unescape(pattern.exec(html)?.[1] ?? "");
  return {
    status: response.status,
    html,
    response,
    handle: find(/name="handle" value="([^"]*)"/),
    cookie: cookiesFrom(response),
    title: find(/<h1>([^<]*)<\/h1>/),
    next: find(/http-equiv="refresh" content="0;url=([^"]*)"/) || find(/class="button" href="([^"]*)"/) || null,
    ticked: [...html.matchAll(/name="([^"]+)" value="([^"]+)" checked/g)].map((match) => `${match[1]} ${match[2]}`),
  };
}

/** The approval page opening, for the signed-in owner. */
export const openPage = async (auth: Pick<Authorization, "query">, options: CallOptions = {}): Promise<Page> =>
  readPage(await call(`${AUTHORIZE}?${auth.query}`, options));

export interface Decision {
  decision?: string;
  name?: string;
  /** By project id; "*" is every project. */
  grants?: Grants;
}

/** The form sent, as the owner's browser would: with the page's cookie, from this origin. */
export async function decide(auth: Pick<Authorization, "query">, page: Pick<Page, "handle" | "cookie">, input: Decision = {}, options: CallOptions = {}): Promise<Page> {
  const form = new URLSearchParams({ handle: page.handle, name: input.name ?? "Claude Code", decision: input.decision ?? "allow" });
  for (const [project, permissions] of Object.entries(input.grants ?? { "*": ["read"] })) {
    for (const permission of permissions) form.append(project === "*" ? "all_projects" : `project:${project}`, permission);
  }
  const { headers, ...rest } = options;
  return readPage(
    await call(`${AUTHORIZE}?${auth.query}`, {
      method: "POST",
      rawBody: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN, Cookie: page.cookie, ...headers },
      ...rest,
    }),
  );
}

/** The code and state on the redirect back to the client. */
export function codeFrom(redirectTo: string): { code: string | null; state: string | null; iss: string | null; error: string | null } {
  const url = new URL(redirectTo);
  return {
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    iss: url.searchParams.get("iss"),
    error: url.searchParams.get("error"),
  };
}

/** A form POST to the token endpoint. */
export async function tokenRequest(form: Record<string, string>, env?: Env): Promise<{ status: number; body: any }> {
  const response = await workerFetch(
    "/oauth/token",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() },
    { env },
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope?: string;
  resource?: string;
}

/**
 * The whole flow for one client: authorize, approve with these grants, exchange the code.
 * Returns the tokens and the agent id the approval created.
 */
export async function connect(client: Client, input: Decision = {}): Promise<{ tokens: Tokens; agentId: string }> {
  const auth = await authorization(client);
  const page = await openPage(auth);
  if (page.status !== 200) throw new Error(`the page answered ${page.status}: ${page.html}`);
  const allowed = await decide(auth, page, input);
  if (allowed.status !== 200) throw new Error(`the approval answered ${allowed.status}: ${allowed.html}`);
  const { code } = codeFrom(allowed.next!);
  const exchanged = await tokenRequest({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: auth.verifier,
    resource: RESOURCE,
  });
  if (exchanged.status !== 200) throw new Error(`token answered ${exchanged.status}: ${JSON.stringify(exchanged.body)}`);
  const row = await env.DB.prepare("SELECT id FROM agents WHERE oauth_client_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1")
    .bind(client.client_id)
    .first<{ id: string }>();
  return { tokens: exchanged.body, agentId: row!.id };
}
