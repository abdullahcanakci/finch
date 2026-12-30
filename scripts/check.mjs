#!/usr/bin/env node
// What a stranger gets from a Finch that is running: `npm run check` for the host in .env, or
// `npm run check -- https://finch.example.com`. Sends signed-out requests only, writes nothing, and needs no key.
//
//   --team-domain <host>  the Access login that /admin must lead to (from .env when no address is given)
//   --expect <what>       who answers under /admin for a signed-out visitor:
//     access     Cloudflare Access sends them to its login (the default, and the only one for a real host)
//     worker     localhost only: no Access there, so the Worker itself must refuse with 401
//     dev-owner  localhost only: DEV_OWNER_EMAIL makes every visitor the owner, so the panel must be served
//   --env-file <file>     read the host from there instead of .env

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENV_FILE, isMain, parseArgs, parseDotEnv, ROOT, Stop, validateEnv } from "./lib.mjs";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MODES = ["access", "worker", "dev-owner"];
const TIMEOUT_MS = 15_000;

/** One script of the built panel, with the name it really has: a made-up name is a 404 also where files leak. */
export function builtAsset(root) {
  const folder = join(root, "ui/dist/assets");
  return existsSync(folder) ? (readdirSync(folder).find((name) => name.endsWith(".js")) ?? null) : null;
}

export function target({ address, expect = "access", teamDomain }) {
  if (!MODES.includes(expect)) throw new Stop(`--expect is one of ${MODES.join(", ")}`);
  if (!URL.canParse(address)) throw new Stop(`"${address}" is not an address like https://finch.example.com`);
  const url = new URL(address);
  if (url.pathname !== "/" || url.search || url.hash || url.username) throw new Stop("Give the address only, without a path");
  const local = LOOPBACK.has(url.hostname);
  if (!local && url.protocol !== "https:") throw new Stop("Give the https:// address. Plain http is checked too");
  // Never a way to make a real deployment pass without Access.
  if (!local && expect !== "access") throw new Stop(`--expect ${expect} is for localhost only`);
  return { origin: url.origin, host: url.host, local, expect, teamDomain };
}

class Failed extends Error {}
const must = (condition, message) => {
  if (!condition) throw new Failed(message);
};

