import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { check, main, target } from "./check.mjs";
import { finchAt } from "./check-helpers.mjs";
import { Stop } from "./lib.mjs";
import { logger, project, TEAM } from "./test-helpers.mjs";

const ORIGIN = "https://finch.example.com";
async function run(fetcher, over = {}) {
  const out = logger();
  const failures = await check({ target: target({ address: ORIGIN, teamDomain: TEAM, ...over }), asset: "index-abc123.js", log: out.log, fetcher });
  return { failures, text: out.text(), failed: out.text().split("\n").filter((line) => line.startsWith("  ✗")) };
}

describe("check", () => {
  test("passes a Finch behind Access", async () => {
    const { failures, text } = await run(finchAt(ORIGIN, { team: TEAM }));
    assert.equal(failures, 0, text);
    assert.doesNotMatch(text, /skipped|  !/);
  });

  test("an open /admin fails on every path", async () => {
    const { failed } = await run(finchAt(ORIGIN, { team: TEAM, open: true }));
    assert.equal(failed.length, 8);
    assert.ok(failed.every((line) => /OPEN TO EVERYBODY/.test(line)));
  });

  test("a refusal by the Worker alone fails too: Access is missing, and the path is the usual reason", async () => {
    const { failed } = await run(finchAt(ORIGIN, { team: TEAM, noAccess: true }));
    assert.equal(failed.length, 8);
    assert.match(failed[0], /Access is not in front/);
  });

  test("the login of another team fails, and one that only looks like Access", async () => {
    assert.equal((await run(finchAt(ORIGIN, { team: "example.cloudflareaccess.com" }))).failures, 8);
    assert.equal((await run(finchAt(ORIGIN, { team: "cloudflareaccess.com.example" }), { teamDomain: undefined })).failures, 8);
  });

  const page = (body, init) => () => new Response(body, init);
  const wrong = {
    "a panel file at the root": { "/assets/index-abc123.js": page("x") },
    "the panel's page for a missing file": { "/index.html": page('<div id="root"></div>', { status: 404 }) },
    "metadata of another host": { "/.well-known/oauth-protected-resource/mcp": page('{"resource":"https://other.example/mcp","authorization_servers":["https://other.example"]}') },
    "an icon behind Access": { "/icons/icon-192.png": page(null, { status: 302, headers: { Location: `https://${TEAM}/` } }) },
    "an /mcp that answers without a key": { "/mcp": page("{}") },
    "an /mcp that does not say where to sign in": { "/mcp": page("{}", { status: 401, headers: { "WWW-Authenticate": "Bearer" } }) },
    "an ingest with a body": {},
  };
  for (const [name, over] of Object.entries(wrong)) {
    test(`fails for ${name}`, async () => {
      const finch = finchAt(ORIGIN, { team: TEAM, over });
      const fetcher = Object.keys(over).length ? finch : async (url, init) => (new URL(url).pathname.startsWith("/in/") ? new Response("ok", { headers: { "Cache-Control": "no-store" } }) : finch(url, init));
      assert.equal((await run(fetcher)).failures, Object.keys(over).length ? 1 : 2);
    });
  }

  test("a status page without its headers, and a host that does not answer, fail", async () => {
    const finch = finchAt(ORIGIN, { team: TEAM });
    const bare = async (url, init) => (new URL(url).pathname.startsWith("/status/") && url.startsWith("https:") ? new Response("There is no status page here.", { status: 404, headers: { "Content-Type": "text/html" } }) : finch(url, init));
    assert.match((await run(bare)).failed.join(), /X-Content-Type-Options is missing/);
    const dead = await run(async (url) => { if (url.startsWith("http:")) return finch(url, { redirect: "manual" }); throw new TypeError("fetch failed"); });
    assert.match(dead.failed[0], /no answer \(fetch failed\)/);
  });

  test("plain http that is not redirected is a warning when keys are refused there, else a failure", async () => {
    const warned = await run(finchAt(ORIGIN, { team: TEAM, https: false }));
    assert.equal(warned.failures, 0);
    assert.match(warned.text, /  ! .*Always Use HTTPS/);
    const finch = finchAt(ORIGIN, { team: TEAM, https: false });
    assert.equal((await run(async (url, init) => (url === "http://finch.example.com/mcp" ? new Response("{}", { status: 401 }) : finch(url, init)))).failures, 1);
  });

  test("the easier expectations are for localhost only, where http is skipped by name", async () => {
    for (const expect of ["worker", "dev-owner"]) assert.throws(() => target({ address: ORIGIN, expect }), Stop);
    for (const address of ["http://finch.example.com", "finch.example.com", `${ORIGIN}/admin`, "http://localhost.example.com"]) assert.throws(() => target({ address }), Stop, address);
    assert.throws(() => target({ address: ORIGIN, expect: "nothing" }), Stop);
    const at = "http://localhost:8799";
    const { failures, text } = await run(finchAt(at, { noAccess: true }), { address: at, expect: "worker", teamDomain: undefined });
    assert.equal(failures, 0, text);
    assert.match(text, /expecting: worker/);
    assert.match(text, /skipped, localhost has no https/);
  });

  test("takes the host and the team from .env when no address is given", async () => {
    const out = logger();
    assert.equal(await main([], { root: project(), log: out.log, fetcher: finchAt(ORIGIN, { team: TEAM }) }), 0, out.text());
    assert.equal(await main([], { root: project(null), log: out.log, fetcher: () => assert.fail("a request") }), 1);
  });
});
