# Cloudflare notes

What Finch relies on. Re-check a detail before building on it. Each note is marked:

- **DOCS**: read from developers.cloudflare.com on 2026-12-29 (the page is named where it was opened
  for this file; the rest come from the design notes of the same day).
- **SEEN locally**: observed in `wrangler dev` or the tests. Not production behaviour.
- **INFERRED**: a conclusion, not a statement in the docs.
- **SOURCE**: read in Wrangler's own code or `--help`, with the version.
- **NOT PROVEN**: needs a deployed Worker. Nothing here has run on a real account yet.

## Cron Triggers

- `* * * * *` is allowed. Times are UTC. DOCS.
- Paid plan: 30 s of CPU by default for intervals under an hour (raisable to 5 min), 15 min of wall
  time. 1,000 triggers per account. DOCS.
- `controller.cron` is "the exact cron expression string from your configuration. It must match
  character-for-character, including spacing." `controller.scheduledTime` is in ms since the epoch.
  DOCS (`/workers/runtime-apis/handlers/scheduled/`). So `src/services/schedule.ts` repeats the
  strings from `wrangler.jsonc`, and a test compares them.
- After a trigger is added or changed, runs "can be missed" until it propagates, up to 15 minutes.
  DOCS (`/workers/configuration/cron-triggers/`).
- Cloudflare's own weekday numbers run from 1 = Sunday to 7 = Saturday, unlike systems where
  0 = Sunday; names (`MON`) avoid the question. DOCS (same page). It matters when Finch parses cron
  expressions for callback monitors, which describe someone else's scheduler, not Cloudflare's: those
  use the standard convention, 0 to 7 with 0 and 7 both Sunday (`src/lib/cron.ts`), and names are
  not accepted.
- The pages read do not say whether runs can overlap or be skipped. NOT PROVEN either way; Finch
  assumes both happen.

## Limits (Paid)

- 10,000 subrequests per invocation, D1 queries included. DOCS.
- 6 simultaneous outgoing connections, each counted until response headers arrive; a seventh waits.
  DOCS.
- 128 MB per isolate. DOCS.
- "Each subrequest in a redirect chain counts against this limit." DOCS (`/workers/platform/limits/`).
- A run starts checks for 45 s. With a 10 s timeout and 6 at a time, a run in which every target
  times out finishes 30 checks in 50 s. SEEN in `test/scheduler.test.ts` with a fake clock.

- When the client disconnects or the response is complete, outstanding work "may be canceled unless it
  is passed to `ctx.waitUntil()`, which can extend execution for up to 30 seconds." DOCS
  (`/workers/platform/limits/`). Ingest records its ping there. That it survives a client giving up is
  NOT PROVEN on a deployed Worker.

## HTTP checks

- `redirect: "manual"` returns the redirect's real status and headers, so Finch follows redirects
  itself, up to 5. The page gives no way to set the limit of `follow`. DOCS
  (`/workers/runtime-apis/request/`).
- `cache: "no-store"` is one of the two supported cache modes. DOCS (same page).
- `response.body.cancel()` is recommended for a body that is not read. DOCS
  (`/workers/platform/limits/`).
- Nothing in the pages read says how a scheduled run can learn its colo, so `checks.colo` is set only
  for "check now", from `request.cf.colo`.
- Error messages of a failed `fetch()` are not documented. SEEN locally (`wrangler dev`, 2026-12-29):
  refused port: "Network connection lost."; unknown host: "Network connection failed: failed to lookup
  address information: ..."; untrusted certificate: "Network connection failed: TLS handshake failed:
  invalid peer certificate: ...". `errorKind` in `src/checks/http.ts` goes by these words. Whether a
  deployed Worker says the same, or gets an HTTP 52x or 530 answer instead, is NOT PROVEN; such an
  answer would be recorded as `bad_status`.

## Same-zone fetch

- By default, global `fetch()` to a hostname on the Worker's own zone goes straight to the origin,
  skipping Workers and Cloudflare's security settings. With `global_fetch_strictly_public` it goes
  through the front door: WAF, Access and Worker routes apply, and it can loop back to the same
  Worker. DOCS (`/workers/configuration/compatibility-flags/`).
- The flag has no effect in local `workerd`, and does not change requests through bindings. DOCS
  (same page). So a check of a same-zone hostname is NOT PROVEN until a Worker is deployed.
