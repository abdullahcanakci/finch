import { type Actor, requireOwner } from "../auth/actor";
import { CHANNELS, type Registry } from "../channels";
import type { Channel } from "../channels/channel";
import type { Env } from "../env";
import { flag, type Input, oneOf, onlyFields } from "../lib/input";
import { iso } from "../lib/time";
import { AppError, badRequest, conflict, newId, notFound } from "../lib/util";
import { all, first, run } from "./db";
import { attempt } from "./delivery";
import { clock, type Deps } from "./deps";

/*
 * Where alerts go. Channels are the owner's alone: their settings are the owner's addresses, and
 * whoever can add one can have every alert sent to them.
 */

export interface ChannelView {
  id: string;
  kind: string;
  /** What the kind needs to know, e.g. { to, from } for email. Never a secret. */
  config: Record<string, unknown>;
  enabled: boolean;
  /** Whether this Worker has what the kind needs. Without it, alerts to the channel are skipped. */
  available: boolean;
  /** The settings or bindings it lacks, by name. */
  missing: string[];
  last_sent_at: string | null;
  created_at: string;
}

/** A kind the owner can add. */
export interface ChannelKind {
  kind: string;
  available: boolean;
  missing: string[];
  /** There can be only one of it. */
  single: boolean;
}

export interface ChannelTest {
  sent: boolean;
  /** Why not; or, when it was sent, what those devices answered that did not take it. */
  error: string | null;
}

interface ChannelRow {
  id: string;
  kind: string;
  config: string;
  enabled: number;
  last_sent_at: string | null;
  created_at: string;
}

const registry = (deps: Deps): Registry => deps.channels ?? CHANNELS;

function toView(row: ChannelRow, env: Env, deps: Deps): ChannelView {
  const missing = registry(deps)[row.kind]?.missing(env) ?? ["support for this kind of channel"];
  return {
    id: row.id,
    kind: row.kind,
    config: JSON.parse(row.config) as Record<string, unknown>,
    enabled: row.enabled === 1,
    available: missing.length === 0,
    missing,
    last_sent_at: row.last_sent_at,
    created_at: row.created_at,
  };
}

function configInput(value: unknown): Input {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw badRequest("config is an object");
  return value as Input;
}

async function findChannel(env: Env, id: string, deps: Deps): Promise<{ row: ChannelRow; channel: Channel }> {
  const row = await first<ChannelRow>(env.DB, "SELECT * FROM channels WHERE id = ?", id);
  if (!row) throw notFound("Channel");
  const channel = registry(deps)[row.kind];
  if (!channel) throw conflict("This version of Finch does not know this kind of channel");
  return { row, channel };
}

/** Oldest first, with the kinds there are to add. */
export async function listChannels(env: Env, actor: Actor, deps: Deps = {}): Promise<{ channels: ChannelView[]; kinds: ChannelKind[] }> {
  requireOwner(actor);
  const rows = await all<ChannelRow>(env.DB, "SELECT * FROM channels ORDER BY created_at, rowid");
  const kinds = Object.entries(registry(deps)).map(([kind, channel]) => {
    const missing = channel.missing(env);
    return { kind, available: missing.length === 0, missing, single: channel.single === true };
  });
  return { channels: rows.map((row) => toView(row, env, deps)), kinds };
}

/** One can be added before the Worker has what it needs: it says it is not available until then. */
export async function createChannel(env: Env, actor: Actor, input: Input, deps: Deps = {}): Promise<ChannelView> {
  requireOwner(actor);
  onlyFields(input, ["kind", "config", "enabled"], "A channel");
  const kind = oneOf(input.kind, Object.keys(registry(deps)), "The kind");
  const channel = registry(deps)[kind]!;
  const config = JSON.stringify(channel.validate(configInput(input.config)));
  const enabled = input.enabled === undefined ? true : flag(input.enabled, "enabled");
  const row = await first<ChannelRow>(
    env.DB,
    `INSERT INTO channels (id, kind, config, enabled, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT (?6 AND EXISTS (SELECT 1 FROM channels WHERE kind = ?2)) RETURNING *`,
    newId(), kind, config, Number(enabled), iso(clock(deps)), Number(channel.single === true),
  );
  if (!row) throw conflict("There is already a channel of this kind, and it reaches everything a second one would");
  return toView(row, env, deps);
}

/**
 * Changes only what is given, within `config` too. Turned off, a channel gets nothing. What was waiting for
 * it is tried again at once after any change that leaves it on, if it is still news.
 */
export async function updateChannel(env: Env, actor: Actor, id: string, input: Input, deps: Deps = {}): Promise<ChannelView> {
  requireOwner(actor);
  onlyFields(input, ["config", "enabled"], "A channel's update");
  const { row, channel } = await findChannel(env, id, deps);
  const config =
    input.config === undefined ? row.config : JSON.stringify(channel.validate({ ...(JSON.parse(row.config) as Input), ...configInput(input.config) }));
  const enabled = input.enabled === undefined ? row.enabled : Number(flag(input.enabled, "enabled"));
  const updated = await first<ChannelRow>(env.DB, "UPDATE channels SET config = ?2, enabled = ?3 WHERE id = ?1 RETURNING *", id, config, enabled);
  if (!updated) throw notFound("Channel");
  if (updated.enabled) await run(env.DB, "UPDATE alert_log SET queued_until = NULL WHERE channel_id = ? AND status = 'pending'", id);
  return toView(updated, env, deps);
}

/** Its part of the alert log goes with it. Projects that chose it keep their other channels, and do not fall back to all. */
export async function deleteChannel(env: Env, actor: Actor, id: string): Promise<void> {
  requireOwner(actor);
  const { meta } = await run(env.DB, "DELETE FROM channels WHERE id = ?", id);
  if (!meta.changes) throw notFound("Channel");
}

/** Sends a test at once and waits for how it went, which is what the owner asked to see. Works on one that is turned off. */
export async function testChannel(env: Env, actor: Actor, id: string, deps: Deps = {}): Promise<ChannelTest> {
  requireOwner(actor);
  const { row, channel } = await findChannel(env, id, deps);
  const missing = channel.missing(env);
  if (missing.length) throw new AppError(409, "channel_unavailable", `This channel is not set up. Missing: ${missing.join(", ")}`);
  const outcome = await attempt(async (signal) => channel.test(JSON.parse(row.config), env, { fetcher: deps.fetcher, now: deps.now, signal }), deps);
  if (outcome.status !== "sent") return { sent: false, error: outcome.error };
  await run(env.DB, "UPDATE channels SET last_sent_at = ?2 WHERE id = ?1", id, iso(clock(deps)));
  return { sent: true, error: outcome.error ?? null };
}
