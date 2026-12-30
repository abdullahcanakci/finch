// What setup.mjs, deploy.mjs and check.mjs share: settings, the local Wrangler config, running commands.
// Plain Node, no dependencies. Every function takes its folder, its command runner and its output as
// arguments, so scripts/*.test.mjs run them in a temp folder with a fake runner. Wrangler behaviour this
// relies on is recorded in docs/cloudflare-notes.md ("Deploying").

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_FILE = "wrangler.jsonc";
export const LOCAL_FILE = "wrangler.local.jsonc";
export const ENV_FILE = ".env";
export const VAPID_SECRET = "VAPID_PRIVATE_KEY";
export const MIN_NODE = "22.19.0"; // the engines field of package.json
export const MIN_WRANGLER = "4.124.0";
export const CHECKED_WRANGLER = "4.177.0"; // the version whose behaviour docs/cloudflare-notes.md records

const REQUIRED = ["FINCH_HOSTNAME", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "CLOUDFLARE_ACCOUNT_ID"];
export const DEFAULTS = { FINCH_WORKER_NAME: "finch", FINCH_D1_DATABASE: "finch" };
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KV_ID = /^[0-9a-f]{32}$/;
const NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/;
const AUD = /^[0-9a-f]{64}$/;
// The local config is a plain file and vars are not secret, so nothing named like this goes into it.
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE/i;

// ---------------------------------------------------------------------------------------------
// Settings: .env

/** Parses KEY=VALUE lines: `#` comments, optional `export`, optional single or double quotes. */
export function parseDotEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw.trim());
    if (!m) continue;
    const quoted = /^(["'])(.*)\1$/.exec(m[2]);
    out[m[1]] = quoted ? quoted[2] : m[2].replace(/(^|\s+)#.*$/, "").trim();
  }
  return out;
}

function isHostname(value) {
  const labels = value.split(".");
  return labels.length >= 2 && labels.every((label) => LABEL.test(label)) && /^[a-z]{2,63}$/.test(labels.at(-1));
}

function isContact(value) {
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(value)) return true;
  return /^https:\/\/\S+$/.test(value) && URL.canParse(value);
}

