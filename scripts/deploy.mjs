#!/usr/bin/env node
// Deploys Finch to your own Cloudflare account: `npm run deploy`, after `npm run setup`. With
// `npm run deploy -- --dry-run` it tests, builds and bundles here, and prints what it would do in the account.
//
//   --dry-run          change nothing outside this folder, and contact nobody
//   --skip-tests       deploy without running the tests and typechecks
//   --env-file <file>  read the settings from there instead of .env

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { builtAsset, check, target } from "./check.mjs";
import {
  applyMigrations, buildLocalConfig, checkLocal, checkLogin, commands, defaultRunner, ensureVapidKey, idsMissing, isMain, LOCAL_FILE, parseArgs, queueNames,
  readLocalIds, readTemplate, ROOT, show, Stop, VAPID_SECRET, wrangler, writeLocalConfig,
} from "./lib.mjs";

const TESTS = [["test"], ["run", "typecheck"], ["run", "ui:test"], ["run", "ui:typecheck"]];
const BUILD = ["run", "build"];
/** A new Custom Domain gets its DNS record and certificate after the deploy, which can take some minutes. */
const WAIT_MS = 5 * 60_000;
const WAIT_STEP_MS = 10_000;

/** The Access team exists: a misspelt one would lock the owner out, with a Worker that can verify nobody. */
async function checkTeam(teamDomain, fetcher) {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  let keys;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
    keys = response.ok ? (await response.json()).keys : undefined;
  } catch {
    // Said below, whatever it was.
  }
  if (!Array.isArray(keys) || !keys.length) throw new Stop(`${url} gave no signing keys, so nobody could sign in. Is ACCESS_TEAM_DOMAIN right?`);
}

/** What must exist before the deploy. Changes nothing. */
async function preconditions({ cf, run, log, values, config, fetcher }) {
  await checkLogin({ run, log, values });
  await checkTeam(values.ACCESS_TEAM_DOMAIN, fetcher);
  log("✓ The Access team answers with its signing keys.");
  const missing = [];
  for (const queue of queueNames(config)) {
    const info = await cf.capture(wrangler.queueInfo(queue));
    if (info.code === 0) continue;
    if (!/does not exist/i.test(info.stdout + info.stderr)) throw cf.failed(wrangler.queueInfo(queue), info);
    missing.push(`queue "${queue}"`);
  }
  const [d1, kv] = [await cf.list(wrangler.d1List), await cf.list(wrangler.kvList)];
  const ids = { d1: config.d1_databases.find((one) => one.binding === "DB").database_id, kv: config.kv_namespaces.find((one) => one.binding === "OAUTH_KV").id };
  if (!d1.some((one) => one?.uuid === ids.d1)) missing.push("the D1 database");
  if (!kv.some((one) => one?.id === ids.kv)) missing.push("the KV namespace");
  if (missing.length) throw new Stop(`Not in the account: ${missing.join(", ")}. Run \`npm run setup\`.`);
  log("✓ The queues, the database and the KV namespace exist.");
}

async function local({ run, log, skipTests, root }) {
  const npm = async (args) => {
    log(`\n→ npm ${args.join(" ")}`);
    const { code } = await run("npm", args);
    if (code !== 0) throw new Stop(`npm ${args.join(" ")} failed, so nothing is deployed.`);
  };
  if (skipTests) log("\n! Tests and typechecks skipped (--skip-tests).");
  else for (const args of TESTS) await npm(args);
  await npm(BUILD);
  if (!existsSync(join(root, "ui/dist/index.html"))) throw new Stop("The build left no ui/dist/index.html.");
}

