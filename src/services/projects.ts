import { type Actor, PERMISSIONS, type Permission, require, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { flag, type Input, oneOf, onlyFields, optionalText, text } from "../lib/input";
import { iso } from "../lib/time";
import { badRequest, conflict, newId, notFound } from "../lib/util";
import { all, first, run } from "./db";
import { clock, type Deps } from "./deps";

/** The first is the default. All stay clear of the status colours: red, amber and teal. */
export const PROJECT_COLORS = ["#2F8FE8", "#D9569E", "#5A32A3", "#1F3F8F", "#A78BFA", "#8C2F6B", "#7D8FA3"] as const;
export type ProjectColor = (typeof PROJECT_COLORS)[number];

export interface Project {
  id: string;
  name: string;
  /** Its status page is /status/<slug>. */
  slug: string;
  color: ProjectColor;
  /** Whether that page is public (services/status-page.ts). */
  status_public: boolean;
  /** The page's title; null means the project's name. */
  status_title: string | null;
  /** Plain text under the title of that page; null means none. Only the owner gets this field. */
  status_intro?: string | null;
  /** The end of the project's deployment mode; null when it is not in one. */
  deploying_until: string | null;
  created_at: string;
  /** The alert channels it uses; null means every one, those added later included. Only the owner gets this field. */
  channel_ids?: string[] | null;
  /** What the actor may do here. The owner has all of them. */
  permissions: Permission[];
}

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  color: ProjectColor;
  status_public: number;
  status_title: string | null;
  status_intro: string | null;
  deploying_until: string | null;
  created_at: string;
  channel_ids: string | null;
}

/** With only those of `channel_ids` that still exist. The stored list may name deleted ones. */
const PROJECT_SELECT = `SELECT p.id, p.name, p.slug, p.color, p.status_public, p.status_title, p.status_intro, p.deploying_until, p.created_at,
  CASE WHEN p.channel_ids IS NOT NULL THEN (SELECT json_group_array(c.id) FROM channels c WHERE c.id IN (SELECT value FROM json_each(p.channel_ids))) END AS channel_ids
  FROM projects p`;

const toProject = (row: ProjectRow, actor: Actor, at: string): Project => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  color: row.color,
  status_public: row.status_public === 1,
  status_title: row.status_title,
  deploying_until: row.deploying_until !== null && row.deploying_until > at ? row.deploying_until : null,
  created_at: row.created_at,
  ...(actor.kind === "owner" ? { status_intro: row.status_intro, channel_ids: row.channel_ids === null ? null : (JSON.parse(row.channel_ids) as string[]) } : {}),
  permissions: actor.kind === "owner" ? [...PERMISSIONS] : PERMISSIONS.filter((permission) => actor.grants.get(row.id)?.permissions.has(permission)),
});

const DEFAULT_PROJECT = { name: "Default", slug: "default" };

/**
 * The project a monitor lands in when none is named: the oldest one. When there is no project at all
 * it is created, in one statement, so two first requests at once still make one.
 */
export async function defaultProjectId(env: Env, deps: Deps = {}): Promise<string> {
  await run(
    env.DB,
    "INSERT INTO projects (id, name, slug, color, created_at) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM projects)",
    newId(), DEFAULT_PROJECT.name, DEFAULT_PROJECT.slug, PROJECT_COLORS[0], iso(clock(deps)),
  );
  return (await first<{ id: string }>(env.DB, "SELECT id FROM projects ORDER BY created_at, rowid LIMIT 1"))!.id;
}

