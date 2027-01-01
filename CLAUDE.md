# Finch

A small self-hosted uptime monitor on Cloudflare, built as one Worker. It checks HTTP endpoints,
waits for callbacks from scheduled jobs, warns before certificates expire, raises alarms through
pluggable channels (email, web push), serves a public status page per project, and exposes the same
operations to a web panel and to agents over MCP. One owner.

This repository is public and is developed mainly by coding agents. This file is the contract for
anyone, human or agent, changing it.

**Status:** the backend works: projects, HTTP, callback and certificate monitors, incidents, alerts by
email and web push, deployment mode, the attention list, daily roll-ups, the panel's HTTP API, agents,
MCP, OAuth for Claude apps and the script API. The panel (`ui/`) has all its screens, and
can be installed as an app that gets web push. Public status pages work. `scripts/` sets up and deploys, but only its
dry runs have ever run: nothing has run on a real account yet.

## Before you change anything

- Read `README.md`, then `docs/cloudflare-notes.md` for the Cloudflare behaviour Finch relies on
  and what is still unproven. For `/mcp` and connecting apps: `docs/mcp-notes.md`, `docs/mcp-oauth.md`.
- The schema in `migrations/` is the source of truth for data.
- Run `npm test` (the Worker, then `scripts/`) and `npm run typecheck` before and after, and for the panel `npm run ui:test` and
  `npm run ui:typecheck`. All must pass before work is done. A change to `src/api/types.ts`, or to a type it
  exports, can break the panel: run all four.
- `npm install` needs `--legacy-peer-deps` on some npm versions.

## Rules that must hold

- **Access is the only login for people.** The Worker verifies the Cloudflare Access token on
  every `/admin` request (`src/auth/access.ts`). No passwords, sessions or user table.
- **Routing is by prefix, and nothing falls through to `/admin`.** Everything a signed-in person
  uses sits under `/admin/`: the panel, its API (`/admin/api/*`) and the OAuth approval page. Every
  other prefix is outside Access; an unknown path is a 404. The public OAuth endpoints are exactly
  `OAUTH_PUBLIC_PATHS`.
- **Only `src/panel.ts` reads `ASSETS`, after the Access check and only for `/admin/`.** `run_worker_first`
  must stay `true`: without it Cloudflare serves the panel's files at the root, past Access. The one exception is
  Finch's mark: `src/public/icons.ts` serves the paths in its own list, `/icons/*`, to anyone, because a phone
  fetches a Home Screen icon without the Access session. Nothing else goes on that list.
- **Agents use credentials Finch issues** at `/mcp` and `/api/v1`: keys, or OAuth tokens after the
  owner approves a Claude app (`/mcp` only). Keys are stored only as SHA-256 hashes and shown once. The
  agent's row and grants are read on every request, whichever it brings, so a revocation or an edit
  applies to the next one. A Finch key opens nothing under `/admin`; an Access token nothing outside it.
- **Only the owner manages agents**, whatever an agent was granted.
- **Every service function takes an `Actor`** (`src/auth/actor.ts`) and checks it. The panel API,
  `/api/v1` and the MCP tools are thin: they parse input, call a service, shape output. No operation
  exists only in the panel or only in MCP, and no permission check lives in a route. One exception, on
  purpose: a new ingest address (`rotateIngest`) is made in the panel only, because the old one stops at once
  and the job has to be changed by hand. What is the owner's alone (agents, channels, rules) has no tool either.
  Some functions have no actor: the cron jobs, the queue consumer, ingest and the public status page.
- **Channels, push devices and the rule timings are the owner's.** An agent with `read` sees in the
  alert log what went out, when and by what kind of channel; not which channel, errors, addresses or
  `channel_ids`.
- **Permissions are per project:** read, operate, manage, status. None implies another. A grant for all
  projects is spelt out into one per existing project when the agent is loaded (`loadGrants`); no other
  code knows of it. What an agent has no grant for looks the same as what does not exist. A list over all
  projects uses `reachableSomewhere`: refused, not empty, for an agent that may read none.
- **An MCP tool or `/api/v1` route answers with plain data:** no HTML, address, push endpoint or other
  project's data, and an ingest path only with `manage`. A new tool goes in the tables of
  `test/mcp.test.ts`, which try every tool against each of these.
- **The approval page takes a POST only from its own origin**, with its one-time handle and cookie. What
  an app says about itself is untrusted text.
