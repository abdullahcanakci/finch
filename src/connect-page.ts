import { type Owner, type Permission, PERMISSIONS } from "./auth/actor";
import type { Env } from "./env";
import { escapeHtml } from "./lib/text";
import { AppError } from "./lib/util";
import { respond } from "./page";
import type { ConnectionInput } from "./services/agents";
import { approveConnect, beginConnect, type ConnectDecision, type ConnectRequest, denyConnect, type WithCookies } from "./services/connect";
import { listProjects, type Project } from "./services/projects";

/*
 * /admin/oauth/authorize: "Claude wants to connect". The app sends the owner's browser here; the owner
 * picks what it may do, and Allow or Deny sends the browser back to the app. Plain HTML and one form,
 * until the panel (Phase 4) has a screen for it: all it does is in services/connect.ts.
 *
 * src/panel.ts has checked the Access token before this runs. Everything the app says about itself comes
 * from the app, and is only ever shown as text.
 */

const PERMISSION_TEXT: Record<Permission, string> = {
  read: "See monitors, checks and incidents",
  operate: "Pause, resume, check now, deployment mode, acknowledge",
  manage: "Create, change and delete monitors",
  status: "Write status page updates",
};

const STYLE = `
*{box-sizing:border-box}
body{margin:0;background:#FAFAF8;color:#071E39;font:16px/1.5 Inter,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 20px 64px}
h1{font:600 26px/1.25 "Space Grotesk",Inter,system-ui,sans-serif;margin:0 0 16px;overflow-wrap:anywhere}
p{margin:0 0 12px}
.muted{color:#4E5F73;font-size:14px}
.mono{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:.92em;overflow-wrap:anywhere}
.note,.error{padding:12px 14px;border-radius:10px;background:#FFEFC7;color:#8A5300}
.error{background:#FDE4DF;color:#B3261E}
label.name{display:block;margin:24px 0;font-weight:600}
input[type=text]{display:block;width:100%;margin-top:6px;padding:10px 12px;border:1px solid #CFCFC9;border-radius:10px;background:#fff;color:inherit;font:inherit}
fieldset{margin:0;border:1px solid #E4E4DF;border-bottom-width:0;padding:14px 16px;background:#fff;min-width:0}
fieldset:first-of-type{border-radius:12px 12px 0 0}
fieldset:last-of-type{border-radius:0 0 12px 12px;border-bottom-width:1px}
fieldset:only-of-type{border-radius:12px}
legend{float:left;width:100%;padding:0;margin-bottom:6px;font-weight:600;overflow-wrap:anywhere}
legend span{font-weight:400}
fieldset label{clear:both;display:flex;gap:10px;align-items:baseline;padding:3px 0;font-size:15px}
input[type=checkbox]{accent-color:#00705F}
.actions{display:flex;gap:12px;justify-content:flex-end;margin-top:24px}
button,a.button{padding:10px 18px;border:1px solid #CFCFC9;border-radius:10px;background:#fff;color:#071E39;font:600 15px/1.4 Inter,system-ui,sans-serif;text-decoration:none;cursor:pointer}
button.filled{background:#00B99C;border-color:#00B99C}
`;