/** By name. The owner sees every project (and always at least the default one), an agent those it has a grant in. */
export async function listProjects(env: Env, actor: Actor, deps: Deps = {}): Promise<Project[]> {
  const at = iso(clock(deps));
  if (actor.kind === "owner") {
    const query = `${PROJECT_SELECT} ORDER BY p.name COLLATE NOCASE, p.id`;
    let rows = await all<ProjectRow>(env.DB, query);
    if (!rows.length) {
      await defaultProjectId(env, deps);
      rows = await all<ProjectRow>(env.DB, query);
    }
    return rows.map((row) => toProject(row, actor, at));
  }
  const granted = [...actor.grants].filter(([, grant]) => grant.permissions.size > 0).map(([id]) => id);
  const rows = await all<ProjectRow>(
    env.DB,
    `${PROJECT_SELECT} WHERE p.id IN (SELECT value FROM json_each(?)) ORDER BY p.name COLLATE NOCASE, p.id`,
    JSON.stringify(granted),
  );
  return rows.map((row) => toProject(row, actor, at));
}

/** An agent gets the same 404 for a project that does not exist and for one it has no grant in. */
export async function getProject(env: Env, actor: Actor, id: string, deps: Deps = {}): Promise<Project> {
  const row = await first<ProjectRow>(env.DB, `${PROJECT_SELECT} WHERE p.id = ?`, id);
  if (!row || (actor.kind === "agent" && !actor.grants.get(id)?.permissions.size)) throw notFound("Project");
  return toProject(row, actor, iso(clock(deps)));
}

/**
 * The project somebody names by its id or its slug. A slug can look like an id, so an id wins. As
 * `getProject`, one answer for a project that does not exist and one the agent has no grant in.
 */
export async function resolveProject(env: Env, actor: Actor, idOrSlug: unknown, deps: Deps = {}): Promise<Project> {
  const given = text(idOrSlug, "The project", 100);
  const found = await first<{ id: string }>(env.DB, "SELECT id FROM projects WHERE id = ?1 OR slug = ?2 ORDER BY id = ?1 DESC LIMIT 1", given, given.toLowerCase());
  return getProject(env, actor, found?.id ?? given, deps);
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLUG_MAX = 60;

function slugField(value: unknown): string {
  const slug = text(value, "The slug", SLUG_MAX).toLowerCase();
  if (!SLUG.test(slug)) throw badRequest("A slug is lower-case letters, digits and single hyphens, e.g. my-project");
  return slug;
}

/** "Café & Söhne" becomes "cafe-sohne". A name with nothing usable in it becomes "project". */
export const slugFrom = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_MAX - 5)
    .replace(/^-+|-+$/g, "") || "project";

const slugTaken = () => conflict("Another project uses this slug");
const isUnique = (error: unknown) => error instanceof Error && error.message.includes("UNIQUE constraint failed");

export const STATUS_TITLE_MAX = 120;
export const STATUS_INTRO_MAX = 500;

const FIELDS = ["name", "slug", "color", "status_public", "status_title", "status_intro", "channel_ids"];

/** null for every channel, or a list of ones that exist; an empty list means no alerts. */
async function channelsField(env: Env, value: unknown): Promise<string | null> {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 100 || value.some((id) => typeof id !== "string")) throw badRequest("channel_ids is a list of channel ids, or null for every channel");
  const ids = JSON.stringify([...new Set(value as string[])]);
  const unknown = await first(env.DB, "SELECT value FROM json_each(?) WHERE value NOT IN (SELECT id FROM channels) LIMIT 1", ids);
  if (unknown) throw badRequest("channel_ids names a channel that does not exist");
  return ids;
}

