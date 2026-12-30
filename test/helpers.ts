import { env } from "cloudflare:workers";
import type { Actor, Grant, Owner, Permission } from "../src/auth/actor";
import { AppError, newId, now } from "../src/lib/util";

export { env, newId, now };

export const owner = (email = "owner@finch.example"): Owner => ({ kind: "owner", email });

/** An agent Actor built directly: per project, its permissions. */
export function agent(grants: Record<string, Permission[]> = {}, name = "test-agent"): Actor {
  const map = new Map<string, Grant>();
  for (const [projectId, permissions] of Object.entries(grants)) map.set(projectId, { permissions: new Set(permissions) });
  return { kind: "agent", agentId: crypto.randomUUID(), name, grants: map };
}

/** `fn` must throw an AppError, which is returned; anything else fails the test. */
export function appErrorSync(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("Expected an AppError, but the call succeeded");
}

/** Inserts a row as given, for schema tests and until there are services to create things. */
export async function insert(table: string, row: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(row);
  await env.DB.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .bind(...Object.values(row))
    .run();
}

/*
 * Storage is shared by the tests in one file (each file starts from a fresh database), so every row
 * gets its own ids and tests do not depend on each other. Each returns the new row's id.
 */

export async function insertProject(row: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  await insert("projects", { id, name: "Test project", slug: `project-${id}`, created_at: now(), ...row });
  return id;
}

/** An HTTP monitor checked every minute, unless `row` says otherwise. */
export async function insertMonitor(projectId: string, row: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  const schedule = row.type === undefined ? { type: "http", interval_seconds: 60 } : {};
  await insert("monitors", { id, project_id: projectId, name: "Test monitor", created_at: now(), updated_at: now(), ...schedule, ...row });
  return id;
}

/** The columns a callback monitor needs: every 15 minutes, 5 minutes of grace. */
export const callback = (row: Record<string, unknown> = {}) => ({
  type: "callback",
  ingest_id: newId(),
  interval_seconds: 900,
  grace_seconds: 300,
  ...row,
});

/** Awaits `promise` and returns the AppError it rejects with; fails if it resolves or throws something else. */
export async function appError(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("Expected an AppError, but the call succeeded");
}

/** The scheduler works on every monitor there is, so its tests start from none. */
export const wipe = () => env.DB.prepare("DELETE FROM projects").run();

/** A clock that moves only when told to. Starts at a round minute. */
export function fakeClock(start = "2027-03-01T12:00:00.000Z") {
  let time = Date.parse(start);
  return {
    now: () => time,
    iso: () => new Date(time).toISOString(),
    advance: (seconds: number) => void (time += seconds * 1000),
    set: (to: string) => void (time = Date.parse(to)),
  };
}

/** A fetch that answers what `respond` returns, and remembers the requests. Nothing reaches the network. */
export function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("ok")) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
  return { fetcher, calls };
}

export const count = async (table: string, where = "1", ...args: unknown[]): Promise<number> =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).bind(...args).first<{ n: number }>())!.n;

/** Every row of every table, to show that something changed nothing. */
export async function dump(): Promise<string> {
  const { results: tables } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all<{ name: string }>();
  const contents: [string, unknown[]][] = [];
  for (const { name } of tables) contents.push([name, (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results]);
  return JSON.stringify(contents);
}