function hostnameError(host) {
  if (/^[a-z]+:\/\//i.test(host)) return "write the host name only, without https://.";
  if (/[/:?#]/.test(host)) return "no path, port or query; just the host name, e.g. finch.example.com.";
  if (host.includes("*")) return "a Custom Domain cannot be a wildcard.";
  if (host !== host.toLowerCase()) return "use lower case.";
  if (!isHostname(host)) return `"${host}" is not a host name like finch.example.com.`;
  if (/\.(workers\.dev|cloudflareaccess\.com)$/.test(host)) return "it must be a host on your own zone, not workers.dev or cloudflareaccess.com.";
  return null;
}

/**
 * Checks the settings. Returns `{ values, errors, warnings }`: `values` has the defaults filled in, and
 * `errors` stop everything. Messages name keys, never secret values.
 */
export function validateEnv(env) {
  const errors = [];
  const warnings = [];
  const values = { ...DEFAULTS };
  for (const [key, value] of Object.entries(env)) if (value !== "") values[key] = value;
  for (const key of REQUIRED) if (!values[key]) errors.push(`${key} is missing. See .env.example.`);

  const host = values.FINCH_HOSTNAME;
  const hostError = host && hostnameError(host);
  if (hostError) errors.push(`FINCH_HOSTNAME: ${hostError}`);
  if (values.ACCESS_TEAM_DOMAIN && !TEAM_DOMAIN.test(values.ACCESS_TEAM_DOMAIN)) {
    errors.push("ACCESS_TEAM_DOMAIN should look like your-team.cloudflareaccess.com, without https:// (Zero Trust › Settings).");
  } else if (values.ACCESS_TEAM_DOMAIN === "your-team.cloudflareaccess.com") {
    errors.push("ACCESS_TEAM_DOMAIN is still the example. Yours is in the dashboard under Zero Trust › Settings.");
  }
  if (values.ACCESS_AUD && !AUD.test(values.ACCESS_AUD)) {
    errors.push("ACCESS_AUD should be the application's AUD tag: 64 lower-case hex characters (Access application › Additional settings).");
  }
  if (values.CLOUDFLARE_ACCOUNT_ID && !/^[0-9a-f]{32}$/.test(values.CLOUDFLARE_ACCOUNT_ID)) {
    errors.push("CLOUDFLARE_ACCOUNT_ID should be 32 lower-case hex characters (dashboard › Account home › Account ID).");
  }
  for (const key of Object.keys(DEFAULTS)) {
    if (!NAME.test(values[key])) errors.push(`${key}: "${values[key]}" must be 3 to 63 lower-case letters, digits and dashes, not starting or ending with a dash.`);
  }
  if (values.FINCH_RATE_LIMIT_ID !== undefined && !/^[1-9][0-9]{0,8}$/.test(values.FINCH_RATE_LIMIT_ID)) errors.push("FINCH_RATE_LIMIT_ID should be a positive whole number.");
  if (values.VAPID_SUBJECT === undefined) {
    if (host && !hostError) values.VAPID_SUBJECT = `https://${host}`;
  } else if (!isContact(values.VAPID_SUBJECT)) errors.push("VAPID_SUBJECT should be a mailto: address or an https:// URL.");
  if (env[VAPID_SECRET] !== undefined) warnings.push(`${VAPID_SECRET} in .env is not used. The key is a Worker secret, made by the deploy. Remove it from .env.`);
  // An error, not a warning: without it `wrangler dev`, when there is no .dev.vars, loads .env into the
  // local Worker, a deploy token included.
  if (env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV !== "false") {
    errors.push("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false is missing from .env (see .env.example). Without it `wrangler dev` loads .env into the local Worker.");
  }
  return { values, errors, warnings };
}

/** One line per setting. Anything that looks like a secret is masked. */
export function describeSettings(values, env) {
  const line = (key, text) => `  ${key.padEnd(22)} ${text}`;
  const optional = [...Object.keys(DEFAULTS), "FINCH_RATE_LIMIT_ID", "VAPID_SUBJECT"].filter((key) => values[key] !== undefined);
  return [
    ...[...REQUIRED, ...optional].map((key) => line(key, `${values[key] ?? "(missing)"}${env[key] || !values[key] ? "" : "  (default)"}`)),
    ...Object.keys(env).filter((key) => SECRET_KEY.test(key)).map((key) => line(key, "set (hidden)")),
  ];
}

// ---------------------------------------------------------------------------------------------
// Config: wrangler.local.jsonc from wrangler.jsonc and .env

/** JSON with comments and trailing commas, as wrangler.jsonc allows. Strings are left alone. */
export function parseJsonc(text) {
  const bare = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[^]*?\*\//g, (part) => (part[0] === '"' ? part : ""));
  return JSON.parse(bare.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (part) => (part[0] === '"' ? part : "")));
}

const only = (list, test, what) => {
  const found = (list ?? []).filter(test);
  if (found.length !== 1) throw new Error(`${TEMPLATE_FILE} should have exactly one ${what}`);
  return found[0];
};

/** The queues the Worker consumes. Fixed names: the Worker tells them apart by name (src/services/schedule.ts). */
export const queueNames = (config) => (config.queues?.consumers ?? []).map((consumer) => consumer.queue);
export const kvTitle = (values) => `${values.FINCH_WORKER_NAME}-oauth-kv`;

/**
 * The config to deploy with: the template with the owner's name, host, Access values and resource ids.
 * An id that is not known is left out, and `idsMissing` says so.
 */
export function buildLocalConfig(template, values, ids = {}) {
  const config = structuredClone(template);
  config.name = values.FINCH_WORKER_NAME;
  config.account_id = values.CLOUDFLARE_ACCOUNT_ID;
  config.routes = [{ pattern: values.FINCH_HOSTNAME, custom_domain: true }];
  config.vars = {
    ...template.vars,
    ACCESS_TEAM_DOMAIN: values.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: values.ACCESS_AUD,
    PUBLIC_ORIGIN: `https://${values.FINCH_HOSTNAME}`,
    VAPID_SUBJECT: values.VAPID_SUBJECT,
  };
  const db = only(config.d1_databases, (one) => one.binding === "DB", "D1 binding named DB");
  db.database_name = values.FINCH_D1_DATABASE;
  delete db.database_id;
  if (ids.d1) db.database_id = ids.d1;
  const kv = only(config.kv_namespaces, (one) => one.binding === "OAUTH_KV", "KV binding named OAUTH_KV");
  delete kv.id;
  if (ids.kv) kv.id = ids.kv;
  if (values.FINCH_RATE_LIMIT_ID) only(config.ratelimits, (one) => one.name === "OAUTH_LIMITER", "rate limit named OAUTH_LIMITER").namespace_id = values.FINCH_RATE_LIMIT_ID;
  assertSafe(config);
  return config;
}

/** Refuses a config whose Worker would have an address or a cache that Access does not guard, or would trust anyone. */
export function assertSafe(config) {
  const wrong = [];
  const vars = config.vars ?? {};
  if (!TEAM_DOMAIN.test(vars.ACCESS_TEAM_DOMAIN ?? "") || !AUD.test(vars.ACCESS_AUD ?? "")) wrong.push("ACCESS_TEAM_DOMAIN and ACCESS_AUD must be set, or nobody can be let into /admin");
  if ("DEV_OWNER_EMAIL" in vars) wrong.push("DEV_OWNER_EMAIL is for local development only");
  if ("ACCESS_JWKS" in vars) wrong.push("ACCESS_JWKS is for tests only: it replaces the keys Access signs with");
  for (const key of Object.keys(vars)) if (SECRET_KEY.test(key)) wrong.push(`${key} is a secret, and a var of that name would replace it: use wrangler secret put`);
  if (config.workers_dev !== false || config.preview_urls !== false) wrong.push("workers_dev and preview_urls must be false: Access guards only your host name");
  if (config.assets?.run_worker_first !== true) wrong.push("assets.run_worker_first must be true: otherwise the panel's files are served without the Access check");
  if (config.cache?.enabled) wrong.push("Workers Cache must stay off: it would serve the panel's files without the Access check");
  if (wrong.length) throw new Error(`Refusing this configuration:\n${wrong.map((line) => `  - ${line}`).join("\n")}`);
}

export const idsMissing = (ids) => [...(ids.d1 ? [] : ["the D1 database's id"]), ...(ids.kv ? [] : ["the KV namespace's id"])];

export const readTemplate = (root) => parseJsonc(readFileSync(join(root, TEMPLATE_FILE), "utf8"));

/** The ids in an existing local config: none when there is no such file, or they are of a database of another name. */
export function readLocalIds(root, values) {
  const path = join(root, LOCAL_FILE);
  if (!existsSync(path)) return {};
  let config;
  try {
    config = parseJsonc(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${LOCAL_FILE} exists but cannot be read. Fix it or move it away, then run again.`);
  }
  const db = config.d1_databases?.find((one) => one.binding === "DB");
  const kv = config.kv_namespaces?.find((one) => one.binding === "OAUTH_KV");
  const sameAccount = config.account_id === values.CLOUDFLARE_ACCOUNT_ID;
  return {
    ...(sameAccount && db?.database_name === values.FINCH_D1_DATABASE && UUID.test(db.database_id ?? "") && db.database_id !== PLACEHOLDER_ID ? { d1: db.database_id } : {}),
    ...(sameAccount && config.name === values.FINCH_WORKER_NAME && KV_ID.test(kv?.id ?? "") ? { kv: kv.id } : {}),
  };
}

export const renderLocalConfig = (config) =>
  `// Written by \`npm run setup\` and \`npm run deploy\` from ${TEMPLATE_FILE} and ${ENV_FILE}. Do not commit (it is in .gitignore).
// Every run overwrites it and keeps only the resource ids. Change ${ENV_FILE} or the template instead.
${JSON.stringify(config, null, 2)}
`;

/** Writes the local config. Returns whether that changed it. */
export function writeLocalConfig(root, values, ids) {
  const path = join(root, LOCAL_FILE);
  const text = renderLocalConfig(buildLocalConfig(readTemplate(root), values, ids));
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  writeFileSync(path, text);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Commands

/** A failure with a message for the person at the terminal. */
export class Stop extends Error {}

const cfg = ["--config", LOCAL_FILE];
export const wrangler = {
  whoami: ["whoami", "--json"],
  d1List: ["d1", "list", "--json", ...cfg],
  // Captured and told not to: it offers to write the new id into the config itself.
  d1Create: (name) => ["d1", "create", name, "--no-update-config", ...cfg],
  queueInfo: (name) => ["queues", "info", name, ...cfg],
  queueCreate: (name) => ["queues", "create", name, ...cfg],
  kvList: ["kv", "namespace", "list", ...cfg],
  kvCreate: (title) => ["kv", "namespace", "create", title, "--no-update-config", ...cfg],
  migrationsList: ["d1", "migrations", "list", "DB", "--remote", ...cfg],
  migrationsApply: ["d1", "migrations", "apply", "DB", "--remote", ...cfg],
  secretList: ["secret", "list", ...cfg],
  secretPut: ["secret", "put", VAPID_SECRET, ...cfg],
  deploy: ["deploy", ...cfg],
};

export const show = (tool, args) => [...(tool === "wrangler" ? ["npx", "wrangler"] : [tool]), ...args].join(" ");

/**
 * Runs a command. `capture: true` collects its output instead of showing it, and leaves it no terminal, so
 * that it asks nothing. Otherwise it has the terminal: `wrangler deploy` asks before it takes over an existing
 * DNS record, but only when it can, and takes it over silently when it cannot.
 */
export function defaultRunner(root) {
  return (tool, args, { capture = false, env, input } = {}) =>
    new Promise((done) => {
      const [command, commandArgs] = tool === "wrangler" ? [process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), ...args]] : [tool, args];
      const out = capture ? "pipe" : "inherit";
      const child = spawn(command, commandArgs, {
        cwd: root,
        env: { ...process.env, ...env },
        // `input` goes to the command's stdin and is never echoed (`wrangler secret put` reads it).
        stdio: [input === undefined ? (capture ? "ignore" : "inherit") : "pipe", out, out],
        shell: tool === "npm" && process.platform === "win32",
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (data) => (stdout += data));
      child.stderr?.on("data", (data) => (stderr += data));
      child.on("error", (error) => done({ code: 127, stdout, stderr: String(error) }));
      child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
      if (input !== undefined) child.stdin.end(input);
    });
}

/** The JSON of a captured command, with warnings around it left out; null when there is none. */
export function parseOutput(stdout, open = "[") {
  const end = stdout.lastIndexOf(open === "[" ? "]" : "}");
  for (const match of stdout.matchAll(open === "[" ? /^\s*\[/gm : /^\s*\{/gm)) {
    try {
      return JSON.parse(stdout.slice(match.index, end + 1));
    } catch {
      // "[WARNING] ..." also begins like a list.
    }
  }
  return null;
}

const output = (result) => (result.stderr.trim() || result.stdout.trim()).trim();

/** Wrangler reads .env itself too. Passed on as well, so that --env-file counts and every command uses the same account. */
const accountEnv = (values) => ({
  CLOUDFLARE_ACCOUNT_ID: values.CLOUDFLARE_ACCOUNT_ID,
  ...(values.CLOUDFLARE_API_TOKEN ? { CLOUDFLARE_API_TOKEN: values.CLOUDFLARE_API_TOKEN } : {}),
});

/** The ways a script runs Wrangler. */
export function commands({ run, log, values }) {
  const env = accountEnv(values);
  const failed = (args, result) => new Stop(`${show("wrangler", args)} failed (exit ${result.code}).${output(result) ? `\n${output(result)}` : ""}`);
  return {
    capture: (args, options) => run("wrangler", args, { capture: true, env, ...options }),
    failed,
    /** A captured command that must succeed. */
    async must(args) {
      const result = await run("wrangler", args, { capture: true, env });
      if (result.code !== 0) throw failed(args, result);
      return result.stdout;
    },
    async list(args) {
      const found = parseOutput(await this.must(args));
      if (!Array.isArray(found)) throw new Stop(`${show("wrangler", args)} gave no list that can be read. Nothing was changed because of it.`);
      return found;
    },
    /** A command with the terminal, which may ask something. */
    async attached(tool, args) {
      log(`  $ ${show(tool, args)}`);
      const result = await run(tool, args, tool === "wrangler" ? { env } : {});
      if (result.code !== 0) throw new Stop(`${show(tool, args)} failed (exit ${result.code}).`);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Checks before anything else

function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => version.split(/[.-]/).slice(0, 3).map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function installedWrangler(root) {
  try {
    return JSON.parse(readFileSync(join(root, "node_modules/wrangler/package.json"), "utf8")).version;
  } catch {
    return null;
  }
}

/** Reads and checks .env and the tools. Changes nothing, contacts nobody. Throws Stop with everything that is wrong. */
export function checkLocal({ root, log, envFile = join(root, ENV_FILE), nodeVersion = process.versions.node }) {
  if (!existsSync(envFile)) throw new Stop(`No ${envFile === join(root, ENV_FILE) ? ENV_FILE : envFile}. Copy .env.example to .env and fill it in (README, "Install").`);
  const env = parseDotEnv(readFileSync(envFile, "utf8"));
  const { values, errors, warnings } = validateEnv(env);
  log("Settings:");
  for (const line of describeSettings(values, env)) log(line);
  if (compareVersions(nodeVersion, MIN_NODE) < 0) errors.push(`Node ${nodeVersion} is too old; Finch needs ${MIN_NODE} or later.`);
  else if (Number(nodeVersion.split(".")[0]) % 2 === 1) warnings.push(`Node ${nodeVersion} is not an LTS release. Node 22 or 24 is safer.`);
  const version = installedWrangler(root);
  if (!version) errors.push("Wrangler is not installed. Run `npm install`.");
  else if (compareVersions(version, MIN_WRANGLER) < 0) errors.push(`Wrangler ${version} is too old. Run \`npm install\`.`);
  else if (version !== CHECKED_WRANGLER) warnings.push(`Wrangler ${version}: these scripts were written against ${CHECKED_WRANGLER}.`);
  for (const warning of warnings) log(`! ${warning}`);
  if (errors.length) throw new Stop(errors.join("\n"));
  return values;
}

/** That Wrangler is logged in, and to the account in .env. */
export async function checkLogin({ run, log, values }) {
  const result = await run("wrangler", wrangler.whoami, { capture: true, env: accountEnv(values) });
  const info = parseOutput(result.stdout, "{");
  if (info === null) throw new Stop(`${show("wrangler", wrangler.whoami)} gave no answer that can be read (exit ${result.code}).${output(result) ? `\n${output(result)}` : ""}`);
  if (!info.loggedIn) throw new Stop("Wrangler is not logged in. Run `npx wrangler login`, or set CLOUDFLARE_API_TOKEN in your shell or .env.");
  const accounts = Array.isArray(info.accounts) ? info.accounts : [];
  if (accounts.length && !accounts.some((account) => account.id === values.CLOUDFLARE_ACCOUNT_ID)) {
    throw new Stop("Wrangler is logged in, but not to the account in CLOUDFLARE_ACCOUNT_ID. Log in to that account, or fix the id.");
  }
  log("✓ Wrangler is logged in to the account.");
}

// ---------------------------------------------------------------------------------------------
// Steps that setup and deploy share

/**
 * Applies what the database does not have yet. `migrations apply` asks first, and answers "no" with exit
 * code 0, so the list is read again afterwards.
 */
export async function applyMigrations({ cf, log }) {
  const pending = async () => !/No migrations to apply/i.test(await cf.must(wrangler.migrationsList));
  if (!(await pending())) return log("  The database is up to date.");
  await cf.attached("wrangler", wrangler.migrationsApply);
  if (await pending()) throw new Stop("Migrations are still waiting, so this stops here: the new code must not run on the old tables.");
}

/** A new P-256 key pair as the private JWK the Worker reads. */
export async function generateVapidKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify({ kty, crv, x, y, d });
}

/**
 * Sets the web push key when, and only when, the Worker provably has none: replacing one would silently cut
 * off every subscribed device. The key goes to Wrangler on stdin and is never printed or stored here.
 * Answers "set", "kept", "no worker" (there is nothing to give it to yet) or "failed", which stops nothing:
 * Finch works without web push.
 */
export async function ensureVapidKey({ cf, log, generate = generateVapidKey }) {
  const listed = await cf.capture(wrangler.secretList);
  if (listed.code !== 0 && /Worker "[^"]*"[^\n]* not found/i.test(listed.stdout + listed.stderr)) return "no worker";
  const secrets = listed.code === 0 ? parseOutput(listed.stdout) : null;
  if (!Array.isArray(secrets)) {
    log(`! The Worker's secrets could not be listed, so ${VAPID_SECRET} was left alone. Web push stays as it is. To try again: npm run setup\n${output(listed)}`);
    return "failed";
  }
  if (secrets.some((secret) => secret?.name === VAPID_SECRET)) {
    log(`  ${VAPID_SECRET} is set, and stays.`);
    return "kept";
  }
  log(`  $ ${show("wrangler", wrangler.secretPut)}  (a new key, made here, on stdin)`);
  const key = await generate();
  const put = await cf.capture(wrangler.secretPut, { input: key });
  if (put.code !== 0) {
    log(`! ${VAPID_SECRET} could not be set, so web push stays off. To try again: npm run setup\n${output(put).replaceAll(key, "[hidden]")}`);
    return "failed";
  }
  return "set";
}

// ---------------------------------------------------------------------------------------------
// Command line

/** `--flag`, `--option value` and `--option=value`; anything unknown is an error, so a misspelt --dry-run never runs for real. */
export function parseArgs(argv, { flags = [], options = [], positional = 0 } = {}) {
  const out = { rest: [] };
  const camel = (name) => name.replace(/-(.)/g, (_, letter) => letter.toUpperCase());
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]) ?? [];
    if (name === undefined) {
      if (argv[i].startsWith("-") || out.rest.length === positional) throw new Stop(`Unknown argument: ${argv[i]}`);
      out.rest.push(argv[i]);
    } else if (flags.includes(name) && inline === undefined) out[camel(name)] = true;
    else if (options.includes(name)) {
      const value = inline ?? argv[++i];
      if (!value || (inline === undefined && value.startsWith("--"))) throw new Stop(`--${name} needs a value`);
      out[camel(name)] = value;
    } else throw new Stop(`Unknown argument: ${argv[i]}`);
  }
  return out;
}

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const isMain = (url) => !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(url);