/** Projects are the owner's to arrange; agents are granted into them. Without a slug, one is made from the name. */
export async function createProject(env: Env, actor: Actor, input: Input, deps: Deps = {}): Promise<Project> {
  requireOwner(actor);
  onlyFields(input, FIELDS, "A project");
  const name = text(input.name, "The name", 80);
  const color = input.color === undefined ? PROJECT_COLORS[0] : oneOf(input.color, PROJECT_COLORS, "The colour");
  const statusPublic = input.status_public === undefined ? false : flag(input.status_public, "status_public");
  const statusTitle = optionalText(input.status_title, "The status page title", STATUS_TITLE_MAX);
  const statusIntro = optionalText(input.status_intro, "The status page intro", STATUS_INTRO_MAX);
  const given = input.slug === undefined || input.slug === null || input.slug === "" ? null : slugField(input.slug);
  const channelIds = await channelsField(env, input.channel_ids);
  const id = newId();
  // A derived slug that is taken gets a number. The unique index decides, so a race only costs a retry.
  for (let attempt = 1; ; attempt++) {
    const slug = given ?? (attempt === 1 ? slugFrom(name) : `${slugFrom(name)}-${attempt}`);
    try {
      await run(
        env.DB,
        "INSERT INTO projects (id, name, slug, color, status_public, status_title, status_intro, channel_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, name, slug, color, Number(statusPublic), statusTitle, statusIntro, channelIds, iso(clock(deps)),
      );
      return getProject(env, actor, id, deps);
    } catch (error) {
      if (!isUnique(error)) throw error;
      if (given !== null || attempt === 50) throw slugTaken();
    }
  }
}

/** Changes only the fields given. A new name leaves the slug, which is in links people already have. */
export async function updateProject(env: Env, actor: Actor, id: string, input: Input, deps: Deps = {}): Promise<Project> {
  requireOwner(actor);
  onlyFields(input, FIELDS, "A project");
  const project = await getProject(env, actor, id, deps);
  const name = input.name === undefined ? project.name : text(input.name, "The name", 80);
  const slug = input.slug === undefined ? project.slug : slugField(input.slug);
  const color = input.color === undefined ? project.color : oneOf(input.color, PROJECT_COLORS, "The colour");
  const statusPublic = input.status_public === undefined ? project.status_public : flag(input.status_public, "status_public");
  const statusTitle = input.status_title === undefined ? project.status_title : optionalText(input.status_title, "The status page title", STATUS_TITLE_MAX);
  const statusIntro = input.status_intro === undefined ? (project.status_intro ?? null) : optionalText(input.status_intro, "The status page intro", STATUS_INTRO_MAX);
  const channelIds = await channelsField(env, input.channel_ids);
  try {
    await run(
      env.DB,
      `UPDATE projects SET name = ?1, slug = ?2, color = ?3, status_public = ?4, status_title = ?5,
         channel_ids = CASE WHEN ?6 THEN ?7 ELSE channel_ids END, status_intro = ?9 WHERE id = ?8`,
      name, slug, color, Number(statusPublic), statusTitle, Number(input.channel_ids !== undefined), channelIds, id, statusIntro,
    );
  } catch (error) {
    throw isUnique(error) ? slugTaken() : error;
  }
  return getProject(env, actor, id, deps);
}

/**
 * Refused while the project has monitors: deleting them would also delete their history and make
 * their ingest URLs dead, which is too much to happen as a side effect. The last project is refused too,
 * because there is always a default one. Deleting the default of several makes the next oldest the default
 * (`defaultProjectId`). Both are part of the statement, so two deletions at once cannot take the last two.
 */
export async function deleteProject(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  await getProject(env, actor, id);
  const { meta } = await run(
    env.DB,
    `DELETE FROM projects WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM monitors WHERE project_id = ?1)
       AND EXISTS (SELECT 1 FROM projects WHERE id <> ?1)`,
    id,
  );
  if (meta.changes) return;
  if (await first(env.DB, "SELECT 1 FROM monitors WHERE project_id = ? LIMIT 1", id)) throw conflict("This project still has monitors. Move or delete them first");
  throw conflict("This is the only project, and there is always one. Rename it, or create another one first");
}

/** Checks the permission in a project that must exist. For an agent both failures are the same refusal. */
export async function requireInProject(env: Env, actor: Actor, id: string, permission: Permission): Promise<void> {
  require(actor, id, permission);
  if (!(await first(env.DB, "SELECT 1 FROM projects WHERE id = ?", id))) throw notFound("Project");
}
