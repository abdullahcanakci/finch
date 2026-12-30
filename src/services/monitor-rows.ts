import { type Actor, can, type Owner, type Permission, PERMISSIONS, require } from "../auth/actor";
import type { CheckError, CheckOutcome, HttpConfig } from "../checks/http";
import type { Env } from "../env";
import { notFound } from "../lib/util";
import { first } from "./db";
import { CERTIFICATE_DAYS } from "./rules";

/** Monitors as stored, and the few facts about a row that several services need. */
export type MonitorType = "http" | "callback" | "certificate";
export const MONITOR_TYPES: MonitorType[] = ["http", "callback", "certificate"];

/** What a certificate monitor stores in `config`. */
export interface CertificateConfig {
  host: string;
  /** Days before expiry at which to warn, most first; null: those of the alert rules. */
  warning_days: number[] | null;
}

export interface MonitorRow {
  id: string;
  project_id: string;
  type: MonitorType;
  name: string;
  config: string;
  interval_seconds: number | null;
  cron: string | null;
  grace_seconds: number | null;
  ingest_id: string | null;
  public_name: string | null;
  is_public: number;
  paused: number;
  deploying_until: string | null;
  /** Of a certificate monitor always "pending"; see `certificateOf`. */
  state: "pending" | "up" | "down" | "late";
  state_since: string | null;
  consecutive_failures: number;
  failures_from: string;
  next_check_at: string | null;
  last_checked_at: string | null;
  first_ping_at: string | null;
  last_result: string | null;
  certificate: string | null;
  certificate_expires_at: string | null;
  flapping_id: string | null;
  created_at: string;
  updated_at: string;
  /** The project's own deployment mode, joined in. */
  project_deploying_until: string | null;
  /** The certificate days of the alert rules, as JSON; null while they are the default. Joined in. */
  certificate_days: string | null;
}

/** A `MonitorRow` query, with more columns if need be. */
export const monitorSelect = (more = "") =>
  `SELECT m.*, p.deploying_until AS project_deploying_until, ${CERTIFICATE_DAYS} AS certificate_days${more} FROM monitors m JOIN projects p ON p.id = m.project_id`;
export const MONITOR_SELECT = monitorSelect();

/**
 * SQL, over `monitors m` joined to `projects p`: whether deployment mode, the monitor's own or its
 * project's, covered the moment bound to `at`. Ending it early sets the time it ended, so a check
 * that started before that is still covered.
 */
export const DEPLOYING = (at: string) => `MAX(COALESCE(m.deploying_until, ''), COALESCE(p.deploying_until, '')) > ${at}`;
export const NOT_DEPLOYING = (at: string) => `NOT (${DEPLOYING(at)})`;

export const httpConfig = (row: Pick<MonitorRow, "config">) => JSON.parse(row.config) as HttpConfig;
export const certificateConfig = (row: Pick<MonitorRow, "config">) => JSON.parse(row.config) as CertificateConfig;

/** `last_result`: the last HTTP check. */
export interface StoredResult {
  ok?: boolean;
  status?: number | null;
  error?: CheckError | null;
  duration_ms?: number;
  /** 1: failed in deployment mode, or since it ended without an incident or a pass to settle it. */
  unsettled?: 1;
}

export const storedResult = (row: Pick<MonitorRow, "last_result">): StoredResult =>
  row.last_result === null ? {} : (JSON.parse(row.last_result) as StoredResult);

export const resultJson = ({ ok, status, error, duration_ms }: CheckOutcome): string =>
  JSON.stringify({ ok, status, error, duration_ms } satisfies StoredResult);

/**
 * What an operation answers to an agent that may do it but not read the project: that it was done,
 * and nothing about the monitor.
 */
export interface Receipt {
  id: string;
  ok: true;
  /** For a new or rotated callback: the path that operation made. It comes with `manage`, not `read`. */
  ingest_path?: string;
}
export const receipt = (id: string): Receipt => ({ id, ok: true });

/** An operation's answer: the owner always sees the result, an agent the result or a receipt. */
export type Seen<A extends Actor, T> = A extends Owner ? T : T | Receipt;

/** One 404 for a thing that does not exist and for one in a project where the agent has no grant at all. */
export function notFoundUnlessGranted(actor: Actor, projectId: string | undefined, what: string): string {
  if (projectId === undefined || !PERMISSIONS.some((permission) => can(actor, projectId, permission))) throw notFound(what);
  return projectId;
}

/** The monitor, if the actor has this permission in its project. */
export async function findMonitor(env: Env, actor: Actor, id: string, permission: Permission): Promise<MonitorRow> {
  const row = await first<MonitorRow>(env.DB, `${MONITOR_SELECT} WHERE m.id = ?`, id);
  require(actor, notFoundUnlessGranted(actor, row?.project_id, "Monitor"), permission);
  return row!;
}