/** Bundles as a deploy would, from a config outside the folder, so that wrangler.local.jsonc is left alone. */
async function bundle({ run, log, root, config }) {
  const folder = mkdtempSync(join(tmpdir(), "finch-dry-run-"));
  try {
    const file = join(folder, "wrangler.json");
    // Paths in a config count from its own folder.
    writeFileSync(file, JSON.stringify({ ...config, main: join(root, config.main), assets: { ...config.assets, directory: join(root, config.assets.directory) } }));
    log("\n→ wrangler deploy --dry-run (bundles, uploads nothing)");
    const { code } = await run("wrangler", ["deploy", "--dry-run", "--outdir", join(folder, "out"), "--config", file], { env: { WRANGLER_SEND_METRICS: "false" } });
    if (code !== 0) throw new Stop("The Worker does not bundle.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function printPlan(log, config, values) {
  const line = (args) => `     ${show("wrangler", args)}`;
  const steps = [
    [`Write ${LOCAL_FILE} again from wrangler.jsonc and your settings, with the ids that setup put there`],
    ["Stop unless the account is ready (reads only)", line(wrangler.whoami), `     GET https://${values.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs   (that the Access team exists)`, ...queueNames(config).map((queue) => line(wrangler.queueInfo(queue))), line(wrangler.d1List), line(wrangler.kvList)],
    ["Tests, typechecks and build, as above; stop if any fails", ...TESTS.map((args) => `     npm ${args.join(" ")}`), `     npm ${BUILD.join(" ")}`],
    ["Database: apply waiting migrations; Wrangler asks first", line(wrangler.migrationsList), line(wrangler.migrationsApply), line(wrangler.migrationsList)],
    [`Deploy the Worker "${config.name}" with its files, cron triggers and queue consumers, on https://${values.FINCH_HOSTNAME}`, line(wrangler.deploy), "     (this makes the DNS record and certificate for the host; Wrangler asks before it replaces an existing record)"],
    [`Web push key: only if the Worker has no ${VAPID_SECRET}`, line(wrangler.secretList), `${line(wrangler.secretPut)}   (made here, sent on stdin, never replaced)`],
    ["Check it from outside, signed out (waits up to 5 minutes for a new host's certificate)", `     npm run check -- https://${values.FINCH_HOSTNAME} --team-domain ${values.ACCESS_TEAM_DOMAIN}`],
  ];
  steps.forEach(([title, ...lines], index) => {
    log(`  ${index + 1}. ${title}`);
    for (const text of lines) log(text);
  });
}

/** Waits until the host answers at all over https, whatever it says. */
async function answers(origin, { fetcher, sleep, log }) {
  for (let waited = 0; ; waited += WAIT_STEP_MS) {
    try {
      await fetcher(`${origin}/`, { redirect: "manual", signal: AbortSignal.timeout(WAIT_STEP_MS) });
      return true;
    } catch {
      if (waited >= WAIT_MS) return false;
      if (waited === 0) log("  Waiting for the host's DNS record and certificate...");
      await sleep(WAIT_STEP_MS);
    }
  }
}

export async function deploy({ root, run, log, dryRun = false, skipTests = false, envFile, nodeVersion, generate, fetcher = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const values = checkLocal({ root, log, envFile, nodeVersion });
  const ids = readLocalIds(root, values);
  const config = buildLocalConfig(readTemplate(root), values, ids); // refuses one that would leave /admin unguarded
  const missing = idsMissing(ids);

  if (dryRun) {
    await local({ run, log, skipTests, root });
    await bundle({ run, log, root, config });
    log("\n`npm run deploy` would do this, in this order, and stop at the first failure:");
    printPlan(log, config, values);
    if (missing.length) log(`\n! But not yet: ${LOCAL_FILE} lacks ${missing.join(" and ")}, so it would stop before step 1. Run \`npm run setup\` first.`);
    log("\nDry run: nothing was sent to Cloudflare, and nothing was written but the build in ui/dist.");
    return 0;
  }

  if (missing.length) throw new Stop(`${LOCAL_FILE} lacks ${missing.join(" and ")}. Run \`npm run setup\` first.`);
  writeLocalConfig(root, values, ids);
  const cf = commands({ run, log, values });
  log("");
  await preconditions({ cf, run, log, values, config, fetcher });
  await local({ run, log, skipTests, root });

  // The tables first: new code may need them, and a failed migration then stops the deploy.
  log("\n→ Database migrations");
  await applyMigrations({ cf, log });
  log("\n→ Deploy");
  await cf.attached("wrangler", wrangler.deploy);

  log("\n→ Web push key");
  const push = await ensureVapidKey({ cf, log, generate });
  if (push === "set") log(`  made ${VAPID_SECRET} and stored it as a Worker secret`);
  if (push === "no worker") log(`! Cloudflare does not know the Worker yet. Run \`npm run setup\` in a minute to make ${VAPID_SECRET}; web push is off until then.`);

  const origin = `https://${values.FINCH_HOSTNAME}`;
  log("\n→ Checks from outside");
  const reached = await answers(origin, { fetcher, sleep, log });
  const failures = reached ? await check({ target: target({ address: origin, teamDomain: values.ACCESS_TEAM_DOMAIN }), asset: builtAsset(root), log, fetcher }) : 1;
  if (!reached) log(`  ${origin} does not answer yet. A new host's certificate can take longer.`);
  if (failures) {
    log("\n✗ The Worker IS deployed, but the checks did not pass. When you have looked into it: npm run check");
    return 2;
  }
  log(`\nDeployed. Finch is at ${origin}/admin/`);
  return push === "set" || push === "kept" ? 0 : 2;
}

export async function main(argv, { root = ROOT, run = defaultRunner(root), log = console.log, ...rest } = {}) {
  try {
    const args = parseArgs(argv, { flags: ["dry-run", "skip-tests"], options: ["env-file"] });
    return await deploy({ root, run, log, dryRun: args.dryRun, skipTests: args.skipTests, envFile: args.envFile && resolve(args.envFile), ...rest });
  } catch (error) {
    log(`\n✗ ${error.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
