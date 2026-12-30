import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { LOCAL_FILE, parseJsonc, VAPID_SECRET } from "./lib.mjs";
import { main } from "./setup.mjs";
import { account, D1_ID, KV_ID, logger, project, readyAccount, VALID } from "./test-helpers.mjs";

const NODE = "24.1.0";
async function setup(state, { root = project(), argv = [], ...rest } = {}) {
  const out = logger();
  const code = await main(argv, { root, run: state.run, log: out.log, nodeVersion: NODE, ...rest });
  return { code, root, text: out.text(), config: () => parseJsonc(readFileSync(join(root, LOCAL_FILE), "utf8")) };
}
const changes = (state) => state.ran.filter((line) => / (create|apply|put|deploy|delete) ?/.test(line)).map((line) => line.replace(` --config ${LOCAL_FILE}`, ""));

describe("setup", () => {
  test("in an empty account creates everything, with the queues, and leaves the push key to the deploy", async () => {
    const state = account();
    const { code, text, config } = await setup(state);
    assert.equal(code, 0, text);
    assert.deepEqual(changes(state), [
      "wrangler d1 create finch --no-update-config",
      "wrangler queues create finch-alerts-dead",
      "wrangler queues create finch-alerts",
      "wrangler kv namespace create finch-oauth-kv --no-update-config",
      "wrangler d1 migrations apply DB --remote",
    ]);
    assert.equal(config().d1_databases[0].database_id, D1_ID);
    assert.equal(config().kv_namespaces[0].id, KV_ID);
    assert.match(text, /Left for you to do by hand/);
    assert.match(text, /Then: npm run deploy/);
    // Only the migrations get the terminal: they ask first.
    assert.deepEqual(state.calls.filter(({ options }) => !options.capture).map(({ args }) => args.slice(0, 3).join(" ")), ["d1 migrations apply"]);
    assert.ok(state.calls.every(({ options }) => options.env?.CLOUDFLARE_ACCOUNT_ID === VALID.CLOUDFLARE_ACCOUNT_ID));
    // Everything but the login is about the local config, never the tracked one.
    assert.ok(state.ran.slice(1).every((line) => line.endsWith(`--config ${LOCAL_FILE}`)), state.ran.join("\n"));
  });

  test("a second run changes nothing", async () => {
    const state = account();
    const { root } = await setup(state);
    const before = changes(state).length;
    const { code, text } = await setup(state, { root });
    assert.equal(code, 0);
    assert.equal(changes(state).length, before);
    assert.match(text, /found queue "finch-alerts", left as it is/);
  });

  test("goes on where an earlier run stopped, and says what was done before it stopped", async () => {
    const state = account({ fail: { "kv namespace create": { code: 1, stdout: "", stderr: "no permission" } } });
    const first = await setup(state);
    assert.equal(first.code, 1);
    assert.match(first.text, /no permission/);
    assert.match(first.text, /Done before it stopped:\n  - created D1 database "finch"/);
    const again = account({ d1: state.d1, queues: state.queues });
    assert.equal((await setup(again, { root: first.root })).code, 0);
    assert.deepEqual(changes(again), ["wrangler kv namespace create finch-oauth-kv --no-update-config", "wrangler d1 migrations apply DB --remote"]);
  });

  test("gives an existing Worker without a push key one, on stdin, and prints it nowhere", async () => {
    const state = readyAccount({ worker: true, secrets: ["OTHER"] });
    const { code, text } = await setup(state, { generate: async () => "the-private-key" });
    assert.equal(code, 0);
    assert.deepEqual(state.inputs, ["the-private-key"]);
    assert.doesNotMatch(text + state.ran.join(), /the-private-key/);
  });

  test("never replaces a push key, also when the secrets cannot be listed", async () => {
    const kept = readyAccount({ worker: true, secrets: [VAPID_SECRET] });
    assert.equal((await setup(kept)).code, 0);
    for (const answer of [{ code: 1, stdout: "", stderr: "Authentication error" }, { code: 0, stdout: "gibberish", stderr: "" }]) {
      const unknown = readyAccount({ worker: true, fail: { "secret list": answer } });
      assert.equal((await setup(unknown)).code, 1);
      assert.deepEqual([...kept.inputs, ...unknown.inputs], []);
    }
  });

  test("an error that is not 'missing' creates nothing", async () => {
    for (const command of ["d1 list", "queues info", "kv namespace list"]) {
      const state = account({ fail: { [command]: { code: 1, stdout: "", stderr: "Authentication error [code: 10000]" } } });
      const { code, text } = await setup(state);
      assert.equal(code, 1, command);
      assert.match(text, /Authentication error/);
      assert.ok(!changes(state).some((line) => line.startsWith(`wrangler ${command.split(" ")[0]} `)), command);
    }
  });

  test("stops when the migrations were declined, which Wrangler calls a success", async () => {
    const { code, text } = await setup(account({ declineMigrations: true }));
    assert.equal(code, 1);
    assert.match(text, /Migrations are still waiting/);
  });

  test("stops before anything is created without a login, in the wrong account, or with a wrong .env", async () => {
    for (const [state, root, message] of [
      [account({ loggedIn: false }), project(), /not logged in/],
      [account({ accountId: "c".repeat(32) }), project(), /not to the account/],
      [account(), project({ ...VALID, ACCESS_AUD: "" }), /ACCESS_AUD is missing/],
    ]) {
      const { code, text } = await setup(state, { root });
      assert.equal(code, 1);
      assert.match(text, message);
      assert.deepEqual(changes(state), []);
      assert.equal(existsSync(join(root, LOCAL_FILE)), false);
    }
  });

  test("a dry run runs nothing, writes nothing, and prints every command a real one would run", async () => {
    const state = account();
    const root = project();
    const files = readdirSync(root).sort();
    const { code, text } = await setup(state, { root, argv: ["--dry-run"] });
    assert.equal(code, 0);
    assert.deepEqual(state.ran, []);
    assert.deepEqual(readdirSync(root).sort(), files);
    const real = account({ worker: true });
    await setup(real);
    for (const line of new Set(real.ran)) assert.ok(text.includes(line.replace(/^wrangler/, "npx wrangler")), line);
    assert.match(text, /by hand/);
  });

  test("a misspelt --dry-run does not become a real run, and --env-file reads another file", async () => {
    const state = account();
    assert.equal((await setup(state, { argv: ["--dryrun"] })).code, 1);
    assert.deepEqual(state.ran, []);
    const root = project(null);
    writeFileSync(join(root, "other"), readFileSync(join(project(), ".env")));
    assert.equal((await setup(state, { root, argv: ["--dry-run", "--env-file", join(root, "other")] })).code, 0);
  });
});