- **Moving a monitor gives nobody a permission over it**: an agent needs manage in both projects, and may have
  none in the new one that it lacks in the old. Anything else that changes what a row belongs to needs the
  same check.
- **What agents may add is limited in the statement that adds it** (`INSERT ... SELECT ... WHERE`), so a burst
  cannot pass: 100 monitors in a project, 50 updates on an incident.
- **`incident_updates.body` and `author_name` are untrusted text**, from agents and stored as written. The public page
  removes control and bidirectional characters (`cleanLines`), escapes them and does not show the author; whoever
  else renders them does the same.
- **The public OAuth endpoints stay cheap to refuse**: no KV read before a limit is checked. An https client id
  is never handed to the library's token endpoint before `isClientApproved`, and what Finch cannot read of a
  request it refuses.
- **Keys are refused over plain `http`**, except on localhost.
- **Ingest always answers the same empty 200** (`src/public/ingest.ts`): any id, any method, any
  internal error. It answers first and records in `ctx.waitUntil`. An unknown id causes no write. A known one updates one row and adds at most one
  ping row per 10 seconds. Never log an ingest id.
- **`/status/*` shows only what a project chose to publish, under public names.** An unknown slug, a malformed
  one and a project that is not public get the same 404, after the same one query.
- **`src/services/status-page.ts` alone decides what is published.** Whatever is in a `StatusPage` is public: the
  page, the JSON and the feed in `src/public/` render that object and read nothing else. No id, address, cause, error
  or author goes into it, and a monitor without a public name is "Unnamed service". Its queries pick `is_public = 1`
  themselves, and their number does not grow with the monitors. What a day's colour means is `dayLevel`.
- **A status page has no script, no `style` attribute and loads nothing**; its one `<style>` is allowed by its hash.
  Nothing in it may depend on the moment it is made ("5 minutes ago"), or its ETag changes with every request.
- **Workers Cache stays off** in the Wrangler config: it would serve the panel's files past the Access check
  (`docs/cloudflare-notes.md`, "Caching status pages").
- **Cron runs may overlap, be late or be skipped.** Due-ness comes from stored timestamps, state
  changes are compare-and-set, and the unique keys on `incidents` and `alert_log` are what stop a
  second incident or a second alert. Keep them.
- **A check is claimed by the statement that moves `next_check_at` on, one at a time, just before it
  starts.** The claim is a lease of at most two minutes; the result sets the real next time, only if
  the lease still stands. Claims are made one after another, and go to the project with the fewest checks under way,
  so one project cannot take every lane. A lost run or write therefore never costs a whole interval.
- **A result is written as soon as it is in, in its own transaction, and writing it is safe to repeat
  and to do out of order.** Nothing is incremented: failures are counted from the `checks` rows. Use
  `INSERT ... SELECT` and `ON CONFLICT DO NOTHING`, and learn what happened from `RETURNING`.
- **`state` is `down` or `late` only while an incident is open.** Whatever opens an incident puts
  `alertOpened` in the same batch, and whatever closes one as recovered puts `alertRecovered`. Then it
  tells `announce` (`src/services/incidents.ts`), never inside a check lane. That is only a prompt to
  queue the rows now: the sweep at the end of every minute run finds what a lost call left behind.
  Every close sets `close_reason`, and only `recovered` is news.
- **Alerts are decided from rows, in `src/services/alerts.ts`, and sent only in
  `src/services/delivery.ts`.** No check, run, ping or request waits for a send; "send test" is the one
  exception, because its answer is the result. A queue message holds nothing but a row's id: the
  consumer reads the row again, skips what is no longer true, holds back what is silenced, and takes
  the row by compare-and-set. A row that is not `pending` is done with.
- **An alert that is said only once is not given up.** When the queue's attempts are used up, or the
  channel is off or not set up, the row stays `pending` and is tried hourly until `outdated` says it is no
  longer news. So does one the channel refused for good: the setup may be put right. Only a "down" or
  "late" whose repeat follows within the hour ends `failed`, or `skipped` when its channel is off.
  A row that no channel was asked about (`attempts` 0) is queued again, never failed.
- **A flapping monitor has two alerts, not one per flap**: `flapping` in place of a "down", and at the end
  `settled` or a "still down". `monitors.flapping_id` marks it, set in the transaction that opens the
  incident; `FLAPPING` in `alerts.ts` holds back the rest. Any new alert about incidents must respect it.
