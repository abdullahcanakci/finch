import { describe, expect, it } from "vitest";
import { newId, now } from "../src/lib/util";
import { callback, env, insert, insertMonitor, insertProject } from "./helpers";

const UNIQUE = /UNIQUE constraint failed/;
const CHECK = /CHECK constraint failed/;

describe("migrations", () => {
  it("create every table", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        "projects",
        "monitors",
        "checks",
        "pings",
        "incidents",
        "incident_updates",
        "deployments",
        "pauses",
        "daily_rollups",
        "channels",
        "push_subscriptions",
        "alert_log",
        "settings",
        "agents",
        "agent_grants",
      ]),
    );
  });
});

describe("monitors", () => {
  it("rejects a duplicate ingest id, and lets many monitors have none", async () => {
    const project = await insertProject();
    const ingest_id = newId();
    await insertMonitor(project, callback({ ingest_id }));
    await expect(insertMonitor(project, callback({ ingest_id }))).rejects.toThrow(UNIQUE);
    await insertMonitor(project);
    await insertMonitor(project);
  });

  it("takes an interval or a cron expression for a callback, not both or neither, and needs a grace period", async () => {
    const project = await insertProject();
    await insertMonitor(project, callback());
    await insertMonitor(project, callback({ interval_seconds: null, cron: "0 2 * * 1-5" }));
    await expect(insertMonitor(project, callback({ cron: "0 2 * * 1-5" }))).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, callback({ interval_seconds: null }))).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, callback({ grace_seconds: null }))).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, callback({ ingest_id: null }))).rejects.toThrow(CHECK);
  });

  it("rejects an unknown type and fields of another type", async () => {
    const project = await insertProject();
    await insertMonitor(project, { type: "certificate" });
    await expect(insertMonitor(project, { type: "ping" })).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, { type: "http" })).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, { type: "certificate", interval_seconds: 60 })).rejects.toThrow(CHECK);
    await expect(insertMonitor(project, { ingest_id: newId() })).rejects.toThrow(CHECK);
  });

  it("finds due monitors through the partial index", async () => {
    const { results } = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT id FROM monitors WHERE paused = 0 AND next_check_at <= ?")
      .bind(now())
      .all<{ detail: string }>();
    expect(results.map((row) => row.detail).join()).toContain("monitors_due");
  });

  it("go with their project, and take their history with them", async () => {
    const project = await insertProject();
    const monitor = await insertMonitor(project);
    await insert("checks", { monitor_id: monitor, checked_at: now(), ok: 1 });
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project).run();
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM checks WHERE monitor_id = ?").bind(monitor).first<{ n: number }>();
    expect(left?.n).toBe(0);
    await expect(insertMonitor("no-such-project")).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });
});

describe("incidents", () => {
  it("allow one open incident per monitor, and any number of closed ones", async () => {
    const monitor = await insertMonitor(await insertProject());
    const incident = (closed_at: string | null) => insert("incidents", { id: newId(), monitor_id: monitor, opened_at: now(), closed_at, close_reason: closed_at && "recovered", cause: "HTTP 500" });
    await incident(now());
    await incident(now());
    await incident(null);
    await expect(incident(null)).rejects.toThrow(UNIQUE);
  });
});

describe("closing an incident", () => {
  it("needs a time and a reason together", async () => {
    const monitor = await insertMonitor(await insertProject());
    const incident = (row: Record<string, unknown>) => insert("incidents", { id: newId(), monitor_id: monitor, opened_at: now(), cause: "x", ...row });
    await expect(incident({ closed_at: now() })).rejects.toThrow(CHECK);
    await expect(incident({ close_reason: "recovered" })).rejects.toThrow(CHECK);
  });
});

describe("agents", () => {
  it("have a key or an OAuth client, as their kind says, and never both", async () => {
    const agent = (row: Record<string, unknown>) => insert("agents", { id: newId(), name: "x", created_at: now(), ...row });
    const key = { key_hash: newId(), key_hint: "abcd" };
    await agent({ kind: "headless", ...key });
    await agent({ kind: "oauth", oauth_client_id: "c" });
    await agent({ kind: "oauth", oauth_client_id: "c" });
    await expect(agent({ kind: "headless", ...key })).rejects.toThrow(UNIQUE);
    for (const row of [{ kind: "headless" }, { kind: "oauth" }, { kind: "oauth", oauth_client_id: "c", key_hash: newId(), key_hint: "abcd" }, { kind: "headless", key_hash: newId() }, { kind: "robot", oauth_client_id: "c" }]) {
      await expect(agent(row), JSON.stringify(row)).rejects.toThrow(CHECK);
    }
  });
});

describe("alert_log", () => {
  it("rejects the same alert twice, for an incident and for a certificate", async () => {
    const monitor = await insertMonitor(await insertProject());
    const [email, push] = [newId(), newId()];
    await insert("channels", { id: email, kind: "email", created_at: now() });
    await insert("channels", { id: push, kind: "webpush", created_at: now() });
    const alert = (row: Record<string, unknown>) =>
      insert("alert_log", { id: newId(), monitor_id: monitor, channel_id: email, created_at: now(), ...row });

    const down = { subject: newId(), event: "down", step: 0 };
    const certificate = { subject: "2027-01-31T00:00:00.000Z", event: "certificate", step: 14 };
    for (const row of [down, certificate]) {
      await alert(row);
      await expect(alert(row)).rejects.toThrow(UNIQUE);
      // Any other key column makes it another alert.
      await alert({ ...row, step: row.step + 1 });
      await alert({ ...row, channel_id: push });
      await alert({ ...row, event: "recovered" });
      await alert({ ...row, subject: newId() });
    }
    await expect(alert({ ...down, subject: null })).rejects.toThrow(/NOT NULL constraint failed/);
  });
});
