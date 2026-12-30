# Finch

Finch is a small self-hosted uptime monitor that runs as one Worker in your own Cloudflare account. It checks HTTP
endpoints, notices when a scheduled job stops reporting in, warns before certificates expire, and alerts by email and
web push. It has one owner, who signs in through Cloudflare Access; agents and scripts get keys of their own.

- HTTP checks every 1 to 60 minutes: status, a text in the answer, a time limit, up to 5 redirects
- Callback monitors for cron jobs: one URL to call, on an interval or a cron schedule
- Certificate expiry, with warnings 14, 7 and 1 days before
- Alerts by email and web push, repeated until acknowledged, with protection against flapping
- Deployment mode: silence for a deploy that ends by itself
- A public status page per project, with its history, JSON and an Atom feed
- A web panel that installs as an app on a phone
- An MCP endpoint for Claude and other agents, with permissions per project, and a small API for scripts

**Status:** early. Everything works locally and is tested there. Finch as a whole has not yet run on a real Cloudflare
account: see [Limits and caveats](#limits-and-caveats) for what that leaves open.

## Requirements

- A Cloudflare account on the **Workers Paid** plan (at least $5 a month; read 2026-12-29).
- A domain that is a zone in that account, with a host name for Finch that has no DNS record yet, such as
  `finch.example`.
- **Zero Trust**, for Access. The Free plan is enough, but Cloudflare asks for payment details all the same.
- For email alerts: **Email Sending** for a domain that uses Cloudflare DNS. Web push needs nothing more.
- On your machine: Node.js 22 (22.19 or later) or 24, npm, and git.

One account holds one Finch, because its two queues have fixed names.

## Install

`finch.example` and `<team>` stand for your own host name and Access team throughout. Dashboard names were read in
Cloudflare's documentation on 2026-12-29.

1. **Get the code.**

   ```sh
   git clone <this repository> finch && cd finch
   npm install            # add --legacy-peer-deps if npm reports a peer dependency conflict
   cp .env.example .env   # git ignores .env
   ```

2. **Make the Access application**, the only login Finch has. In the Cloudflare dashboard, open **Zero Trust**. If it is
   new to you, choose a team name and the Free plan first. Then **Access controls › Applications › Create new
   application › Self-hosted and private › Add public hostname**:
   - Domain: `finch.example`. Path: **`admin`**, without `/*`. That covers `/admin` and everything below it;
     `admin/*` would leave out `/admin` itself.
   - One policy: action **Allow**, include **Emails**, your own address. Whoever this lets in is the owner.
   - Create it.

   Cover nothing but this path. The status pages, the ping URLs, `/mcp` and the OAuth endpoints must stay reachable
   without Access, so do not use a setting that protects the whole Worker or every Worker of the account.

   New Zero Trust accounts sign in with a Cloudflare login. For a code by email instead, add **One-time PIN** under
   **Integrations › Identity providers**.

3. **Fill in `.env`.** It is read only on your machine.

   | Setting | Where it is |
   | --- | --- |
   | `FINCH_HOSTNAME` | your choice: `finch.example`, without `https://` |
   | `ACCESS_TEAM_DOMAIN` | **Zero Trust › Settings**: `<team>.cloudflareaccess.com` |
   | `ACCESS_AUD` | **Access controls › Applications**, edit the application, **Additional settings › Application Audience (AUD) Tag** |
   | `CLOUDFLARE_ACCOUNT_ID` | **Account home**, Account ID |

4. **Turn on Always Use HTTPS** for the zone: **SSL/TLS › Edge Certificates**. It applies to every host of the zone.
   Finch refuses keys over plain `http`, but by then the key has been sent in the clear. Replace a key that was.

5. **Create what Finch needs.** Look at the plan first: it runs nothing.

   ```sh
   npx wrangler login
   npm run setup -- --dry-run
   npm run setup
   ```

   This creates the D1 database `finch`, the queues `finch-alerts` and `finch-alerts-dead` and the KV namespace
   `finch-oauth-kv`, unless they exist, and creates the tables (Wrangler asks first). It writes `wrangler.local.jsonc`,
   which git ignores. It deletes nothing, and can be run again after a failure.

6. **Deploy.**

   ```sh
   npm run deploy -- --dry-run
   npm run deploy
   ```

   This checks that everything above is there, runs the tests, builds the panel, applies new migrations, and deploys the
   Worker on `finch.example`, with its DNS record and certificate. The first deploy also makes the web push key, on your
   machine, and stores it as a Worker secret. Last it asks the running Finch what a stranger would: `/admin` must lead to
   the Access login, and the rest must answer as it should. A new certificate can take some minutes. To ask again later:
   `npm run check`.

   If Wrangler asks whether to replace an existing DNS record, that name is in use: say no and choose another.

7. **For email alerts**, onboard the sender's domain: **Compute › Email Service › Email Sending › Onboard Domain**. This
   adds DNS records, usually active within 15 minutes. If the domain has no DMARC record it also gets one with
   `p=reject`: when other services send mail for this domain, change that to `p=none` until they are set up for it. On
   the Paid plan 3,000 emails a month are included.

8. **Leave caching alone.** Make no Cache Rule for this host, and do not turn on Workers Cache for this Worker: it would
   serve the panel's files past the login. Finch caches its status pages itself, for up to 30 seconds.

9. **Optional: a rate limit** in front of the public pages: **Security rules › Create rule › Rate limiting rules**, for
   a URI path that starts with `/status/`, by IP address, for example 50 requests in 10 seconds. On the Free plan a zone
   has one such rule, and it applies to every host of the zone. Leave `/in/` out: a ping that is blocked raises a false
   alarm.

## First run

1. Open `https://finch.example/admin/` and sign in. The project "Default" is there; rename it or add others. There is
   always at least one, and the oldest is where a monitor goes when none is named.
2. **Monitors › New monitor.** Give an address, and it is checked within a minute. After the very first deploy
   Cloudflare can take up to 15 minutes to start the schedule. For a cron job, pick a callback monitor and add a call to
   its ping URL at the end of the job: `curl -fsS https://finch.example/in/<id>`.
3. **Alerts › Add email**, with a sender on the domain of step 7. Then **Send test**.
4. **Alerts › This device › Turn on**, on each device that should get notifications. On an iPhone or iPad, first tap
   Share, then **Add to Home Screen**, and open Finch from there. The icon may be a plain letter, because Safari may
   fetch it without your Access session; nothing else depends on it.

## How it behaves

- An **HTTP monitor** is checked every 1, 5, 15 or 60 minutes. It is down after a number of failures
  in a row (default 2) and up again on the first pass. Up to 5 redirects are followed, unless the
  redirect's own status is one the monitor expects. Text is looked for in the first 1 MiB of the body.
- A **callback monitor** waits for a job to call `GET` or `POST /in/<id>`, on an interval or a cron
  expression (5 fields, UTC, weekdays 0 to 7 with 0 and 7 both Sunday), plus a grace period. The
  answer is always an empty 200.
  A ping to a paused monitor is recorded and changes nothing else. For a cron schedule, a ping counts
  for the run it follows. A ping shortly before a run counts for that one, if it is no earlier than
  the grace period and nearer to it than to the run before, unless the run before is still awaited.
- A **certificate monitor** reads a host's certificate when it is made, then once a day, or when asked. An
  HTTP monitor can also watch its own host's. It takes a host name, not an IP address. Finch reads what
  the server presents; it does not judge whether it is trusted.
  A site served by Cloudflare cannot be read from a Worker and is shown as "Cloudflare certificate",
  without a date: Cloudflare renews those. A server that speaks only TLS 1.3 cannot be read either, and
  is shown with that reason. Neither alerts. When a certificate was read before and cannot be read now,
  the warnings go on for the expiry last seen, and say so. When Cloudflare seems to have taken the host
  over, they stop at the next daily reading that says the same, at least 12 hours later.
- **Alerts** go out when a monitor goes down, then every 30 minutes until somebody acknowledges it or it
  recovers; when a callback is late, then every 60 minutes; once when either recovers; once at 14, 7
  and 1 days before a certificate expires, and once when it has expired. The timings can be changed.
  Closing an incident by pausing or changing a monitor alerts nothing, and neither does one acknowledged
  before its first alert went out.
- **Certificates that live a short time** are not warned about at a step longer than half their lifetime,
  which they would reach soon after each renewal: one that lives 7 days warns at 1 day only. A monitor's
  own days follow the same rule. Before a warning goes out, a reading more than an hour old is made again.
- **Flapping.** A monitor that opens its 3rd incident within 60 minutes gets one "is flapping" alert
  instead of another "down". Until 30 minutes pass without a new incident it has no other alert; then one
  says that it has settled, or that it is still down, and the usual repeats follow. All three numbers can
  be changed.
- **Channels** are email and web push. Each project uses all of them, or those it chooses. What cannot be
  sent is tried again for about a quarter of an hour, and then every hour for as long as it is news: a
  recovery for a day, a certificate warning until the certificate is replaced or a later alert takes its
  place, the news that it expired for a week. The same goes for a channel that is turned off or not set
  up, or that refuses the alert, such as for an address that is not allowed: once that is put right, the
  alert arrives. The alert log shows the reason meanwhile. Only an alert that a repeat follows within the
  hour is given up. Every alert is sent once per channel; only a crash in the moment between sending and noting it, or a send that times
  out though it arrived, can send one twice.
- **Pausing** a monitor, or giving it another URL, host or schedule, closes its open incident and starts it
  afresh. Time paused does not count towards uptime, as up or as down. Another grace period only moves the
  deadline: the next run, within a minute, opens an incident or closes the open one by it.
- **Uptime** of a callback monitor counts from its first ping.
- **Deployment mode** silences a monitor or a project for up to 60 minutes (default 10). Checks go on
  and are recorded, but failures open nothing and do not count towards uptime. More than 60 is refused.
  An alert that is due is held back until the mode ends.
  A site that was failing is checked again as soon as the mode ends, then every minute until it passes
  or its incident opens.
- A **project** with monitors cannot be deleted; move or delete them first. The only project cannot be deleted either.
  When the oldest goes, the next oldest becomes the default.
- The **attention list** has five groups. Now: open incidents, those not acknowledged first, then the
  most recent. Coming up: known certificate expiries in the next 30 days, soonest first, with
  the rest counted apart. Unreadable: certificates that
  could never be read, which nothing will warn about. Quiet: healthy HTTP monitors, callback monitors waiting for their next ping, and
  anything in deployment mode. Paused.
- Raw checks and pings are kept 30 days, daily roll-ups and the alert log 400.

## Status pages

A project can have a public page at `/status/<slug>`. It is off until you turn it on, and shows only the monitors
you choose. It needs no JavaScript, loads nothing from elsewhere, and is light or dark by the visitor's setting.

**It shows** the title and an optional intro, one overall state, each chosen monitor under its public name with its
state, the last 90 days and their uptime, and the incidents that are open or closed in the last 14 days with what
was written about them.

A monitor needs a public name to be shown.

**It never shows** other monitors, a monitor's own name, addresses,
status codes, errors, who wrote an update, or that deployment mode is on. Without a title of its own the page
uses the project's name.

| State of a monitor | When |
| --- | --- |
| Operational | up; a certificate that is valid, about to expire, or Cloudflare's own |
| Degraded | a callback is late; a certificate has expired |
| Down | an HTTP monitor is down |
| Maintenance | it is paused |
| No data | not checked yet, or its certificate cannot be read |

The page as a whole is a **major outage** when more than half of its monitors are down, a **partial outage** when
any is down or degraded, and otherwise operational. Paused monitors and those without data are not counted; when
there are no others, the page says "Maintenance" or "No data yet".

A day is teal without any downtime, brown (cream in dark) with up to 14 minutes of it (1% of a whole day), red with more, and grey
without data: no check was made, it was paused all day, or a callback had never been called yet. Grey days are not part of the uptime. The
figures are rounded down, so 100% means no downtime. Certificates have a state only.

| Address | Gives |
| --- | --- |
| `/status/<slug>` | the page |
| `/status/<slug>.json` | the same as JSON |
| `/status/<slug>/feed.xml` | the incidents as an Atom feed |

An edit, or turning the page off, takes up to 30 seconds to reach everyone. The page cannot be embedded in
another site, and search engines may list it. The project's **Status page** screen has a preview of what is saved
before it is public.

## Agents and scripts

An **agent** is anything but you that uses Finch: Claude, another MCP client, a deploy script. Each has its
own permissions, in single projects or in all of them, those made later included:

| Permission | Allows |
| --- | --- |
| `read` | see monitors, checks and incidents |
| `operate` | pause, resume, check now, deployment mode, acknowledge |
| `manage` | create, change and delete monitors, and see the address a job calls |
| `status` | write status page updates |

None includes another. An agent can add monitors to a project until it has 100, and move one only where that
gives it no permission over the monitor that it did not have. A script that only starts deployment mode needs `operate` and nothing else. A change
of permissions or a revocation applies to the agent's next request.

**With a key:** under **Agents › New agent**, choose its name and permissions. The key is shown once. For Claude Code:

```sh
claude mcp add --transport http finch https://finch.example/mcp --header "Authorization: Bearer <key>"
```

**Without a key**, a Claude app can be approved in the browser. In claude.ai or Claude Desktop, choose **Add custom
connector** and paste `https://finch.example/mcp`; in Claude Code, leave out the `--header`, run `/mcp` and choose
`finch`. Finch opens its approval page, where you sign in through Access and pick projects and permissions. How it
works: `docs/mcp-oauth.md`.

### Deployment mode from a deploy script

`/api/v1` takes the same keys, in one request. A project goes by its slug or its id.

```sh
# Before the deploy: failures raise nothing for 10 minutes.
curl -fsS -X POST https://finch.example/api/v1/projects/<project>/deployment \
  -H "Authorization: Bearer $FINCH_KEY" -d '{"minutes": 10}'

# After it, optional: the mode also ends by itself.
curl -fsS -X DELETE https://finch.example/api/v1/projects/<project>/deployment \
  -H "Authorization: Bearer $FINCH_KEY"
```

What is still failing when the mode ends opens its incident and alerts as usual.

| Route | Does | Needs |
| --- | --- | --- |
| `POST`, `DELETE /api/v1/projects/<project>/deployment` | start (1 to 60 minutes, default 10) or end deployment mode | `operate` |
| `GET /api/v1/projects/<project>/attention` | the project's attention list | `read` |
| `GET /api/v1/monitors/<id>` | one monitor, with its latest checks and incidents | `read` |
| `GET /api/v1/monitors/<id>/history?hours=6` | response times and outages of an HTTP monitor over the last 1, 6, 24 or 168 hours | `read` |
| `POST /api/v1/monitors/<id>/check` | check now, and wait for the result | `operate` |
| `POST`, `DELETE /api/v1/monitors/<id>/deployment` | the same for one monitor | `operate` |

An error is `{"error": {"code", "message"}}` with status 400, 401 (no valid key), 403 (a permission is
missing in that project, or the address was `http://`), 404 (no such thing, or not in a project the key reaches), 409 (not possible now,
such as checking a paused monitor) or 413 (the body is too long).

### MCP

`/mcp` offers 18 tools over the same operations:

| Tools | Needs |
| --- | --- |
| `list_projects` | any permission |
| `get_attention`, `list_monitors`, `get_monitor`, `get_monitor_history`, `list_incidents`, `list_status_updates`, `list_alerts` | `read` |
| `pause_monitor`, `resume_monitor`, `check_now`, `start_deployment`, `end_deployment`, `acknowledge_incident` | `operate` |
| `create_monitor`, `update_monitor`, `delete_monitor` | `manage` |
| `post_status_update` | `status` |

## Limits and caveats

**Capacity.** One run each minute, 6 checks at a time, starting checks for up to 45 seconds. Healthy
sites answer in well under a second, which leaves room for hundreds of monitors. The worst case is
every target timing out at the default 10 seconds: then a run finishes 30 checks, and the rest are
first in line in the next one, so they are checked late and not lost. Projects with checks due share the six places, so slow targets in one do not
hold up another's.

**Certificates** of sites that Cloudflare serves cannot be read from a Worker, and neither can those of servers that
speak only TLS 1.3. Finch says so and does not warn about them.

**Alerts** are delivered at least once: rarely, one arrives twice.

**Finch cannot report its own failure.** If its Worker or your Cloudflare account is down, nothing alerts.

**Not proven on a deployed Worker.** The tests and `wrangler dev` cover these only locally:

- the setup and deploy scripts themselves, against a real account
- a real email, and a push through a real push service to any device, iPhones included
- a real Claude app connecting to `/mcp`, with or without a key
- checks of hosts on Finch's own zone, and what a check sees when a site on Cloudflare is down
- the certificate check itself; only the way it reads one was tried on a deployed Worker
- how overlapping cron runs, two queue consumers, the rate limit and the status page cache behave in production
- the panel's own security headers behind Access: `npm run check` asks signed out, so it cannot see them

`docs/cloudflare-notes.md` has the details.

## Upgrading

```sh
git pull
npm install
npm run deploy -- --dry-run
npm run deploy
```

The deploy applies new database migrations first, and stops before the Worker changes if one fails or you decline it.
Between the migrations and the deploy the old Worker runs on the new tables for a moment. Settings, ids, secrets and
data stay. To go back in time, D1 has Time Travel; Finch has no backup of its own. After a change in `.env`, run
`npm run deploy` again. Never deploy `wrangler.jsonc`: it is the template.

## Uninstalling

No script deletes anything. By hand, in the dashboard, in this order:

1. The Worker `finch`. This stops the checks. If its host is still under **DNS › Records**, delete that too.
2. The queues `finch-alerts` and `finch-alerts-dead`.
3. The D1 database `finch`, with all monitors and history, and the KV namespace `finch-oauth-kv`.
4. The certificate of the host, under **SSL/TLS › Edge Certificates**. It is not deleted with the host.
5. The Access application.
6. The sender's domain in Email Sending, if nothing else uses it, and the rate limiting rule if you made one.

Remove Finch from claude.ai too, and `.env` and `wrangler.local.jsonc` from your machine.

## Development

This needs no Cloudflare account.

```sh
npm install            # the panel's packages too. Add --legacy-peer-deps if npm fails or reports a peer dependency conflict
cp .dev.vars.example .dev.vars
npm run migrate:local
npm run dev            # builds the panel first if it was never built
```

The panel is at <http://localhost:8787/admin/>. After a change in `ui/`, run `npm run build`; or work on it
with `npm run ui:dev` next to `npm run dev`, at <http://localhost:5173/admin/>, where changes show at once.

With `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` empty, as in the example file, requests to `localhost` or
`127.0.0.1` act as `DEV_OWNER_EMAIL`, and any other host is refused. Then, for example:

```sh
curl http://localhost:8787/admin/api/health    # {"ok":true,"email":"owner@finch.example"}
curl -i http://localhost:8787/in/anything      # 200, empty

curl http://localhost:8787/admin/api/monitors -H 'Content-Type: application/json' \
  -d '{"type":"http","name":"Site","url":"https://www.site.example/"}'
curl 'http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*'    # what the trigger does each minute
curl http://localhost:8787/admin/api/attention
```

To see alerts, add an email channel. `wrangler dev` sends no email: it prints each one and where it saved
the text. The local queue delivers by itself.

```sh
curl http://localhost:8787/admin/api/channels -H 'Content-Type: application/json' \
  -d '{"kind":"email","config":{"to":"owner@finch.example","from":"alerts@finch.example"}}'
curl http://localhost:8787/admin/api/alerts
```

Web push needs a key of your own in `.dev.vars`, as `VAPID_PRIVATE_KEY`, and a contact address as
`VAPID_SUBJECT`. Unlike email it is real: a subscribed browser gets it from its push service. This makes a
key:

```sh
node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(k=>crypto.subtle.exportKey('jwk',k.privateKey)).then(({kty,crv,x,y,d})=>console.log(JSON.stringify({kty,crv,x,y,d})))"
```

The API's routes are in `src/api/app.ts` and its shapes in `src/api/types.ts`.

`npm run check -- http://localhost:8787 --expect dev-owner` asks the local Worker what `npm run check` asks a real one.
On localhost there is no Access, so it expects the panel to be served; with Access values in `.dev.vars` it is
`--expect worker`, and every `/admin` request must be refused.

## Tests

```sh
npm test               # the Worker, in the Workers runtime (Miniflare), then the scripts, in Node
npm run typecheck      # tsc --noEmit
npm run ui:test        # the panel's own tests, in jsdom
npm run ui:typecheck
```

None needs a Cloudflare account or touches remote resources. `npm test` also fails when a file that git tracks, or
would add, holds something that looks like a real id, host, Access team or key.

## Layout

| Path | Contents |
| --- | --- |
| `wrangler.jsonc` | Worker config template: D1 `DB`, KV `OAUTH_KV`, `send_email` `EMAIL`, queue `ALERTS`, the panel's files `ASSETS`, two cron triggers |
| `.env.example` | The settings of your installation: copy it to `.env` |
| `scripts/` | `setup.mjs`, `deploy.mjs`, `check.mjs`, `tracked-files.mjs`, and what they share, `lib.mjs`. Plain Node, no dependencies |
| `migrations/` | D1 schema |
| `src/` | The Worker: `index.ts` entry, `auth/`, `api/` (HTTP APIs for the panel and for scripts), `mcp/`, `public/` (ingest, status pages), `checks/`, `channels/`, `services/`, `lib/` |
| `ui/` | The web panel: React, TypeScript, Vite. Built into `ui/dist`, which is not committed |
| `test/` | The Worker's tests |
| `docs/cloudflare-notes.md` | Cloudflare behaviour Finch relies on, and what is unproven |
| `docs/mcp-notes.md`, `docs/mcp-oauth.md` | How `/mcp` and connecting Claude apps work, and what is unproven |
| `CLAUDE.md` | The rules for changing this repository |

## Licence

MIT. See `LICENSE`.