- **What an alert says must be true when it is sent**, which may be hours later: a recovery is worded in the
  past when the monitor is down again, and a certificate is looked at again when the reading is old.
- **An operation shows a monitor only to who may `read` it.** Others get a receipt (`monitorView`).
- **Times are stored as `toISOString()` writes them** and compared as text. Never `datetime()`.
- **Alert logic never names a kind of channel.** A kind is one module in `src/channels/` and one line in
  its registry (`Channel` in `channel.ts`). It formats the `Alert` it is given and answers `sent`,
  `retry` (in a minute), `later` (in an hour) or `failed`, with an error in Finch's own words: never what
  the other side said, an address or a key. Projects choose channels; monitors and alert rules do not.
- **An alert carries no ingest id and no URL**, whose query may hold a token. Names and a certificate's
  text are untrusted: `cleanText` for a line of text, `escapeHtml` for HTML.
- **`VAPID_PRIVATE_KEY` is a Worker secret**: never stored in D1, logged or returned.
- **A certificate's state is worked out when it is read**, from the stored expiry and the time
  (`certificateOf`). A failed connection is `unreadable`; it is `cloudflare` only if a request to the same
  host is also answered by Cloudflare. Neither alerts by itself. A known expiry outlives both, and is given
  up only when the signs of Cloudflare have lasted 12 hours. A certificate that was never read is listed
  as unreadable, not among the healthy.
- **Deployment mode is not a pause.** Checks still run and are recorded. Failures open no incident
  and send no alert until the time is up, and those minutes are left out of uptime. It is judged by
  when the check started, by the monitor's or the project's window, whichever ends later. Change it
  only through `setDeployment`, which keeps the `deployments` rows the roll-ups subtract.
- **There is always a project.** `deleteProject` refuses the last one in its own statement. The default is the oldest.
- **A monitor is shown on a status page only under a public name.** `requirePublicName` (`services/monitors.ts`) asks for it
  whenever a request sets `is_public` or `public_name`. "Unnamed service" is only for rows stored without one.
- **A day's roll-up is written once** and never recounted: retention may have deleted its raw rows.
- **Uptime is measured in one place**, `measure` (`services/rollups.ts`): time down out of time watched. Deployment
  mode and pauses count as neither, and a callback is watched from its first ping (`watchedFrom`). The roll-ups, the
  panel's figures and the status page's live days all use it, so they agree. Only `pauseMonitor` and `resumeMonitor`
  change `paused`: they keep the `pauses` rows.
- **`RESTART_FIELDS`** (`services/restart-fields.ts`) says which edits start a monitor afresh. The panel uses it too, so
  the file imports nothing but a type.
- **Checks use global `fetch()` with `global_fetch_strictly_public`**, so Finch sees what a visitor
  sees.

## Never

- Deploy, log in to Cloudflare, or create Cloudflare resources. Local only, unless the owner
  asks in so many words. Of `npm run setup` and `npm run deploy`, run only `-- --dry-run`.
- Commit real domains, email addresses, account, zone or database ids, Access team names or
  audience tags, keys, or absolute local paths. Use `*.example` and placeholders. Tests generate
  their own keys. The one exception is Finch's own site, which the status page's "Powered by Finch" links to.
- Commit `.dev.vars`, `.env`, `wrangler.local.jsonc` or any Wrangler config that has real ids written into it.
- Add a dependency without a reason stated in the change. The dependency list is meant to stay
  short enough to audit.
- Weaken a test to make it pass. Fix the code, or say plainly why the test was wrong.

## Layout

