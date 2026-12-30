// The scripts' tests run under node:test, not Vitest: that runs everything inside workerd, which has no file
// system or child processes. `npm test` runs both.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  assertSafe, buildLocalConfig, checkLocal, describeSettings, generateVapidKey, idsMissing, LOCAL_FILE, parseArgs, parseDotEnv, parseJsonc, parseOutput,
  queueNames, readLocalIds, readTemplate, ROOT, Stop, validateEnv, writeLocalConfig,
} from "./lib.mjs";
import { AUD, D1_ID, KV_ID, logger, project, TEAM, VALID } from "./test-helpers.mjs";

const { values } = validateEnv(VALID);
const ids = { d1: D1_ID, kv: KV_ID };

describe("settings", () => {
  test("are read with comments, export, quotes and Windows line ends", () => {
    assert.deepEqual(parseDotEnv(`# c\r\nA=1\r\nexport B = two \nC="x # y"\nD='q'\nE=v # note\nF=\nnot a line\n`), { A: "1", B: "two", C: "x # y", D: "q", E: "v", F: "" });
  });

  test("have defaults, and the contact of the push services is the host", () => {
    const checked = validateEnv(VALID);
    assert.deepEqual([checked.errors, checked.warnings], [[], []]);
    assert.equal(checked.values.FINCH_WORKER_NAME, "finch");
    assert.equal(checked.values.VAPID_SUBJECT, "https://finch.example.com");
  });

  test("name each missing key; empty is missing, or the default", () => {
    const { errors, values } = validateEnv({ ...VALID, ACCESS_AUD: "", FINCH_HOSTNAME: "", FINCH_WORKER_NAME: "" });
    assert.deepEqual(errors.map((error) => error.split(" ")[0]), ["FINCH_HOSTNAME", "ACCESS_AUD"]);
    assert.equal(values.FINCH_WORKER_NAME, "finch");
  });

  const bad = {
    FINCH_HOSTNAME: ["https://finch.example.com", "finch.example.com/admin", "finch.example.com:8443", "*.example.com", "Finch.example.com", "localhost", `finch.${"me"}.workers.dev`, "-a.example.com"],
    ACCESS_TEAM_DOMAIN: ["https://team.cloudflareaccess.com", "team", "team.example.com", "team.cloudflareaccess.com.example.com", "your-team.cloudflareaccess.com"],
    ACCESS_AUD: ["abc", "A".repeat(64), "g".repeat(64), "a".repeat(63)],
    CLOUDFLARE_ACCOUNT_ID: ["123", "A".repeat(32), "z".repeat(32)],
    FINCH_WORKER_NAME: ["Finch", "finch_a", "-finch", "f"],
    FINCH_D1_DATABASE: ["a b", "--remote"],
    FINCH_RATE_LIMIT_ID: ["0", "x", "1.5"],
    VAPID_SUBJECT: ["you@example.com", "http://example.com"],
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: ["", "true"],
  };
  for (const [key, list] of Object.entries(bad)) {
    test(`refuse a wrong ${key}`, () => {
      for (const value of list) assert.ok(validateEnv({ ...VALID, [key]: value }).errors.some((error) => error.startsWith(key)), value);
    });
  }

  test("are shown without secrets", () => {
    const shown = describeSettings(values, { ...VALID, CLOUDFLARE_API_TOKEN: "hush-hush" }).join("\n");
    assert.match(shown, /finch\.example\.com/);
    assert.match(shown, /CLOUDFLARE_API_TOKEN +set \(hidden\)/);
    assert.doesNotMatch(shown, /hush/);
  });

  test("the example file is complete but for what only the owner knows", () => {
    const { errors } = validateEnv(parseDotEnv(readFileSync(join(ROOT, ".env.example"), "utf8")));
    assert.deepEqual(errors.map((error) => error.split(/[ :]/)[0]).sort(), ["ACCESS_AUD", "ACCESS_TEAM_DOMAIN", "CLOUDFLARE_ACCOUNT_ID"]);
  });

  test("everything wrong is said at once, with the tools", () => {
    const root = project({ ...VALID, ACCESS_AUD: "" });
    writeFileSync(join(root, "node_modules/wrangler/package.json"), '{"version":"4.0.0"}');
    assert.throws(() => checkLocal({ root, log: () => {}, nodeVersion: "20.1.0" }), (error) => error instanceof Stop && /ACCESS_AUD/.test(error.message) && /Node 20/.test(error.message) && /Wrangler 4\.0\.0/.test(error.message));
    assert.throws(() => checkLocal({ root: project(null), log: () => {} }), /Copy \.env\.example/);
    const out = logger();
    checkLocal({ root: project(), log: out.log, nodeVersion: "23.1.0" });
    assert.match(out.text(), /not an LTS/);
  });
});