- With or without it, IP literals (except the `1.1.1.1` resolver's) and hostnames that resolve to
  private, loopback or link-local ranges are blocked. DOCS (same page).
- A monitored site behind Access will answer with the Access redirect, not the site. INFERRED,
  NOT PROVEN.

## Certificates

`src/checks/certificate.ts` reads a certificate with its own TLS 1.2 handshake over a plain socket. On a
deployed Worker the owner's run of the spike below showed that this works for a host outside Cloudflare, and
that no socket reaches one on Cloudflare. The check itself, which came after, is NOT PROVEN deployed.

- A Worker's `fetch()` to a host that is down can be answered by Cloudflare with a 52x or 530 and
  `server: cloudflare`, wherever that host is. INFERRED. So those statuses do not count as "on Cloudflare";
  a site on Cloudflare whose origin is down shows as unreadable until it is back.
- Any server can send `server: cloudflare`, so `cf-ray` is required too. It can be forged as well, but not by
  accident. INFERRED. And because one mistaken answer would end the warnings about a known expiry, the
  expiry is dropped only after every look for 12 hours has said the same. Comparing the host's address with
  Cloudflare's published ranges would be stronger; that is not done.
- IP addresses are refused as certificate hosts. A Worker's `fetch()` to one may be refused by Cloudflare
  itself, with its own headers, which would look like a site on Cloudflare. NOT PROVEN what it answers.
- At most 6 certificates are read at once, for up to 5 minutes. If every host failed as slowly as it can (10 s
  to connect and 10 s for the request), about 90 fit in a run; the rest come first in the next one.

- `fetch()` exposes nothing about the origin's certificate. DOCS.
- The sockets API's `SocketInfo` has only addresses. It validates the certificate itself, and an
  expired one fails the handshake. DOCS.
- `node:tls` is partial, and `getPeerCertificate` is not documented. DOCS.
- Outbound TCP to Cloudflare's IP ranges is blocked, which shows only once deployed. That rules out
  a hand-written handshake for sites proxied by Cloudflare. DOCS.
- Port 443 to other public hosts is not listed as forbidden. DOCS.

## Certificate spike (2026-12-29)

A throwaway Worker, since removed from this repository, that the owner deployed once. It tried three ways to learn
about a server's certificate, and records how `fetch()` treats a same-zone hostname and a site behind
Access, with and without `global_fetch_strictly_public`. Nothing below is proven on a deployed Worker
until the table is filled in.

The three ways:

- **`rawTls12`**, the one Finch would use (`src/lib/tls/`): plain TCP with `connect()`, a hand-written
  TLS 1.2 ClientHello, and the certificate read from the unencrypted answer.
- **`nodeTls`**: `node:tls` and its peer certificate methods.
- **`socketsTls`**: `connect()` with `secureTransport: "on"`, to see what `opened` says.

From the docs:

- `connect(address, options)` takes `{ hostname, port }`. `secureTransport` is `"off"` (default),
  `"on"` or `"starttls"`; `allowHalfOpen` defaults to false. `"on"` needs TLS 1.2 or newer and checks
  hostname, expiry and chain, and the check cannot be turned off. DOCS
  (`/workers/runtime-apis/tcp-sockets/`).
- "Outbound TCP sockets to Cloudflare IP ranges are blocked." The error for a disallowed address is
  `proxy request failed, cannot connect to the specified address`. For ports 80 and 443 the page
  recommends `fetch()` "to make HTTP requests"; it does not say other uses of 443 are blocked. DOCS
  (same page).
- `node:tls` offers `connect`, `TLSSocket`, `checkServerIdentity` and `createSecureContext`; the rest
  is "not supported". The peer certificate methods are not mentioned. DOCS
  (`/workers/runtime-apis/nodejs/tls/`).
- From compatibility date 2026-08-04, Node.js compatibility is on by default and `nodejs_compat` is
  not needed. DOCS (`/workers/runtime-apis/nodejs/`).
- Same zone, without the flag: a Worker on a Custom Domain can be fetched, one on a route cannot.
  DOCS (`/workers/configuration/routing/custom-domains/`). The pages read do not say which zone counts
  as a Worker's own when it runs only on `workers.dev`, so the spike is deployed to a hostname on the
  owner's zone.

From local runs (`wrangler dev`, wrangler 4.177.0), all SEEN locally:

- `rawTls12` read the certificate of a local `openssl s_server` and of nine public servers, among them
  an expired one, a self-signed one, one that speaks only TLS 1.0 and two behind Cloudflare (nothing
  is blocked locally). For eight of them the expiry was compared with `openssl s_client`, and matched.
- `getPeerCertificate` and `getPeerX509Certificate` exist on the `node:tls` socket and throw "is not
  implemented", even after a successful handshake. Checking that they exist is not enough.
- `socketsTls`: `opened` gives `remoteAddress` as the hostname and port asked for, and nothing about
  the certificate.
- An expired certificate, a self-signed one and a refused connection all fail with the same `proxy
  request failed` message, sometimes with a hint to use `fetch` added. So that message does not by
  itself mean "blocked", and `socketsTls` cannot tell why a certificate is bad.

Results on a deployed Worker, from the owner's run on 2026-12-29 (with the flag). Roles
only, no real hostnames. Empty cells were not run:

| Host | `rawTls12` | `nodeTls` | `socketsTls` |
| --- | --- | --- | --- |
| Own zone, proxied by Cloudflare (Pages) | **Blocked**: `connect_failed`, "proxy request failed, cannot connect to the specified address", in about 70 ms | Same connect error | Same connect error |
| On Cloudflare, another account | | | |
| Not on Cloudflare (direct origin, Let's Encrypt) | **Works**: certificate read in 79 ms, expiry matches `openssl` | Handshake succeeds, `authorized: true`, but both certificate methods throw "not implemented" | Opens; `opened` carries no certificate details |
| Not on Cloudflare, expired certificate | | | |

| `/fetch` | With the flag | Without it |
| --- | --- | --- |
| Same zone, proxied | 200 from the front door (`server: cloudflare`), 303 ms | |
| Behind Access | | |

Conclusions (2026-12-29):

- The raw TLS 1.2 route works from a deployed Worker for hosts outside Cloudflare's address ranges.
  This is what the certificate check uses.
- A host served from Cloudflare's own ranges cannot be reached by any socket route. The check must
  report this as its own state ("served by Cloudflare, certificate not readable from a Worker"), not
  as a failure or an expiry. A connect failure together with a `fetch()` answer carrying
  `server: cloudflare` and `cf-ray` is the signal; the connect error alone is not, because other failures share
  its message.
- `node:tls` is ruled out on the deployed runtime as well.
- With `global_fetch_strictly_public`, a same-zone hostname answers through the front door.

What the parser cannot do, whatever the platform allows:

- Read a server that speaks only TLS 1.3, where the certificate is encrypted. It reports `tls13_only`.
- See a second certificate. A server with both an RSA and an ECDSA one sends one of them, and may send
  a TLS 1.3 visitor a different one.
- Judge the certificate. It reports what the server presents; trust and hostname are not checked.

## D1

- Paid: 10 GB per database, 100 bound parameters per query, 100 KB per statement. DOCS.
- "Each individual D1 database is inherently single-threaded, and processes queries one at a time."
  DOCS (`/d1/platform/limits/`).
- To claim a job, "check the condition and write in the same `UPDATE ... WHERE ... RETURNING ...`
  statement. D1 applies the check and the write together." No match gives `null` from `first()`. DOCS
  (`/d1/best-practices/query-d1/`). The scheduler claims a due check this way.
- `batch()` runs its statements "in order in one SQLite transaction and commits them together. If a
  statement fails [...], none of the changes in the batch take effect." DOCS
  (`/d1/worker-api/d1-database/`). So each check result is one batch of its own, and its statements
  insert with `INSERT ... SELECT` and `ON CONFLICT DO NOTHING`, which cannot fail.
- Each statement in a batch returns its own `RETURNING` rows. SEEN locally (the scheduler tests). An
  incident's opener is whoever gets the row back.
- A batch counts as one query against the limit per invocation. DOCS (`/d1/platform/limits/`).
- Read-only queries are retried up to two more times, and a write whose answer was lost may still have
  been committed. DOCS (`/d1/best-practices/retry-queries/`). That writes are not retried is INFERRED
  from the page naming only reads. Finch writes a check result once more itself, which is safe because
  the write can be repeated; if that fails too, the monitor is due again when its lease ends.
- `?NNN` and `?` parameters are supported, named ones are not. DOCS
  (`/d1/worker-api/prepared-statements/`). `json_each(?)` takes a list of any length as one
  parameter. DOCS (`/d1/sql-api/query-json/`).
- `strftime('%Y-%m-%dT%H:%M:%fZ', seconds, 'unixepoch')` writes the same text as `toISOString()`.
  SEEN locally (`test/scheduler.test.ts`).
- Foreign keys are enforced in all queries and migrations, as with `PRAGMA foreign_keys = on`. A
  migration can only defer them (`PRAGMA defer_foreign_keys = on`), and deferring does not disable
  `ON DELETE CASCADE`: dropping a parent table can still delete child rows. DOCS
  (`/d1/sql-api/foreign-keys/`).
- The scheduler's query uses the partial index `monitors_due` when it says `paused = 0` literally.
  SEEN locally (`EXPLAIN QUERY PLAN` in `test/schema.test.ts`).

## Queues

Alerts go through one queue, `finch-alerts`, with `finch-alerts-dead` behind it. Read on 2026-12-29 under
`/queues/` (configuration: batching and retries, configure queues, dead letter queues, JavaScript APIs,
local development; platform limits; reference: delivery guarantees).

- Delivery is at least once: a message "in rare occasions, may be delivered more than once". Order is best
  effort. DOCS. So a message is only a row's id, and the row decides whether anything is sent.
- `sendBatch()` takes up to 100 messages and 256 KB; one message is at most 128 KB. A send resolves once the
  message is written to disk. DOCS.
- Consumer defaults: `max_batch_size` 10 (at most 100), `max_batch_timeout` 5 s (at most 60),
  `max_retries` 3 (at most 100). DOCS. Finch sets 10, 1 s and 5.
- `message.ack()` and `message.retry({ delaySeconds })` answer for one message; the first call counts, and
  goes before `ackAll()` and `retryAll()`. `delaySeconds` is 0 to 86,400. If the handler throws, every
  message without an answer is retried. `message.attempts` starts at 1. DOCS.
- After the last retry a message goes to the consumer's `dead_letter_queue`, or is deleted when there is
  none. A dead-letter queue is an ordinary queue; without a consumer its messages last 4 days. DOCS. With
  `max_retries` 5 that is after the 6th attempt. SEEN locally ("Moving message ... to dead letter queue ...
  after 6 failed attempts").
- A consumer has 15 minutes of wall time and 30 s of CPU by default. DOCS.
- Both queues must exist before the deploy: see "Deploying".
- Locally `wrangler dev` and the test pool run queues in process and deliver by themselves, the dead-letter
  queue included; there is no consumer concurrency. DOCS and SEEN locally. How two real consumers overlap is
  NOT PROVEN; the tests run the same message several times at once instead.

- When the attempts are used up, the dead-letter consumer leaves an alert that is said only once in the
  database, for the sweep to queue again after an hour. The queue is not used for that wait.

## Rate limiting

Read on 2026-12-29: `/workers/runtime-apis/bindings/rate-limit/`, and the changelog post "Rate Limiting in Workers
is now GA" of 2025-09-19.

- Generally available: "now stable and recommended for all production workloads". Needs Wrangler 4.36.0 or
  later. DOCS.
- `ratelimits` in the config: `name`, `namespace_id` (a string holding a positive integer, unique in the
  account; bindings with the same one share counters, also across Workers), `simple.limit`, and `simple.period`,
  10 or 60 seconds. `await env.X.limit({ key })` answers `{ success }`. DOCS.
- "Rate limits are approximate and apply separately in each Cloudflare location. Requests can exceed your
  configured limit while counts update in the background." For a strict one the page points to Durable
  Objects. DOCS. So it bounds a flood on the public OAuth endpoints; it does not count exactly.
- The page advises against IP addresses as keys, because many users can share one. Finch uses them for
  `/oauth/token` all the same: a caller there has no other identity yet, and Finch has one owner.
- Wrangler's config schema (4.177.0) also has `"scope": "global"`, to count over all locations. The page does
  not mention it, so Finch does not use it.
- The binding works in local runs and tests. SEEN locally (`test/oauth-limits.test.ts`). Not tried on a
  deployed Worker. The page names no price.

## Email Sending

Read on 2026-12-29: `/email-service/api/send-emails/workers-api/` (page dated 2026-11-30).

- `env.EMAIL.send({ to, from, subject, text, html })` returns `{ messageId }`; `from` may be
  `{ email, name }`. DOCS.
- A failure is an `Error` with a `code`. A malformed argument is a `TypeError` without one. DOCS. The page
  says which of them pass only for `E_EMAIL_SENDING_NOT_READY` ("Retry the send later") and
  `E_INTERNAL_SERVER_ERROR` ("temporarily unavailable"). The rest of the split in `src/channels/email.ts` is
  INFERRED from the descriptions: the rate limit and `E_DELIVERY_FAILED` are tried again, and so are a code Finch does
  not know and an error without one. `E_DAILY_LIMIT_EXCEEDED` is tried again every hour instead, because a
  quarter of an hour of retries would be over before the limit is.
- "Sent" means Cloudflare took the message, not that it arrived. INFERRED.
- The sender's domain must be set up for Email Sending. DOCS. No email has been sent. NOT PROVEN.

## Web push

`src/lib/webpush.ts` comes from an earlier project of the owner's, where it was written from RFC 8030, 8188, 8291 and 8292 and Apple's
documentation on 2026-12-20, and reached a real browser through FCM there. For Finch: the tests
reproduce the RFC 8291 example byte for byte and decrypt what is sent. NOT PROVEN with a real push service.

- Apple rejects a TTL that is not positive, wants a `mailto:` or URL subject, and asks for no new JWT more than
  once an hour. So a signed token is kept per push service for up to 11 hours, per isolate.
- A seventh simultaneous connection waits (see above). Finch keeps that queue itself, over all alerts of a batch, so the 5 s time limit of a push starts with its
  request and not while it waits.
- 404 and 410 mean the subscription is gone: it is deleted. 408, 429, 5xx and no answer are tried again.
- Endpoints are limited to Google, Mozilla, Apple and Microsoft push hosts, because the browser supplies them
  and the Worker fetches them. The Mozilla and Microsoft hosts are INFERRED from common subscriptions.

## Installable panel

2026-12-29. SEEN is local `wrangler dev` with Chromium driven by Playwright; the rest was carried over from notes of
2026-12-20 on another project and was not read again.

- **No fetch handler is needed to install.** Chrome dropped that condition (developer.chrome.com/blog/update-install-criteria).
  SEEN: `Page.getInstallabilityErrors` is empty and the manifest parses without errors, with a worker that has none.
- **The service worker's scope** may reach no further than its own folder unless `Service-Worker-Allowed` says so
  (Service Workers spec). `/admin/sw.js` registers for `/admin/` and needs no header. SEEN.
- **The manifest is fetched without cookies** unless its `<link>` has `crossorigin="use-credentials"` (MDN), and Access
  would then answer in its place.
- **A push given to the worker by the browser's own tools** (`ServiceWorker.deliverPushMessage`) shows its notification
  with the monitor's path. SEEN. Not tried: a push through a real push service, on any device.
- **The icons are not behind Access.** Reported by the owner on 2026-12-30: with the icons under `/admin/`, neither the
  tab's icon nor the Home Screen icon of an iPhone showed. Whatever fetches them does so without the Access session and
  gets the sign-in redirect. They are served at `/icons/` to anyone (`src/public/icons.ts`). NOT PROVEN on a device yet.
- **Under the status bar of an installed iPhone app the page shows through, blurred** (owner, 2026-12-30), with
  `viewport-fit=cover`. A fixed strip of the page's ground, `env(safe-area-inset-top)` high, covers what scrolls there (`layout.css`). It was
  not the cause: a screenshot showed the header itself under the clock, about 20px down where the bar is 59px, so
  `env(safe-area-inset-top)` is too small in the installed app. WebKit bugs 301994, 313800 and 336512 report it as 0 or
  otherwise wrong in Home Screen apps on several iOS 26 versions (read 2026-12-30, search results only). `tokens.css`
  now takes at least 59px there. NOT PROVEN on a device yet.
- **Unproven: `pushsubscriptionchange` after the Access session has ended.** The worker cannot sign in, so the new
  subscription is lost until the panel is opened, where the device then shows as off.

## Caching status pages

Read on 2026-12-29: `/workers/runtime-apis/cache/`, `/workers/reference/how-the-cache-works/`, `/workers/cache/`.

- Workers "deployed to custom domains have access to functional `cache` operations". `caches.default` is the
  cache "shared with `fetch` requests"; `caches.open(name)` is "separate" from it. DOCS. Finch uses its own,
  `finch-status`, so nothing else can answer for a status page's address.
- `put` and `match` reach only the data centre the Worker runs in, and so does `delete`. DOCS. So a page made
  non-public cannot be purged everywhere: it has to run out.
- `put` respects `Cache-Control` on the response. DOCS. Finch does not rely on that for the limit: it stores when
  the page was made, serves no copy of 30 s or older, and sends the browser only the seconds that are left. So
  the two caches together hold a page for 30 s at most, not 30 s each. SEEN in `test/status-page.test.ts`.
- A stored answer comes back with `Date` and `Content-Length` added. SEEN locally. They are taken off, `Date`
  because a browser would subtract the age a second time.
- **Workers Cache (`"cache": { "enabled": true }`) must stay off.** It answers "without executing your Worker"
  whatever its `Cache-Control` allows. DOCS. Anything it kept of `/admin` would be
  served without the Access check. The panel's files under `/admin/assets/` are sent as `private`, so it should not
  keep them. INFERRED; a second guard, not a reason to turn it on.
- NOT PROVEN: any of this deployed. A Cloudflare rule of the zone that caches or rewrites `/status/*` could keep
  a page longer; make none.

## Static assets

The panel's built files (`ui/dist`), bound as `ASSETS`. `src/panel.ts` is the only reader, but for the icons at `/icons/` (`src/public/icons.ts`), which are public.

- With `run_worker_first: true` the Worker runs for every request, also one whose path is a file. Without it
  a matching file is served before the Worker, so without the Access check. DOCS
  (`/workers/static-assets/binding/`, as read for a sister project on 2026-12-20). With the built panel in `wrangler dev`, `/index.html`,
  `/finch.svg` and `/assets/<file>` at the root answer 404, and the same under `/admin/` the file. SEEN
  locally. NOT PROVEN deployed: ask for those three without signing in after the first deploy (`npm run check` does).
- The files lie at the root of `ui/dist`, while their URLs start with `/admin/`. The Worker takes the prefix
  off before it asks `ASSETS`. It sets `pathname` and does not resolve one URL against another:
  `/admin//host/x` would otherwise name another host.
- `ASSETS` answers `/index.html` with a 307 to `/`, which would lead out of `/admin/`. The Worker follows
  it itself. SEEN locally (asked directly in the test runtime, 2026-12-29).
- `not_found_handling: "single-page-application"` answers an unknown path with `index.html` and 200, a
  missing script too. The Worker makes that a 404 under `/admin/assets/`. SEEN locally (the same way).
- Tests replace the directory with `test/fixtures/panel` through `miniflare.assets.directory`. SEEN locally.

## Deploying

Read on 2026-12-29 for `scripts/`. SOURCE is Wrangler 4.177.0, as installed: its code or its `--help`. Nothing here has
been tried against an account. NOT PROVEN as a whole.

**Access** (`/cloudflare-one/access-controls/policies/app-paths/`, `.../applications/http-apps/self-hosted-public-app/`,
`/cloudflare-one/integrations/identity-providers/one-time-pin/`)

- "Using a wildcard in the Path field does not cover the parent path": `admin/*` leaves out `/admin`. A path without a
  wildcard covers itself and all below. DOCS. So the application's path is `admin`. The Worker refuses `/admin` itself
  either way.
- The dashboard's way is now **Create new application › Self-hosted and private › Add public hostname**. The AUD tag is
  under **Additional settings** and changes only when the application is made anew. The team domain is in
  **Zero Trust › Settings**. DOCS.
- New organizations sign in with the Cloudflare identity provider; the one-time PIN "is no longer added automatically".
  The Free plan asks for payment details. DOCS.
- Access can also be put in front of a whole Worker, or all of an account. That would cover the public paths. DOCS for
  the setting, INFERRED for Finch: do not use it.

**Host** (`/workers/configuration/routing/custom-domains/`, `/ssl/edge-certificates/additional-options/always-use-https/`)

- `routes: [{ pattern, custom_domain: true }]` makes the DNS record and a certificate. It cannot be made on a host with a
  CNAME record. The host name appears in public certificate logs. Deleting the Custom Domain leaves the certificate. DOCS.
- Wrangler asks before it takes over an existing DNS record only when it has a terminal; without one it takes it over.
  SOURCE. So the deploy runs with the terminal attached.
- Always Use HTTPS is for the whole zone. DOCS.

**Resources**

- A dead-letter queue that does not exist is created by itself. DOCS (`/queues/configuration/dead-letter-queues/`). But a
  *consumer* of a queue that does not exist fails the deploy. SOURCE. Finch consumes both, so setup creates both.
  `queues info` says `Queue "<name>" does not exist.` for a missing one. SOURCE.
- `d1 create` and `kv namespace create` offer to write the new id into the config, and do it unasked in some cases;
  `--no-update-config` stops that. SOURCE. The id is then read from `d1 list --json` (`name`, `uuid`) and
  `kv namespace list` (`title`, `id`), which print JSON, though warnings may come before it.
- `d1 migrations apply` asks first, and exits with 0 when the answer is no. So the scripts read `d1 migrations list` again,
  which says "No migrations to apply!" when there are none. `list` creates the table that keeps count, so it is not
  quite read-only. SOURCE.
- A failed migration is rolled back, and the ones before it stay. DOCS (`/workers/wrangler/commands/d1/`).
- A rate limit's `namespace_id` needs no step of its own; the number must be free in the account. DOCS.

**Secrets** (`/workers/configuration/secrets/`)

- `secret put` reads the value from stdin when that is no terminal, and deploys a new version at once. For a Worker that
  does not exist it creates an empty one first. SOURCE. The scripts avoid that: the key is made after the first deploy.
- `secret list` fails with `Worker "<name>" not found.` when there is none. SOURCE. Only that, or a list without the name, counts
  as "no key yet".
- A deploy never deletes secrets, but a var of the same name replaces one. DOCS and SOURCE. `assertSafe` refuses such a var.

**Email Sending** (`/email-service/configuration/domains/`, `/email-service/platform/pricing/`)

- **Onboard Domain** adds MX and SPF records on `cf-bounce.<domain>`, DKIM, and a DMARC record with `p=reject` if there is
  none. Usually active in 5 to 15 minutes, up to 24 hours. The domain must use Cloudflare DNS. DOCS.
- Paid: 3,000 emails a month, then $0.35 per 1,000. DOCS.

**Rate limiting rules** (`/waf/rate-limiting-rules/`): a Free zone has one, which can look only at the path and verified
bots, counts by IP address, and has periods and timeouts of 10 seconds. DOCS. So it cannot be limited to one host.

**Cloudflare's new CLI, `cf`**, is now the recommended default; Wrangler recommends it on every run. DOCS and SEEN. Finch
stays with Wrangler, which its local runs and tests need too.

**The checks** (`scripts/check.mjs`). SEEN locally against `wrangler dev`, with a local owner and with Access values set. The rules for a
real host (the Access redirect, `http://`) were tried only against a stand-in in the tests.

## Local development and tests

- `npm install` failed on npm 11.2.0 with "Cannot read properties of null (reading 'edgesOut')" and
  worked with `--legacy-peer-deps`. SEEN locally.
- `wrangler dev` runs `scheduled()` on a request to `/cdn-cgi/local/scheduled`; `?format=json`
  returns the outcome. DOCS (`/workers/runtime-apis/handlers/scheduled/`). `cron=*+*+*+*+*` in the
  query sets `controller.cron`, which Finch needs to pick the job. DOCS
  (`/workers/configuration/cron-triggers/`).
- The Worker does not start when its entry module exports a constant ("Incorrect type for map entry
  ... not of type 'function or ExportedHandler'"). SEEN locally (`wrangler dev`, wrangler 4.177.0).
- Tests build the controller with `createScheduledController` from `cloudflare:test`. DOCS
  (`/workers/testing/vitest-integration/test-apis/`).
- API tests call `worker.fetch(request, { ...env, ACCESS_TEAM_DOMAIN, ACCESS_AUD, ACCESS_JWKS }, ctx)`
  (`test/api-helpers.ts`): the spread keeps the real local bindings, and the Access variables point at
  an RSA key pair generated in the test.