```
migrations/        D1 schema
src/
  index.ts         entry: fetch, scheduled and queue, routing by prefix
  env.ts           bindings and variables
  panel.ts         /admin: the Access check, then the approval page or the built panel
  connect-page.ts  the page that approves a Claude app; page.ts has the headers of every page
  auth/            Access verification, actors and permissions, keys, OAuth
  mcp/             the /mcp endpoint and its tools
  checks/          what one check is: the HTTP request, a callback's expected times, a look at a
                   certificate. No database
  channels/        the kinds of alert channel: the registry, the interface, email, web push
  services/        all logic and permission checks:
    projects.ts, monitors.ts, operate.ts, incidents.ts, attention.ts   operations, each with an Actor
    agents.ts, connect.ts, status-updates.ts                           agents, approving an app, status texts
    channels.ts, push.ts, rules.ts                                     the same for alerts, the owner's
    checks.ts, callbacks.ts, certificates.ts, rollups.ts, daily.ts     the scheduler, ingest, the daily job
    alerts.ts, alert-content.ts, delivery.ts                           what is due, what it says, sending it
    history.ts                                                         uptime and response times, from raw rows
    status-page.ts                                                     what a public status page says
    monitor-fields.ts, monitor-rows.ts                                 validation per type; stored rows
    deps.ts, db.ts, schedule.ts                                        test seams, D1 helpers, cron and queue names
  api/             HTTP routes: app.ts for the panel under /admin/api, v1.ts for scripts under /api/v1
  public/          what anyone can reach: ingest.ts, icons.ts (Finch's mark), and status.ts with its page, JSON and feed (status-html.ts, status-feed.ts, status-words.ts)
  lib/             small pure helpers: the cron parser, the TLS client, web push encryption
ui/                the panel: React, TypeScript, Vite. ui/README.md has its layout
test/              Vitest, running inside the Workers runtime. test/fixtures/panel stands in for ui/dist
scripts/           setup, deploy, check and the scan of tracked files: plain Node, with node:test
docs/              notes for developers
```

## Deploying (`scripts/`)

- **The owner deploys, by hand**: `npm run setup` once, then `npm run deploy`. Never an agent, never a CI job.
- **`wrangler.jsonc` is the template** for local runs and tests, with placeholders only. The owner's values are in `.env`; the
  scripts write `wrangler.local.jsonc` from both, keep only the resource ids in it, and pass it with `--config`. Git
  ignores both. Do not open them. A new setting goes in `validateEnv`, `buildLocalConfig` and `.env.example`.
- **`scripts/tracked-files.mjs` fails `npm test`** when a file that git tracks or would add looks as if it held a real id,
  host, team, key or path. Build such a string in the test that needs it; do not add an exception for a real value.
- **`assertSafe` refuses a config** that leaves `/admin` open: no Access values, `workers_dev` or `preview_urls` on,
  `run_worker_first` not `true`, Workers Cache on. No flag skips it.
- **No script deletes or replaces anything** in the account. A thing is created only when Wrangler's list, or its "does
  not exist", proves it missing; any other failure stops. That goes for `VAPID_PRIVATE_KEY` above all: a new key cuts
  off every subscribed device.
- Both scripts are safe to run again, and their `--dry-run` contacts nobody. A test holds the printed plan against the commands of
  a real run: change both together.
- **`scripts/check.mjs` expects Access in front of a real host.** The easier expectations (`worker`, `dev-owner`) are refused for
  anything but localhost. A new public route, or a file under `/admin`, gets a line there.
- Wrangler's behaviour that the scripts rely on is in `docs/cloudflare-notes.md`, "Deploying". Read it again when
  `CHECKED_WRANGLER` in `scripts/lib.mjs` changes.

## Panel (`ui/`)

- React with TypeScript, built by Vite, served by the Worker under `/admin/`. That prefix is written in three
  places only: `BASE` in `ui/vite.config.ts`, which asset URLs and the router follow, `API` in
  `ui/src/api/client.ts`, and `ui/public/manifest.webmanifest`, which Vite does not touch. Routes and links are written without it (`to="/monitors/new"`); a file of
  `ui/public` goes by `import.meta.env.BASE_URL`.
- Function components and hooks only. Types for API data are imported from the backend
  (`ui/src/api/types.ts`), never redeclared; the one value taken from there is `RESTART_FIELDS`, whose file imports nothing. Calls are in `client.ts`; screens use the hooks in `hooks.ts`,
  where a change also says which queries it makes stale.
- React, a router and a data-fetching helper are the only runtime dependencies. Plain CSS, tokens in
  `styles/tokens.css`: no colour or font anywhere else. No component library, no CSS framework.
- No inline script or `<style>`, and nothing from another origin: the policy in `src/panel.ts` refuses it.
  Fonts are named, not loaded. Nothing from the API is ever put on a page as HTML.
