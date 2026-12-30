# OAuth for Claude apps: how it works

Claude apps (claude.ai custom connectors, Claude Desktop, Claude Code) connect to remote MCP servers
with OAuth, not with a pasted key. Finch is its own OAuth 2.1 authorization server for its `/mcp`. The
owner approves each app on a page behind Cloudflare Access, and the app then works like any other
agent. Written 2026-12-29. What Claude's clients require, and what is not verified, is in
`docs/mcp-notes.md`, "Authorization".

## Library

`@cloudflare/workers-oauth-provider` ^1.5.0, which has no dependencies of its own. Finch uses its
authorization-server role, `OAuthAuthorizationServer`, not the combined `OAuthProvider`: `/mcp` stays
Finch's own endpoint, and a Finch key never touches the library.

It implements the parts that are easy to get wrong: PKCE (S256 only), exact redirect URI matching with
RFC 8252 loopback ports, RFC 8707 resource binding, refresh token rotation, revocation, registration,
Client ID Metadata Documents (CIMD), and one-time consent handles bound to the browser. It stores tokens,
codes and secrets only as hashes.

## Pieces

| Where | What |
| --- | --- |
| `src/auth/oauth.ts` | Paths, lifetimes, the authorization server (built once per issuer), grant listing and revocation |
| `src/auth/oauth-endpoints.ts` | The public endpoints: protected resource metadata (Finch's own), and the library's metadata, token and registration endpoints, behind Finch's limits |
| `src/connect-page.ts` | The approval page, `/admin/oauth/authorize`: plain HTML and one form, to be replaced by the panel |
| `src/services/connect.ts` | The approval itself: begin, approve, deny |
| `src/services/agents.ts` | `saveOAuthAgent`, and revoke and delete for connected apps |
| `src/auth/bearer.ts`, `src/auth/keys.ts` | `/mcp`: a token resolves to its agent row on every request |
| `OAUTH_KV` | The library's KV namespace. Without the binding every OAuth endpoint and the page answer 503, the 401 of `/mcp` names no metadata, and keys work as before |

The issuer is the request's origin, `https://<host>`; locally `http://localhost:<port>`. Plain `http` on
any other host gets no OAuth. The single resource is `https://<host>/mcp`. A token issued for one origin
is refused at another, and at `/api/v1`, which takes keys only.

## The flow

1. **Discovery.** `/mcp` without a credential answers 401 with
   `WWW-Authenticate: Bearer realm="finch", resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`.
   That metadata names the resource and the issuer, and `/.well-known/oauth-authorization-server` lists
   the endpoints, with `authorization_endpoint` under `/admin/`.
2. **Client.** A Claude app uses its CIMD, an https URL as `client_id`. Others register at
   `/oauth/register` (DCR).
3. **Authorize.** The app sends the owner's browser to `/admin/oauth/authorize?...`. Access signs the owner
   in and the Worker checks the Access token (`src/panel.ts`). Only then is the request validated: client,
   registered redirect URI, PKCE, resource. For a CIMD client this is when its document is fetched, so the
   first fetch is always the signed-in owner's doing. After an approval, the token endpoint may fetch the
   approved URL again. The page holds a one-time handle, and a `__Host-` cookie binds
   it to this browser.
4. **Approve.** The owner names the connection and ticks permissions for all projects, for single ones, or
   both. A mistake shows the form again. Otherwise the handle is used up, the agent row is saved, and the
   grant is completed from the stored request, never from the page. Deny gives the app
   `error=access_denied`.
5. **Back to the app.** The answer to the form is a small page with a `<meta http-equiv="refresh">` and a
   link, not a redirect. Browsers may hold a redirect that answers a form to the page's `form-action`,
   which is `'self'`. Seen in Chromium on 2026-12-29: the refresh reaches a loopback callback.
6. **Tokens.** One hour for an access token; a refresh token is rotated on each use, and the grant lives 30
   days from its last refresh.
7. **Calls.** The library checks the token's record, expiry and audience. Finch then loads the agent row it
   names, on every request: of kind `oauth`, not revoked, and of the client the token was issued to. Grants
   are read fresh, so an edit or a revocation applies to the next call.

## Identity

- The provider's "user" is the constant `owner`: it is part of every token, so it is not an email address.
  Grant metadata and props are `{ agentId }`.
- **A registered client** has one live agent. Authorizing again updates it, and the old tokens stop.
- **A CIMD `client_id`** is shared by every installation of the app, so each approval makes its own agent.
- A revoked agent is never reused. A connected app never has a key: the schema refuses it.
- There is one scope, `mcp`. What an app may do is chosen on the page, not by the app.

## Revocation

Revoke and delete write the row first, which stops the token at once even if KV fails, then revoke the
agent's grants in KV. Deleting also forgets the client when nothing else uses it. When a grant ends by
itself, because the app signed out or it expired, the agent stays and shows `connected: false`.

## Access split

Public: exactly `OAUTH_PUBLIC_PATHS`, which `test/oauth.test.ts` pins.

```
/.well-known/oauth-authorization-server
/.well-known/oauth-protected-resource
/.well-known/oauth-protected-resource/mcp
/oauth/token
/oauth/register
```

The approval page is under `/admin/`, so the one Access application covers it and needs no exceptions.

## Limits on the public endpoints

- **Rate:** the `OAUTH_LIMITER` binding, 30 requests a minute in each Cloudflare location: all registrations
  together, and token requests per caller (IPv6 by its /64), so that a flood does not keep the owner's apps
  from refreshing. It is approximate (`docs/cloudflare-notes.md`, "Rate limiting"), and optional: without it
  only the limits below apply.
- **Registration:** 4 KiB of body; 10 an hour, then 429; 50 stored clients, of which those older than an hour
  without a grant are evicted first, at most 10 in one request.
  - Both numbers are counted from KV and are not a lock: **registrations that arrive together all pass**, as
    many as the rate limit lets through. After such a flood registration answers 429 until enough of those
    clients are an hour old and have been evicted.
  - A refusal costs one KV list and no reads, however many clients are stored. When there are old clients to
    evict, it also reads the grants and deletes up to 10. Junk costs nothing.
  - The hourly limit is global: somebody who keeps registering can hold it at 429. CIMD clients do not register.
- **Token:** 16 KiB of body, forms only. Every client id the request names, in the form, in a Basic header or as
  the issuer of a client assertion, is looked up once. One that is an https URL, with a path or without, must be
  a client the owner has approved, or the library would fetch any URL that anyone names. An assertion that Finch
  cannot read is refused, and not left to the library to read differently.
- Neither reads D1 or can tell an outsider which agents or projects exist.

## The approval page

- An authorization request of more than 8,192 characters is refused before anything is looked up.
- What the app says about itself is escaped, capped and shown as text. The page has no script and loads
  nothing. The redirect host is shown; a loopback one gets a warning, and a CIMD client's domain is shown as
  its publisher.
- It cannot be framed. `Cross-Origin-Opener-Policy` is `unsafe-none` on this page only, so that an app that
  opened it in a popup hears from its own callback page. Whether Claude's apps need that is not verified.
- **Cross-site requests.** Access signs a browser in with a cookie, so another site could make it post here.
  The POST must carry this origin in `Origin` (a missing one is refused too), a handle that has not been
  used, and the cookie that belongs to it.
- `Referrer-Policy` is `same-origin`, not the `no-referrer` of the other pages: under that a browser posts a
  form with `Origin: null`.
