// For scripts/*.test.mjs: a temp folder that looks like the project, and a stand-in for Wrangler and npm that
// plays a Cloudflare account. Nothing is spawned and nothing leaves the machine.

import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKED_WRANGLER, ROOT } from "./lib.mjs";

export const AUD = "a".repeat(64);
export const ACCOUNT = "0123456789abcdef".repeat(2);
export const D1_ID = "11111111-1111-4111-8111-111111111111";
export const KV_ID = "b".repeat(32);
export const TEAM = "team.cloudflareaccess.com";
export const VALID = {
  FINCH_HOSTNAME: "finch.example.com",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
};
export const envText = (env) => Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join("");

export function project(env = VALID) {
  const root = mkdtempSync(join(tmpdir(), "finch-scripts-"));
  cpSync(join(ROOT, "wrangler.jsonc"), join(root, "wrangler.jsonc"));
  mkdirSync(join(root, "node_modules/wrangler"), { recursive: true });
  writeFileSync(join(root, "node_modules/wrangler/package.json"), JSON.stringify({ version: CHECKED_WRANGLER }));
  mkdirSync(join(root, "ui/dist/assets"), { recursive: true });
  writeFileSync(join(root, "ui/dist/index.html"), "<!doctype html>");
  writeFileSync(join(root, "ui/dist/assets/index-abc123.js"), "");
  if (env) writeFileSync(join(root, ".env"), envText(env));
  return root;
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const no = (stderr) => ({ code: 1, stdout: "", stderr });

/**
 * An account behind a fake runner. `ran` has every command as one line; `fail` maps the start of a command to
 * the answer it gets instead.
 */
export function account({ d1 = [], kv = [], queues = [], worker = false, secrets = [], pending = true, loggedIn = true, accountId = ACCOUNT, declineMigrations = false, fail = {} } = {}) {
  const state = { d1: [...d1], kv: [...kv], queues: [...queues], worker, secrets: [...secrets], pending, ran: [], inputs: [], calls: [] };
  const answer = (args) => {
    const line = args.filter((arg, index) => arg !== "--config" && args[index - 1] !== "--config").join(" ");
    const [what] = Object.entries(fail).filter(([start]) => line.startsWith(start)).map(([, result]) => result);
    if (what) return what;
    if (line === "whoami --json") return ok(JSON.stringify({ loggedIn, accounts: [{ id: accountId, name: "x" }] }));
    if (line === "d1 list --json") return ok(JSON.stringify(state.d1));
    if (line.startsWith("d1 create ")) return state.d1.push({ name: args[2], uuid: D1_ID }), ok("Created");
    if (line === "kv namespace list") return ok(`▲ [WARNING] something\n${JSON.stringify(state.kv, null, 2)}\n`);
    if (line.startsWith("kv namespace create ")) return state.kv.push({ title: args[3], id: KV_ID }), ok("Created");
    if (line.startsWith("queues info ")) return state.queues.includes(args[2]) ? ok("Queue Name: x") : no(`✘ [ERROR] Queue "${args[2]}" does not exist. To create it, run: wrangler queues create ${args[2]}`);
    if (line.startsWith("queues create ")) return state.queues.push(args[2]), ok("Created");
    if (line === "d1 migrations list DB --remote") return ok(state.pending ? "Migrations to be applied:\n0001_init.sql" : "✅ No migrations to apply!");
    if (line === "d1 migrations apply DB --remote") return (state.pending = declineMigrations), ok();
    if (line === "secret list") return state.worker ? ok(JSON.stringify(state.secrets.map((name) => ({ name, type: "secret_text" })))) : no('✘ [ERROR] Worker "finch" not found.\n\nIf this is a new Worker, run `wrangler deploy` first to create it.');
    if (line.startsWith("secret put ")) return state.secrets.push(args[2]), ok("Success");
    if (line === "deploy" || line.startsWith("deploy --dry-run")) return line === "deploy" && (state.worker = true), ok();
    throw new Error(`Unexpected command: ${line}`);
  };
  state.run = async (tool, args, options = {}) => {
    state.ran.push(`${tool} ${args.join(" ")}`);
    state.calls.push({ tool, args, options });
    if (options.input !== undefined) state.inputs.push(options.input);
    if (tool === "npm") return fail[`npm ${args.join(" ")}`] ?? ok();
    return answer(args);
  };
  return state;
}

/** An account and a folder after a complete setup. */
export const readyAccount = (over = {}) =>
  account({ d1: [{ name: "finch", uuid: D1_ID }], kv: [{ title: "finch-oauth-kv", id: KV_ID }], queues: ["finch-alerts", "finch-alerts-dead"], pending: false, ...over });

/** Collects what a script says. */
export function logger() {
  const lines = [];
  return { log: (line) => lines.push(line), text: () => lines.join("\n") };
}