/** The requests and what each must answer: `[group, name, run]`. `run` returns a note, or throws Failed. */
function plan({ origin, host, local, expect, teamDomain }, { asset, get, id }) {
  const header = (response, name, value) => {
    const found = response.headers.get(name);
    must(value instanceof RegExp ? value.test(found ?? "") : found === value, `${name} is ${found === null ? "missing" : `"${found}"`}`);
  };
  const status = (response, wanted) => must(response.status === wanted, `answered ${response.status}, not ${wanted}`);
  const safePage = (response, referrer = "no-referrer") => {
    header(response, "X-Content-Type-Options", "nosniff");
    header(response, "Referrer-Policy", referrer);
    header(response, "X-Frame-Options", "DENY");
    header(response, "Content-Security-Policy", /default-src 'none'|default-src 'self'/);
    header(response, "Content-Security-Policy", /frame-ancestors 'none'/);
  };
  const json = (response) => {
    try {
      return JSON.parse(response.text);
    } catch {
      throw new Failed("did not answer JSON");
    }
  };

  const throughAccess = (path) => async () => {
    const response = await get(path);
    const to = response.headers.get("Location") ?? "";
    const login = URL.canParse(to) ? new URL(to) : null;
    if (response.status === 401 || response.status === 403) {
      throw new Failed(`answered ${response.status}: refused, but Access is not in front, so you could not sign in either. The Access application needs this host and the path "admin" (not "admin/*")`);
    }
    must(response.status < 200 || response.status > 299, `answered ${response.status}: THIS IS OPEN TO EVERYBODY`);
    must(response.status === 302 && login?.protocol === "https:" && login.hostname.endsWith(".cloudflareaccess.com"), `answered ${response.status}${to ? ` to ${login?.host ?? to}` : ""}, not a redirect to the Access login`);
    must(!teamDomain || login.hostname === teamDomain, `leads to the login of ${login.hostname}, not ${teamDomain}`);
    return "to the Access login";
  };
  const refusedByWorker = (path) => async () => {
    const response = await get(path);
    status(response, 401);
    if (!path.startsWith("/admin/api")) safePage(response);
    header(response, "Cache-Control", "no-store");
  };
  const served = (path, type, more = () => {}) => async () => {
    const response = await get(path);
    status(response, 200);
    header(response, "Content-Type", type);
    more(response);
  };
  const asPanel = (response) => {
    safePage(response);
    header(response, "Cache-Control", "no-cache");
  };

  const guarded = ["/admin", "/admin/", "/admin/api/health", "/admin/api/projects", "/admin/sw.js", "/admin/manifest.webmanifest", `/admin/assets/${asset}`, "/admin/oauth/authorize"];
  const panel =
    expect !== "dev-owner"
      ? guarded.map((path) => [`GET ${path}`, (expect === "access" ? throughAccess : refusedByWorker)(path)])
      : [
          ["GET /admin", async () => { const response = await get("/admin"); status(response, 302); header(response, "Location", "/admin/"); }],
          ["GET /admin/", served("/admin/", /^text\/html/, asPanel)],
          ["GET /admin/api/health", served("/admin/api/health", /^application\/json/)],
          ["GET /admin/sw.js", served("/admin/sw.js", /^text\/javascript/, asPanel)],
          ["GET /admin/manifest.webmanifest", served("/admin/manifest.webmanifest", /^application\/manifest\+json/, asPanel)],
          [`GET /admin/assets/${asset}`, served(`/admin/assets/${asset}`, /javascript/, (response) => { safePage(response); header(response, "Cache-Control", /immutable/); })],
          ["GET /admin/oauth/authorize", async () => { const response = await get("/admin/oauth/authorize"); status(response, 400); safePage(response, "same-origin"); }], // why it differs: src/connect-page.ts
        ];

  const absent = (path) => [`GET ${path}`, async () => {
    const response = await get(path);
    status(response, 404);
    must(!/<div id="root"|<svg|"start_url"/.test(response.text), "answered 404 with a file of the panel");
  }];

  const ingest = (method) => [`${method} /in/<unknown id>`, async () => {
    const response = await get(`/in/${id}`, { method });
    status(response, 200);
    must(response.text === "", "the answer is not empty");
    header(response, "Cache-Control", "no-store");
  }];

  const metadata = (path, wanted) => [`GET ${path}`, async () => {
    const response = await get(path);
    status(response, 200);
    const body = json(response);
    for (const [key, value] of Object.entries(wanted)) {
      const found = Array.isArray(body[key]) ? body[key][0] : body[key];
      must(found === value, `${key} is ${JSON.stringify(found)}, not ${JSON.stringify(value)}`);
    }
  }];
  const resource = { resource: `${origin}/mcp`, authorization_servers: origin };
  const rpc = { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' };

  const plainHttp = async () => {
    let page;
    try {
      page = await get(`http://${host}/status/${id}`);
    } catch {
      return "refused";
    }
    const to = page.headers.get("Location") ?? "";
    if (page.status >= 301 && page.status <= 308 && to.startsWith(`https://${host}/`)) return "redirected to https";
    const mcp = await get(`http://${host}/mcp`, rpc);
    must(mcp.status === 403, `/mcp answered ${mcp.status} over plain http`);
    return { warning: "keys are refused over plain http, but pages are not redirected: turn on Always Use HTTPS (SSL/TLS › Edge Certificates)" };
  };

  const groups = [
    [`Signed out, under /admin (expecting: ${expect})`, panel],
    ["The panel's files are nowhere else", [absent("/index.html"), absent("/finch.svg"), absent("/sw.js"), absent("/manifest.webmanifest"), absent(`/assets/${asset}`), absent("/icons/index.html")]],
    ["Public", [
      ["GET /", async () => { const response = await get("/"); status(response, 302); header(response, "Location", `${origin}/admin/`); }],
      // Public on purpose: a phone fetches the Home Screen icon without the Access session.
      ["GET /icons/icon-192.png", served("/icons/icon-192.png", /^image\/png/, (response) => header(response, "X-Content-Type-Options", "nosniff"))],
      ingest("GET"),
      ingest("POST"),
      ["GET /status/<unknown>", async () => {
        const response = await get(`/status/${id}`);
        status(response, 404);
        header(response, "Content-Type", /^text\/html/);
        must(response.text.includes("There is no status page here."), "is not Finch's page");
        safePage(response);
      }],
      ["GET /status/<unknown>.json", async () => status(await get(`/status/${id}.json`), 404)],
    ]],
    ["Agents, without a key", [
      ["POST /mcp", async () => {
        const response = await get("/mcp", rpc);
        status(response, 401);
        const challenge = response.headers.get("WWW-Authenticate") ?? "";
        must(challenge.includes(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`), `WWW-Authenticate does not say where to sign in: "${challenge}"`);
      }],
      ["POST /api/v1/projects/<any>/deployment", async () => {
        const response = await get("/api/v1/projects/any/deployment", { method: "POST" });
        status(response, 401);
        header(response, "WWW-Authenticate", /^Bearer /);
      }],
      metadata("/.well-known/oauth-protected-resource/mcp", resource),
      metadata("/.well-known/oauth-protected-resource", resource),
      metadata("/.well-known/oauth-authorization-server", { issuer: origin, authorization_endpoint: `${origin}/admin/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register` }),
    ]],
    ["Plain http://", [["http is redirected or refused", local ? () => ({ skipped: "localhost has no https" }) : plainHttp]]],
  ];
  return groups;
}

/** Runs every check, whatever fails before it. Returns the number of failures. */
export async function check({ target: to, asset, log, fetcher = fetch, id = crypto.randomUUID().replaceAll("-", "") }) {
  const get = async (path, init = {}) => {
    const url = path.startsWith("http://") ? path : `${to.origin}${path}`;
    const response = await fetcher(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  log(`Checking ${to.origin}`);
  let failures = 0;
  let count = 0;
  if (asset === null) {
    log("  ✗ There is no built panel in ui/dist to take file names from. Run `npm run build` first.");
    return 1;
  }
  for (const [title, checks] of plan(to, { asset, get, id })) {
    log(`\n${title}`);
    for (const [name, run] of checks) {
      count++;
      try {
        const note = await run();
        if (note?.skipped) log(`  - ${name}: skipped, ${note.skipped}`);
        else if (note?.warning) log(`  ! ${name}: ${note.warning}`);
        else log(`  ✓ ${name}${note ? `  (${note})` : ""}`);
      } catch (error) {
        failures++;
        log(`  ✗ ${name}: ${error instanceof Failed ? error.message : `no answer (${error.cause?.code ?? error.message})`}`);
      }
    }
  }
  log(`\n${failures ? `${failures} of ${count} checks failed.` : `All ${count} checks passed.`}`);
  return failures;
}

export async function main(argv, { root = ROOT, log = console.log, fetcher = fetch } = {}) {
  try {
    const args = parseArgs(argv, { options: ["expect", "team-domain", "env-file"], positional: 1 });
    let [address] = args.rest;
    let teamDomain = args.teamDomain;
    if (address === undefined) {
      const file = args.envFile ? resolve(args.envFile) : join(root, ENV_FILE);
      if (!existsSync(file)) throw new Stop("Give an address, e.g. npm run check -- https://finch.example.com, or fill in .env");
      const { values, errors } = validateEnv(parseDotEnv(readFileSync(file, "utf8")));
      if (errors.length) throw new Stop(errors.join("\n"));
      address = `https://${values.FINCH_HOSTNAME}`;
      teamDomain ??= values.ACCESS_TEAM_DOMAIN;
    }
    return (await check({ target: target({ address, expect: args.expect, teamDomain }), asset: builtAsset(root), log, fetcher })) ? 1 : 0;
  } catch (error) {
    log(`✗ ${error.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
