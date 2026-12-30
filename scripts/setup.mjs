#!/usr/bin/env node
// First-time setup in your own Cloudflare account: `npm run setup`, or `npm run setup -- --dry-run` to see
// every command and change nothing. Creates only what is missing and deletes nothing, so it can be run again
// at any time. It does not deploy: `npm run deploy` does.
//
//   --dry-run          print the plan; run nothing, write nothing, contact nobody
//   --env-file <file>  read the settings from there instead of .env

import { resolve } from "node:path";
import {
  applyMigrations, checkLocal, checkLogin, commands, defaultRunner, ensureVapidKey, idsMissing, isMain, kvTitle, LOCAL_FILE, parseArgs, queueNames,
  buildLocalConfig, readLocalIds, readTemplate, ROOT, show, Stop, VAPID_SECRET, wrangler, writeLocalConfig,
} from "./lib.mjs";

/** The dead-letter queue first: the other one's consumer names it. */
const queuesToMake = (config) => queueNames(config).reverse();

export function printPlan(log, config, values) {
  const line = (args) => `     ${show("wrangler", args)}`;
  const title = kvTitle(values);
  const steps = [
    ["Check that Wrangler is logged in to the account", line(wrangler.whoami)],
    [`Write ${LOCAL_FILE}: Worker "${config.name}" on https://${values.FINCH_HOSTNAME}, no other address`, "     (from wrangler.jsonc and your settings; git-ignored)"],
    [`D1 database "${values.FINCH_D1_DATABASE}"`, line(wrangler.d1List), "   only if it is not in that list, then list again for its id:", line(wrangler.d1Create(values.FINCH_D1_DATABASE))],
    ...queuesToMake(config).map((queue) => [`Queue "${queue}"`, line(wrangler.queueInfo(queue)), "   only if that says it does not exist:", line(wrangler.queueCreate(queue))]),
    [`KV namespace "${title}"`, line(wrangler.kvList), "   only if it is not in that list, then list again for its id:", line(wrangler.kvCreate(title))],
    [`Write the two ids into ${LOCAL_FILE}`],
    ["Create the tables", `${line(wrangler.migrationsList)}   (adds the table that keeps count of migrations, if missing)`, "   only if some are waiting; Wrangler asks first:", line(wrangler.migrationsApply), line(wrangler.migrationsList)],
    [`The web push key, ${VAPID_SECRET}`, line(wrangler.secretList), "   only if the Worker exists and has none; the key is made on this machine and goes in on stdin:", line(wrangler.secretPut), "   before the first deploy there is no Worker to give it to: then `npm run deploy` does this"],
  ];
  steps.forEach(([title, ...lines], index) => {
    log(`  ${index + 1}. ${title}`);
    for (const text of lines) log(text);
  });
}

function printNext(log, values, { deployed }) {
  log("");
  log("Left for you to do by hand, in the Cloudflare dashboard (README, \"Install\"):");
  log(`  - Zero Trust › Access controls › Applications: one self-hosted application for ${values.FINCH_HOSTNAME}, path admin,`);
  log("    with an Allow policy for your email address. Its AUD tag is the ACCESS_AUD you gave.");
  log("  - SSL/TLS › Edge Certificates: turn on Always Use HTTPS for the zone.");
  log("  - Compute › Email Service › Email Sending: onboard the domain that alert email is sent from.");
  log("  - Make no cache rule for this host.");
  log("");
  log(deployed ? "Then, to update the Worker: npm run deploy" : "Then: npm run deploy");
}

/** Makes sure that a thing is in a list, by creating it, and returns its id there. */
async function ensureListed({ cf, log, done }, { what, list, create, find, id }) {
  let found = (await cf.list(list)).filter(find);
  if (found.length > 1) throw new Stop(`There are ${found.length} of ${what}. Finch cannot tell which one is its own.`);
  if (!found.length) {
    log(`  $ ${show("wrangler", create)}`);
    await cf.must(create);
    found = (await cf.list(list)).filter(find);
    if (found.length !== 1) throw new Stop(`${what} was created, but is not in the list yet. Run \`npm run setup\` again in a minute.`);
    done.push(`created ${what}`);
  } else done.push(`found ${what}, left as it is`);
  log(`  ${done.at(-1)}`);
  return id(found[0]);
}