- One centred column, light only. Above it four links; under 640px they are a dock. A page that is not one
  of the four has a link back (`PageHeader`'s `back`).
- One filled button per screen, for its main action; the others are outlined, Cancel is text, and what
  destroys is outlined in red and asks first (`ConfirmDialog`).
- **Every list is a `CardList` of `Row`s, and a row is two lines at any width.** The middle gives way in an
  ellipsis; the value and label on the right never wrap, so keep them short. On a phone the chip is a mark, a tick
  for up and a filled dot for down, so that the two differ in shape too; its word stays for screen readers. What has to be read whole (an address, a certificate's names) is not a
  row: use `fact-row`.
- **A state is a `StatusChip`**, never a colour alone. `#00b99c` is for fills only; teal text is
  `--c-accent-text`.
- The part of a list that is seldom wanted goes in `More`, a line under the card, or in a
  `CollapsibleSection`, which remembers in `localStorage` whether it is open.
- What a finger uses on a phone is at least 40px high: a checkbox by its label, a small button by its `::after`.
- `PageHeader` takes the focus to the heading when another page is shown. Do not focus anything else on arrival.
- **Toasts** are for news, which goes by itself, and errors with no better place, which stay until dismissed; one of
  each at most. Both go with the page or when a dialog opens. News said just before `navigate` is `"leaving"`.
- **A session that ends keeps the screen** and adds a bar (`AuthGate`); a full page is only for who was never signed in.
- Every screen has a loading, an empty and an error state. When a refresh fails, the last answer stays and a
  banner says that it is old.
- A moment is a `Time`: worded in the reader's zone, with UTC in its tooltip.
- A form checks what is plainly wrong, and the API the rest. Its sentence goes under the field it is about, by how
  the sentence begins: `serverErrors` for monitors, an `ABOUT` list with `errorsOf` elsewhere. So rewording an
  error of a service means looking there. Edit sends only what changed.
- **An agent's key is shown once**, in `KeyBox`, from the state of the page that asked for it. It goes into no cache
  that outlives the page, no storage, link, toast or example; examples say `<key>`.
- **Channels are chosen on the project's page and nowhere else.** Alerts sets the channels up.
- **The status page setup never offers a monitor's own name as its public one**, and publishes the page last.
- **The service worker (`ui/public/sw.js`) has no fetch handler and no cache**: old monitoring state shown as if it
  were now is worse than an error. It opens only `/admin/` or a monitor's page, whatever a push says.
- A subscription the browser replaced is registered again when the panel opens (`KeepSubscription`), only in the place
  of the endpoint this browser remembers. A device that was removed stays removed.
- What makes the panel an app (`APP_FILES` in `src/panel.ts`: worker, manifest) lies behind Access like the
  rest. The manifest's `<link>` needs `crossorigin="use-credentials"`. The icons are public, at `/icons/`, not under
  `/admin/`: a new one goes in `ICONS` (`src/public/icons.ts`), and the page's two icon links are added by
  `ui/vite.config.ts`, because Vite would put `/admin/` in front of them in `index.html`.
- `body::before` (`layout.css`) covers the status bar of an installed phone with the page's ground, so that nothing
  scrolls through it. `--safe-t` is at least 59px in the installed app on an iPhone, where iOS may report less. What is fixed at the top goes over it (`z-index` above 25) or starts below `--safe-t`.
- Tests run in jsdom against a fake API (`ui/test/utils.tsx`), through the whole panel and by what is on the
  screen. Layout is not tested there: look at it in `npm run dev`, at 1280 and 390 pixels.

## How to work

- Keep changes small and in the style of the surrounding code: small functions, clear names,
  comments only where the reason is not obvious.
- Add tests with the change. Services are tested directly with an `Actor`; routes get a few
  end-to-end tests. Pass a clock, a fetch and a budget as the last argument (`Deps`); no test touches
  the network. The scheduler runs every due monitor, so its tests `wipe()` first. Alert tests use
  `alertWorld()` (`test/alert-helpers.ts`): fake channels and a queue that delivers only when told to.
  MCP and OAuth tests use `test/mcp-helpers.ts` and `test/oauth-helpers.ts`, which act as the client.
  A test with channels must not use the real `ALERTS` binding, which delivers by itself.
- `src/index.ts` exports only the handlers. The Workers runtime refuses to start when the entry
  module exports a plain value, so constants live elsewhere.
- When something in Cloudflare's behaviour is uncertain, look it up and record it in
  `docs/cloudflare-notes.md` with the date; for MCP and OAuth, in `docs/mcp-notes.md`. Do not guess API shapes.
- Report honestly: what was done, what was not, and anything you are unsure about.
