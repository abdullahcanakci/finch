import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { main } from "./deploy.mjs";
import { LOCAL_FILE, validateEnv, VAPID_SECRET, writeLocalConfig } from "./lib.mjs";
import { finchAt } from "./check-helpers.mjs";
import { account, D1_ID, KV_ID, logger, project, readyAccount, TEAM, VALID } from "./test-helpers.mjs";

const { values } = validateEnv(VALID);
function readyProject() {
  const root = project();
  writeLocalConfig(root, values, { d1: D1_ID, kv: KV_ID });
  return root;
}
async function deploy(state, { root = readyProject(), argv = [], fetcher = finchAt("https://finch.example.com", { team: TEAM }), ...rest } = {}) {
  const out = logger();
  const code = await main(argv, { root, run: state.run, log: out.log, nodeVersion: "24.1.0", fetcher, sleep: async () => {}, generate: async () => "the-private-key", ...rest });
  return { code, text: out.text(), root };
}
const deployed = (state) => state.ran.includes(`wrangler deploy --config ${LOCAL_FILE}`);
const order = (state) => state.ran.map((line) => line.replace(` --config ${LOCAL_FILE}`, ""));

describe("deploy", () => {
  test("checks the account, tests, builds, migrates, deploys, makes the push key and checks from outside, in that order", async () => {
    const state = readyAccount({ pending: true });
    const { code, text } = await deploy(state);
    assert.equal(code, 0, text);
    assert.deepEqual(order(state), [
      "wrangler whoami --json", "wrangler queues info finch-alerts", "wrangler queues info finch-alerts-dead", "wrangler d1 list --json", "wrangler kv namespace list",
      "npm test", "npm run typecheck", "npm run ui:test", "npm run ui:typecheck", "npm run build",
      "wrangler d1 migrations list DB --remote", "wrangler d1 migrations apply DB --remote", "wrangler d1 migrations list DB --remote",
      "wrangler deploy", "wrangler secret list", `wrangler secret put ${VAPID_SECRET}`,
    ]);
    assert.match(text, /All \d+ checks passed/);
    assert.match(text, /Finch is at https:\/\/finch\.example\.com\/admin\//);
    assert.doesNotMatch(text, /the-private-key/);
    // With the terminal: without one it would take over an existing DNS record unasked.
    assert.equal(state.calls.find(({ args }) => args[0] === "deploy").options.capture, undefined);
  });

  test("refuses when anything it needs is missing, before the tests run", async () => {
    const root = project();
    for (const [name, state, options, message] of [
      ["no setup", readyAccount(), { root }, /lacks the D1 database's id and the KV namespace's id/],
      ["a queue", readyAccount({ queues: ["finch-alerts"] }), {}, /queue "finch-alerts-dead"/],
      ["the database", readyAccount({ d1: [] }), {}, /the D1 database/],
      ["the namespace", readyAccount({ kv: [] }), {}, /the KV namespace/],
      ["login", readyAccount({ loggedIn: false }), {}, /not logged in/],
      ["the Access team", readyAccount(), { fetcher: async () => new Response("no", { status: 404 }) }, /gave no signing keys/],
    ]) {
      const { code, text } = await deploy(state, options);
      assert.equal(code, 1, name);
      assert.match(text, message);
      assert.ok(!state.ran.some((line) => line.startsWith("npm")) && !deployed(state), name);
    }
  });

  test("refuses a Worker whose /admin would be open or closed to all, whatever the flags", async () => {
    const change = (root, from, to) => writeFileSync(join(root, "wrangler.jsonc"), readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(from, to));
    for (const [from, to] of [['"workers_dev": false', '"workers_dev": true'], ['"run_worker_first": true', '"run_worker_first": false']]) {
      for (const argv of [["--skip-tests"], ["--dry-run", "--skip-tests"]]) {
        const root = readyProject();
        change(root, from, to);
        const state = readyAccount();
        const { code, text } = await deploy(state, { root, argv });
        assert.equal(code, 1);
        assert.match(text, /Refusing this configuration/);
        assert.deepEqual(state.ran, []);
      }
    }
    const root = readyProject();
    writeFileSync(join(root, ".env"), "FINCH_HOSTNAME=finch.example.com\n");
    assert.match((await deploy(readyAccount(), { root })).text, /ACCESS_TEAM_DOMAIN is missing/);
  });

  test("does not deploy after a failed test, build or migration; --skip-tests skips the tests only", async () => {
    const failed = { code: 1, stdout: "", stderr: "" };
    for (const command of ["npm test", "npm run typecheck", "npm run ui:test", "npm run ui:typecheck", "npm run build"]) {
      const state = readyAccount({ fail: { [command]: failed } });
      assert.equal((await deploy(state)).code, 1, command);
      assert.ok(!deployed(state), command);
    }
    for (const over of [{ fail: { "d1 migrations apply": failed } }, { declineMigrations: true }]) {
      const state = readyAccount({ pending: true, ...over });
      assert.equal((await deploy(state)).code, 1);
      assert.ok(!deployed(state));
    }
    const skipped = readyAccount();
    assert.equal((await deploy(skipped, { argv: ["--skip-tests"] })).code, 0);
    assert.deepEqual(skipped.ran.filter((line) => line.startsWith("npm")), ["npm run build"]);
  });

  test("keeps a push key that is there", async () => {
    const state = readyAccount({ worker: true, secrets: [VAPID_SECRET] });
    assert.equal((await deploy(state)).code, 0);
    assert.deepEqual(state.inputs, []);
  });

  test("tells 'deployed, but the checks failed' from 'not deployed', and waits for a new certificate", async () => {
    const open = await deploy(readyAccount(), { fetcher: finchAt("https://finch.example.com", { team: TEAM, open: true }) });
    assert.equal(open.code, 2);
    assert.match(open.text, /OPEN TO EVERYBODY/);
    assert.match(open.text, /IS deployed, but/);

    let refusals = 3;
    const finch = finchAt("https://finch.example.com", { team: TEAM });
    const late = async (url, init) => {
      if (String(url).startsWith("https://finch.example.com") && refusals-- > 0) throw new TypeError("fetch failed");
      return finch(url, init);
    };
    assert.equal((await deploy(readyAccount(), { fetcher: late })).code, 0);
    const never = async (url, init) => (String(url).includes("/cdn-cgi/") ? finch(url, init) : Promise.reject(new TypeError("fetch failed")));
    const gone = await deploy(readyAccount(), { fetcher: never });
    assert.equal(gone.code, 2);
    assert.match(gone.text, /does not answer yet/);
  });

  test("a dry run tests, builds and bundles here, and names every command of a real one", async () => {
    const state = account();
    const root = project();
    const { code, text } = await deploy(state, { root, argv: ["--dry-run"], fetcher: () => assert.fail("a request") });
    assert.equal(code, 0, text);
    assert.deepEqual(state.ran.slice(0, 5), ["npm test", "npm run typecheck", "npm run ui:test", "npm run ui:typecheck", "npm run build"]);
    assert.equal(state.ran.length, 6);
    assert.match(state.ran[5], /^wrangler deploy --dry-run --outdir \S+ --config \S+$/);
    assert.equal(existsSync(state.ran[5].split(" ").at(-1)), false, "the temporary config is removed");
    assert.equal(existsSync(join(root, LOCAL_FILE)), false);
    assert.match(text, /Run `npm run setup` first/);
    const real = readyAccount({ pending: true });
    await deploy(real);
    for (const line of new Set(real.ran)) assert.ok(text.includes(line.replace(/^wrangler/, "npx wrangler")), line);
  });
});