async function ensureQueue({ cf, log, done }, queue) {
  const info = await cf.capture(wrangler.queueInfo(queue));
  if (info.code === 0) done.push(`found queue "${queue}", left as it is`);
  else if (/does not exist/i.test(info.stdout + info.stderr)) {
    log(`  $ ${show("wrangler", wrangler.queueCreate(queue))}`);
    await cf.must(wrangler.queueCreate(queue));
    done.push(`created queue "${queue}"`);
  } else throw cf.failed(wrangler.queueInfo(queue), info);
  log(`  ${done.at(-1)}`);
}

export async function setup({ root, run, log, dryRun = false, envFile, nodeVersion, generate }) {
  const values = checkLocal({ root, log, envFile, nodeVersion });
  const template = readTemplate(root);
  const before = readLocalIds(root, values);
  const config = buildLocalConfig(template, values, before); // refuses an unsafe template before anything is done
  if (dryRun) {
    log("");
    log("`npm run setup` would do this, in this order, and stop at the first failure:");
    printPlan(log, config, values);
    log("");
    log(`  Now in ${LOCAL_FILE}: ${idsMissing(before).length ? `not yet ${idsMissing(before).join(" and ")}` : "both ids"}.`);
    printNext(log, values, { deployed: false });
    log("");
    log("Dry run: nothing was run, written or sent.");
    return 0;
  }

  const cf = commands({ run, log, values });
  const done = [];
  const context = { cf, log, done };
  const step = (title) => log(`\n→ ${title}`);
  try {
    log("");
    await checkLogin({ run, log, values });
    step(`Local configuration`);
    log(writeLocalConfig(root, values, before) ? `  wrote ${LOCAL_FILE}` : `  ${LOCAL_FILE} is up to date`);

    step("D1 database");
    const d1 = await ensureListed(context, {
      what: `D1 database "${values.FINCH_D1_DATABASE}"`, list: wrangler.d1List, create: wrangler.d1Create(values.FINCH_D1_DATABASE),
      find: (one) => one?.name === values.FINCH_D1_DATABASE, id: (one) => one.uuid,
    });
    step("Queues");
    for (const queue of queuesToMake(config)) await ensureQueue(context, queue);
    step("KV namespace");
    const title = kvTitle(values);
    const kv = await ensureListed(context, {
      what: `KV namespace "${title}"`, list: wrangler.kvList, create: wrangler.kvCreate(title), find: (one) => one?.title === title, id: (one) => one.id,
    });
    writeLocalConfig(root, values, { d1, kv });
    const written = readLocalIds(root, values);
    if (idsMissing(written).length) throw new Stop(`Wrangler's lists did not give ${idsMissing(written).join(" and ")}.`);
    done.push(`wrote ${LOCAL_FILE} with the ids`);

    step("Tables");
    await applyMigrations(context);
    done.push("the database has all migrations");

    step("Web push key");
    const push = await ensureVapidKey({ cf, log, generate });
    if (push === "no worker") log("  There is no Worker yet. `npm run deploy` makes the key right after the first deploy.");
    done.push({ set: `made ${VAPID_SECRET} and stored it as a Worker secret`, kept: `kept the ${VAPID_SECRET} that is there`, "no worker": "left the web push key to the first deploy", failed: "could not set the web push key (see above)" }[push]);

    log("");
    log("Done:");
    for (const line of done) log(`  - ${line}`);
    printNext(log, values, { deployed: push !== "no worker" });
    return push === "failed" ? 1 : 0;
  } catch (error) {
    if (error instanceof Stop && done.length) log(`\nDone before it stopped:\n${done.map((line) => `  - ${line}`).join("\n")}`);
    throw error;
  }
}

export async function main(argv, { root = ROOT, run = defaultRunner(root), log = console.log, ...rest } = {}) {
  try {
    const args = parseArgs(argv, { flags: ["dry-run"], options: ["env-file"] });
    return await setup({ root, run, log, dryRun: args.dryRun, envFile: args.envFile && resolve(args.envFile), ...rest });
  } catch (error) {
    log(`\n✗ ${error.message}`);
    if (error instanceof Stop) log("\nFix that and run `npm run setup` again; what is done already is left alone.");
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
