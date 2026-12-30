#!/usr/bin/env node
// This repository is public. Fails when a file that git tracks, or would add, holds something of a real
// installation: ids, hosts, Access teams, keys, a developer's paths. `npm test` runs it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMain, parseDotEnv, ROOT } from "./lib.mjs";

/** Everything git has or would take with `git add .`: a new file is looked at before its first commit. */
export function trackedFiles(root) {
  const list = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  return [...new Set(list.split("\0").filter(Boolean))];
}

const LOCAL_ONLY = /(^|\/)(\.env(\..+)?|\.dev\.vars(\..+)?|wrangler\.local\.jsonc?)$/;
const TEMPLATE = /\.example$/;
const WRANGLER_CONFIG = /(^|\/)wrangler[^/]*\.(jsonc?|toml)$/;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const TEAMS = new Set(["your-team", "team", "example"]);

/** Reserved for examples (RFC 2606 and 6761), so nobody's. */
const isExampleHost = (host) => /(^|\.)(example|example\.(com|net|org)|localhost|test|invalid)$/.test(host.toLowerCase());
/** Typed for a test ("aaaa...", "0123...") and not an id: ids are random, with many different digits and no runs. */
const isMadeUp = (hex) => new Set(hex.toLowerCase()).size <= 4 || /^(0123456789abcdef)+$/i.test(hex);

/** `[pattern, what it is, whether a match is fine]`, for the text of every file. */
const RULES = [
  [/(?<![0-9a-zA-Z_-])(?:[0-9a-f]{64}|[0-9a-f]{32})(?![0-9a-zA-Z_-])/gi, "an id or tag (32 or 64 hex digits)", ([hex], path) => isMadeUp(hex) || (hex.length === 64 && /^test\/fixtures\/tls\/[^/]+\.json$/.test(path))],
  [/(?<![0-9a-z-])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-z-])/gi, "a UUID", ([uuid]) => uuid === ZERO_UUID || isMadeUp(uuid.replaceAll("-", ""))],
  [/([a-z0-9-]+)\.cloudflareaccess\.com/gi, "an Access team domain", ([, team]) => TEAMS.has(team.toLowerCase())],
  [/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/gi, "a workers.dev address", () => false],
  [/(?:\/Users|\/home)\/[a-z0-9._-]+|[A-Z]:\\Users\\[^\s\\]+/gi, "a path on somebody's machine", () => false],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "a private key", () => false],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|cfut_[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9_-]{30,})/g, "a token", () => false],
];

/** Hosts in a Wrangler config: in URLs, addresses and the fields that take a host. */
const CONFIG_HOSTS = /(?:https?:\/\/|[a-z0-9._+-]+@)([a-z0-9.-]+\.[a-z]{2,})|"(?:pattern|route|zone_name|host)"\s*:\s*"(?:\*\.)?([a-z0-9.-]+)/gi;
const DOCUMENTATION = new Set(["developers.cloudflare.com"]);

/** What is wrong with one file, as `path:line: what`. Never quotes the value: this output may end up in a log. */
export function problemsIn(path, text) {
  const found = [];
  const at = (index, what) => found.push(`${path}:${text.slice(0, index).split("\n").length}: ${what}`);
  if (LOCAL_ONLY.test(path) && !TEMPLATE.test(path)) found.push(`${path}: is for your own values and must not be tracked`);
  for (const [pattern, what, fine] of RULES) for (const match of text.matchAll(pattern)) if (!fine(match, path)) at(match.index, what);
  if (WRANGLER_CONFIG.test(path)) {
    for (const match of text.matchAll(CONFIG_HOSTS)) {
      const host = match[1] ?? match[2];
      if (!isExampleHost(host) && !DOCUMENTATION.has(host)) at(match.index, "a host name that is not an example");
    }
    const account = /"account_id"/.exec(text);
    if (account) at(account.index, "an account_id does not belong in a tracked config");
  }
  if (path.endsWith(".env.example")) {
    const env = parseDotEnv(text);
    if (env.FINCH_HOSTNAME && !isExampleHost(env.FINCH_HOSTNAME)) found.push(`${path}: FINCH_HOSTNAME is not an example`);
    for (const key of ["ACCESS_AUD", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "VAPID_PRIVATE_KEY"]) if (env[key]) found.push(`${path}: ${key} should be empty`);
  }
  return found;
}

export function findProblems(root, files = trackedFiles(root)) {
  return files.flatMap((path) => {
    let bytes;
    try {
      bytes = readFileSync(join(root, path));
    } catch {
      return []; // tracked, and deleted here
    }
    return problemsIn(path, bytes.includes(0) ? "" : bytes.toString("utf8"));
  });
}

if (isMain(import.meta.url)) {
  const files = trackedFiles(ROOT);
  const problems = findProblems(ROOT, files);
  console.log(problems.length ? problems.join("\n") : `${files.length} files, nothing of a real installation in them.`);
  process.exitCode = problems.length ? 1 : 0;
}