describe("the local config", () => {
  test("has the owner's values, and all else from the template", () => {
    const template = readTemplate(ROOT);
    const config = buildLocalConfig(template, values, ids);
    assert.deepEqual(config.routes, [{ pattern: "finch.example.com", custom_domain: true }]);
    assert.deepEqual(config.vars, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PUBLIC_ORIGIN: "https://finch.example.com", VAPID_SUBJECT: "https://finch.example.com" });
    assert.equal(config.d1_databases[0].database_id, D1_ID);
    assert.equal(config.kv_namespaces[0].id, KV_ID);
    assert.deepEqual([config.workers_dev, config.preview_urls, config.assets.run_worker_first], [false, false, true]);
    for (const key of ["main", "assets", "triggers", "queues", "ratelimits", "send_email", "compatibility_date", "compatibility_flags"]) assert.deepEqual(config[key], template[key], key);
    assert.deepEqual(queueNames(config), ["finch-alerts", "finch-alerts-dead"]);
    assert.equal(buildLocalConfig(template, { ...values, FINCH_RATE_LIMIT_ID: "99" }, ids).ratelimits[0].namespace_id, "99");
  });

  test("never carries the template's placeholder id", () => {
    const config = buildLocalConfig(readTemplate(ROOT), values);
    assert.equal("database_id" in config.d1_databases[0], false);
    assert.equal(idsMissing({}).length, 2);
  });

  test("is refused when it would leave /admin unguarded", () => {
    const good = () => buildLocalConfig(readTemplate(ROOT), values, ids);
    assertSafe(good());
    const worse = {
      "ACCESS_AUD must be set": (config) => delete config.vars.ACCESS_AUD,
      "ACCESS_TEAM_DOMAIN and": (config) => (config.vars.ACCESS_TEAM_DOMAIN = ""),
      DEV_OWNER_EMAIL: (config) => (config.vars.DEV_OWNER_EMAIL = "owner@finch.example"),
      ACCESS_JWKS: (config) => (config.vars.ACCESS_JWKS = "{}"),
      "VAPID_PRIVATE_KEY is a secret": (config) => (config.vars.VAPID_PRIVATE_KEY = "x"),
      "workers_dev and": (config) => (config.workers_dev = true),
      "preview_urls must": (config) => delete config.preview_urls,
      run_worker_first: (config) => (config.assets.run_worker_first = ["/admin/*"]),
      "Workers Cache": (config) => (config.cache = { enabled: true }),
    };
    for (const [message, change] of Object.entries(worse)) {
      const config = good();
      change(config);
      assert.throws(() => assertSafe(config), new RegExp(message), message);
    }
  });

  test("is written once, keeps its ids, and does not take those of another account or name", () => {
    const root = project();
    assert.deepEqual(readLocalIds(root, values), {});
    assert.equal(writeLocalConfig(root, values, ids), true);
    assert.equal(writeLocalConfig(root, values, readLocalIds(root, values)), false);
    assert.deepEqual(readLocalIds(root, values), ids);
    assert.deepEqual(readLocalIds(root, { ...values, CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) }), {});
    assert.deepEqual(readLocalIds(root, { ...values, FINCH_D1_DATABASE: "other" }), { kv: KV_ID });
    writeFileSync(join(root, LOCAL_FILE), "{ broken");
    assert.throws(() => readLocalIds(root, values), /cannot be read/);
  });
});

describe("small things", () => {
  test("JSONC keeps strings that look like comments", () => {
    assert.deepEqual(parseJsonc('{ // a\n "a": "x // y, ]", /* b */ "b": [1, 2,], }'), { a: "x // y, ]", b: [1, 2] });
  });
  test("a list is found among warnings, and nothing is not an empty list", () => {
    assert.deepEqual(parseOutput('▲ [WARNING] [x]\n[\n  {"a": [1]}\n]\n'), [{ a: [1] }]);
    assert.deepEqual(parseOutput('[WARNING] x\n[]'), []);
    assert.equal(parseOutput("nothing"), null);
    assert.deepEqual(parseOutput('note\n{"loggedIn":true}', "{"), { loggedIn: true });
  });
  test("a misspelt argument is refused", () => {
    const spec = { flags: ["dry-run"], options: ["env-file"], positional: 1 };
    assert.deepEqual(parseArgs(["--dry-run", "--env-file", "x", "y"], spec), { rest: ["y"], dryRun: true, envFile: "x" });
    assert.deepEqual(parseArgs(["--env-file=x"], spec), { rest: [], envFile: "x" });
    for (const argv of [["--dryrun"], ["-n"], ["--dry-run=no"], ["--env-file"], ["--env-file", "--dry-run"], ["a", "b"]]) assert.throws(() => parseArgs(argv, spec), Stop, argv.join(" "));
  });
  test("the push key is a new P-256 private JWK each time", async () => {
    const [one, two] = [JSON.parse(await generateVapidKey()), JSON.parse(await generateVapidKey())];
    assert.deepEqual(Object.keys(one), ["kty", "crv", "x", "y", "d"]);
    assert.equal(one.crv, "P-256");
    assert.notEqual(one.d, two.d);
  });
});