function html(request: Request, status: number, title: string, body: string, options: { cookies?: string[]; head?: string } = {}): Response {
  const nonce = crypto.randomUUID();
  const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Finch</title>${options.head ?? ""}<style nonce="${nonce}">${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>
`;
  const response = respond(request, status, page, "text/html", {
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    // Not no-referrer: with that a browser sends the form with "Origin: null", which cannot be told from
    // another site's. This one names the origin to this origin only.
    "Referrer-Policy": "same-origin",
    // An app may open this in a popup and wait for its own callback page to report to the window that
    // opened it. "same-origin" would cut that link for good. Framing is still refused.
    "Cross-Origin-Opener-Policy": "unsafe-none",
  });
  for (const cookie of options.cookies ?? []) response.headers.append("Set-Cookie", cookie);
  return response;
}

const failed = (request: Request, status: number, message: string, back?: string) =>
  html(
    request,
    status,
    "This connection cannot be approved",
    `<p class="error" role="alert">${escapeHtml(message)}</p>
     <p class="muted">Start again from the app. Approval pages work once, for ten minutes, in the browser that opened them.</p>
     ${back ? `<div class="actions"><a class="button" href="${escapeHtml(back)}">Return to the app</a></div>` : ""}`,
  );

/**
 * Back to the app. Not a redirect: that would be the answer to a form, and browsers hold where it leads
 * to the page's form-action, which would have to name every place an app may redirect to.
 */
function leave(request: Request, { body, cookies }: WithCookies<ConnectDecision>): Response {
  const url = escapeHtml(body.redirect_to);
  return html(request, 200, "Returning to the app", `<p>If nothing happens, <a href="${url}">continue to the app</a>.</p>`, {
    cookies,
    head: `<meta http-equiv="refresh" content="0;url=${url}">`,
  });
}

/** The form's field for what the app may do in every project; for one project it is "project:" and its id. */
const EVERYWHERE = "all_projects";
const PROJECT = "project:";

const flags = (names: (string | File)[]): Record<string, boolean> => Object.fromEntries(names.map((name) => [String(name), true]));

/** The form as the service takes it. Nothing in it has been checked. */
interface Sent extends ConnectionInput {
  name: string;
  all_projects: Record<string, boolean>;
  grants: { project_id: string; permissions: Record<string, boolean> }[];
}

function read(form: FormData): Sent {
  const fields = [...new Set(form.keys())].filter((field) => field.startsWith(PROJECT));
  return {
    name: String(form.get("name") ?? ""),
    all_projects: flags(form.getAll(EVERYWHERE)),
    grants: fields.map((field) => ({ project_id: field.slice(PROJECT.length), permissions: flags(form.getAll(field)) })),
  };
}

function permissionsField(field: string, legend: string, checked: Partial<Record<string, boolean>>): string {
  const boxes = PERMISSIONS.map(
    (permission) =>
      `<label><input type="checkbox" name="${escapeHtml(field)}" value="${permission}"${checked[permission] ? " checked" : ""}> <span>${PERMISSION_TEXT[permission]} <span class="muted">(${permission})</span></span></label>`,
  );
  return `<fieldset><legend>${legend}</legend>${boxes.join("")}</fieldset>`;
}

/** What the form starts from: what was just sent, what the app has already, or nothing. */
interface Draft {
  name: string;
  everywhere: Record<string, boolean>;
  projects: Map<string, Record<string, boolean>>;
}

function draftOf({ client, agent }: ConnectRequest, sent?: Sent): Draft {
  if (sent) return { name: sent.name, everywhere: sent.all_projects, projects: new Map(sent.grants.map((grant) => [grant.project_id, grant.permissions])) };
  if (!agent) return { name: client.name, everywhere: {}, projects: new Map() };
  return { name: agent.name, everywhere: agent.all_projects, projects: new Map(agent.grants.map((grant) => [grant.project_id, grant.permissions])) };
}

function formHtml(view: ConnectRequest, projects: Project[], owner: Owner, draft: Draft, error?: string): string {
  const { client, agent } = view;
  const origin = client.verified_domain
    ? `Published by <strong class="mono">${escapeHtml(client.verified_domain)}</strong>.`
    : "The app gave itself this name; Finch cannot check it.";
  return `
    <p>${origin} Access goes to <strong class="mono">${escapeHtml(client.redirect_host)}</strong>.</p>
    ${client.redirect_is_loopback ? `<p class="note">That is a program on this computer. Allow only if you just started connecting from it, for example with Claude Code.</p>` : ""}
    ${agent ? `<p class="muted">This app is already connected as ${escapeHtml(agent.name)}. Allowing it again replaces what it may do.</p>` : ""}
    ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
    <form method="post" autocomplete="off">
      <input type="hidden" name="handle" value="${escapeHtml(view.handle)}">
      <label class="name">Name for this connection<input type="text" name="name" value="${escapeHtml(draft.name)}" maxlength="80" required></label>
      ${permissionsField(EVERYWHERE, 'All projects <span class="muted">and those made later</span>', draft.everywhere)}
      ${projects.map((project) => permissionsField(PROJECT + project.id, escapeHtml(project.name), draft.projects.get(project.id) ?? {})).join("")}
      <div class="actions">
        <button name="decision" value="deny" formnovalidate>Deny</button>
        <button class="filled" name="decision" value="allow">Allow connection</button>
      </div>
    </form>
    <p class="muted">Signed in as ${escapeHtml(owner.email)}</p>`;
}

async function ask(request: Request, env: Env, owner: Owner, wrong?: { sent: Sent; error: string }): Promise<Response> {
  const { body: view, cookies } = await beginConnect(env, owner, request);
  const projects = await listProjects(env, owner);
  return html(request, wrong ? 400 : 200, `${view.client.name} wants to connect`, formHtml(view, projects, owner, draftOf(view, wrong?.sent), wrong?.error), { cookies });
}

async function decide(request: Request, env: Env, owner: Owner): Promise<Response> {
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return failed(request, 415, "This page takes its own form only");
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") === "deny") return leave(request, await denyConnect(env, owner, request, handle));
  if (form.get("decision") !== "allow") return failed(request, 400, "Choose Allow or Deny");
  const sent = read(form);
  try {
    return leave(request, await approveConnect(env, owner, request, handle, sent));
  } catch (error) {
    // The owner's own mistake, found before the handle was used: the same form again, with a new handle.
    if (error instanceof AppError && !error.code.startsWith("oauth_")) return ask(request, env, owner, { sent, error: error.message });
    throw error;
  }
}

/**
 * Cross-site requests: Access signs the browser in with a cookie, so a page elsewhere could make the
 * owner's browser post here with a valid token. The form must therefore say that it comes from this
 * origin (every browser does), and its handle works only with the __Host- cookie that opening the page
 * set in this browser, which a cross-site post does not carry either.
 */
export async function connectPage(request: Request, env: Env, owner: Owner): Promise<Response> {
  const { origin, search } = new URL(request.url);
  try {
    if (request.method === "POST") {
      if (request.headers.get("Origin") !== origin) return failed(request, 403, "Cross-site requests are not allowed");
      return await decide(request, env, owner);
    }
    if (request.method !== "GET") return respond(request, 405, "Method not allowed\n", "text/plain", { Allow: "GET, POST" });
    if (!search) {
      return html(request, 400, "Nothing to approve", "<p>This page opens when an app such as Claude asks to connect to Finch. Add Finch in the app to start.</p>");
    }
    return await ask(request, env, owner);
  } catch (error) {
    if (error instanceof AppError) return failed(request, error.status, error.message, (error.details as ConnectDecision | undefined)?.redirect_to);
    console.error("The approval page failed", error);
    return failed(request, 500, "Something went wrong");
  }
}
