import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT } from "./lib.mjs";
import { findProblems, problemsIn, trackedFiles } from "./tracked-files.mjs";

// Put together here, so that this file does not hold what it looks for.
const HEX = "9f3c1b7e".repeat(4);
const UUID = ["9f3c1b7e", "52ad", "4c08", "b6e1", "0d4f8a729c35"].join("-");
const isRepository = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--show-prefix"], { cwd: ROOT, encoding: "utf8", stdio: "pipe" }).trim() === "";
  } catch {
    return false;
  }
})();

describe("tracked files", () => {
  test("hold nothing of a real installation", { skip: !isRepository && "not a git repository" }, () => {
    const files = trackedFiles(ROOT);
    for (const file of ["wrangler.jsonc", ".env.example", "README.md", "scripts/tracked-files.test.mjs"]) assert.ok(files.includes(file), file);
    assert.deepEqual(findProblems(ROOT, files), []);
  });

  test("never include the files for real values", { skip: !isRepository && "not a git repository" }, () => {
    for (const file of [".env", ".env.production", ".dev.vars", ".dev.vars.local", "wrangler.local.jsonc", "ui/.env", "ui/.env.local"]) {
      assert.equal(execFileSync("git", ["check-ignore", "--no-index", file], { cwd: ROOT, encoding: "utf8" }).trim(), file);
    }
  });

  const planted = {
    "an account id": ["README.md", `id ${HEX}.`],
    "an AUD tag": ["docs/x.md", HEX + HEX],
    "a hash outside its fixtures": ["test/fixtures/other.json", HEX + HEX],
    "a database id": ["wrangler.jsonc", `"database_id": "${UUID}"`],
    "a team": ["docs/x.md", `https://${"acme"}.cloudflareaccess.com`],
    "a workers.dev address": ["README.md", `https://finch.${"acme"}.workers.dev`],
    "a route": ["wrangler.jsonc", `"pattern": "finch.${"acme"}.com"`],
    "an origin": ["spikes/x/wrangler.jsonc", `"X": "https://${"acme"}.com"`],
    "an address in a config": ["wrangler.jsonc", `// ask me@${"acme"}.com`],
    "an account in a config": ["wrangler.jsonc", '"account_id": ""'],
    "a home folder": ["scripts/x.mjs", `${"/Users"}/somebody/finch`],
    "a private key": ["test/x.ts", `-----BEGIN ${"EC PRIVATE"} KEY-----`],
    "a filled-in example": [".env.example", "FINCH_HOSTNAME=finch.acme.com"],
    "a filled-in id": [".env.example", "ACCESS_AUD=x"],
    "the .env itself": [".env", ""],
    "the local config": ["wrangler.local.jsonc", "{}"],
    "local variables": ["ui/.dev.vars.production", ""],
  };
  for (const [name, [path, text]] of Object.entries(planted)) {
    test(`would catch ${name}`, () => {
      const found = problemsIn(path, `first line\n${text}\n`);
      assert.ok(found.length > 0);
      assert.ok(found.every((line) => !line.includes(HEX) && !line.includes(UUID)), "the value is not repeated");
    });
  }

  test("placeholders and made-up values are fine", () => {
    const text = `${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)} ${"a".repeat(64)} your-team.cloudflareaccess.com <team>.cloudflareaccess.com "pattern": "finch.example" https://finch.example.com`;
    assert.deepEqual(problemsIn("wrangler.jsonc", text), []);
    assert.deepEqual(problemsIn("test/fixtures/tls/one.json", `"sha256": "${HEX}${HEX}"`), []);
    assert.deepEqual(problemsIn(".dev.vars.example", "ACCESS_AUD="), []);
  });

  test("a new file counts before it is added, and an ignored one does not", () => {
    const root = mkdtempSync(join(tmpdir(), "finch-git-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".gitignore"), ".env\n");
    writeFileSync(join(root, ".env"), HEX);
    writeFileSync(join(root, "notes.md"), `\n${HEX}`);
    assert.deepEqual(findProblems(root), ["notes.md:2: an id or tag (32 or 64 hex digits)"]);
  });
});
