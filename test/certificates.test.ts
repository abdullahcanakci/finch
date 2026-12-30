import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkCertificate } from "../src/checks/certificate";
import { checkCertificates } from "../src/services/certificates";
import { runDaily } from "../src/services/daily";
import { createMonitor, getMonitor, listMonitors, updateMonitor } from "../src/services/monitors";
import { checkNow, pauseMonitor, startMonitorDeployment } from "../src/services/operate";
import { updateAlertRules } from "../src/services/rules";
import { runDueChecks } from "../src/services/checks";
import { utcText } from "../src/lib/time";
import { alertWorld, insertChannel, log, wipeAlerts } from "./alert-helpers";
import { appError, count, env, fakeFetch, insertProject, owner } from "./helpers";
import { fakeServer, recorded } from "./tls-helpers";

const { rsa, ecdsa } = recorded;
const DAY = 86_400_000;
const refuse = () => { throw new Error("proxy request failed, cannot connect to the specified address"); };
const cloudflare = (status = 200) => fakeFetch(() => new Response(null, { status, headers: { Server: "cloudflare", "CF-Ray": "0-XXX" } })).fetcher;
const nothing = fakeFetch(() => { throw new TypeError("Network connection lost."); }).fetcher;
const target = { host: "www.site.example", port: 443 };

describe("reading a certificate", () => {
  it("gives the expiry, the issuer and the names", async () => {
    const server = fakeServer([rsa.bytes]);
    const { fetcher, calls } = fakeFetch();
    expect(await checkCertificate({ host: "www.site.example", port: 8443 }, { open: server.open, fetcher })).toEqual({
      state: "read", starts_at: rsa.info.notBefore, expires_at: rsa.info.notAfter, issuer: rsa.info.issuer.commonName ?? rsa.info.issuer.organization, names: rsa.info.names,
    });
    expect(server.opened).toEqual([{ hostname: "www.site.example", port: 8443 }]);
    expect(calls).toEqual([]);
  });

  it("is cloudflare only when the socket cannot connect and Cloudflare answers for the host", async () => {
    const { fetcher, calls } = fakeFetch(() => new Response(null, { status: 403, headers: { Server: "Cloudflare", "CF-Ray": "0-XXX" } }));
    expect(await checkCertificate(target, { open: refuse, fetcher })).toEqual({ state: "cloudflare" });
    expect(calls).toMatchObject([{ url: "https://www.site.example/", init: { method: "HEAD", redirect: "manual" } }]);
  });

  it("needs both of Cloudflare's headers, and never asks about an address", async () => {
    const failed = { state: "unreadable", reason: "connect_failed" };
    const named = fakeFetch(() => new Response(null, { headers: { Server: "cloudflare" } }));
    expect(await checkCertificate(target, { open: refuse, fetcher: named.fetcher })).toEqual(failed);
    expect(await checkCertificate({ host: "203.0.113.7", port: 443 }, { open: refuse, fetcher: cloudflare(403) })).toEqual(failed);
  });

  it("a connect failure alone is unreadable, not cloudflare", async () => {
    const failed = { state: "unreadable", reason: "connect_failed" };
    expect(await checkCertificate(target, { open: refuse, fetcher: nothing })).toEqual(failed);
    expect(await checkCertificate(target, { open: refuse, fetcher: fakeFetch(() => new Response(null, { headers: { Server: "nginx" } })).fetcher })).toEqual(failed);
    // A Worker's fetch gets these from Cloudflare itself when any host is dead.
    for (const status of [520, 521, 523, 530]) expect(await checkCertificate(target, { open: refuse, fetcher: cloudflare(status) })).toEqual(failed);
    const never = (() => new Promise(() => {})) as unknown as typeof fetch;
    expect(await checkCertificate(target, { open: refuse, fetcher: never, timeoutMs: 20 })).toEqual(failed);
  });

  it("any other failure is unreadable with its reason, whoever serves the site", async () => {
    const read = (open: Parameters<typeof checkCertificate>[1]) => checkCertificate(target, { fetcher: cloudflare(), timeoutMs: 20, ...open });
    expect(await read({ open: fakeServer([recorded.tls13Only]).open })).toEqual({ state: "unreadable", reason: "tls13_only" });
    expect(await read({ open: fakeServer([]).open })).toEqual({ state: "unreadable", reason: "timeout" });
    expect(await read({ open: fakeServer([new TextEncoder().encode("HTTP/1.1 400 Bad Request\r\n\r\n")]).open })).toEqual({ state: "unreadable", reason: "not_tls" });
  });
});

describe("certificate monitors", () => {
  let project: string;
  beforeEach(async () => {
    await wipeAlerts();
    project = await insertProject({ name: "Shop" });
    await insertChannel("email");
    await insertChannel("webpush");
  });

  /** `days` and a bit before the recorded RSA certificate expires. */
  const world = (days: number) => {
    const w = alertWorld(new Date(Date.parse(rsa.info.notAfter) - days * DAY - 3_600_000).toISOString());
    w.deps.openSocket = fakeServer([rsa.bytes]).open;
    return w;
  };
  type World = ReturnType<typeof world>;
  const cert = async (w: World, fields: Record<string, unknown> = {}) =>
    (await createMonitor(env, owner(), { type: "certificate", name: "Cert", host: "www.site.example", project_id: project, ...fields }, w.clock)).id;
  const see = async (w: World, id: string) => {
    const { state, certificate, state_since, last_checked_at } = await getMonitor(env, owner(), id, w.clock);
    return { state, certificate, state_since, last_checked_at };
  };
  const daily = (w: World) => runDaily(w.env, w.deps);
  const days = async (w: World, n: number) => {
    for (let i = 0; i < n; i++) {
      w.clock.advance(86_400 - 60);
      await daily(w);
      await w.minute();
    }
  };

  it("are read by the daily job, and the reading is stored", async () => {
    const w = world(40);
    const id = await cert(w);
    expect(await see(w, id)).toEqual({ state: "not_checked", certificate: null, state_since: null, last_checked_at: null });
    await daily(w);
    expect(await see(w, id)).toEqual({
      state: "up", state_since: null, last_checked_at: w.clock.iso(),
      certificate: { state: "valid", checked_at: w.clock.iso(), read_at: w.clock.iso(), starts_at: rsa.info.notBefore, expires_at: rsa.info.notAfter, issuer: rsa.info.issuer.commonName ?? rsa.info.issuer.organization, names: rsa.info.names, reason: null },
    });
  });

  it("alert once at each step, on every channel, then when it has expired, and never again", async () => {
    const w = world(16);
    const id = await cert(w);
    await daily(w);
    await w.minute();
    expect(w.sent).toEqual([]);
    const seen: Record<number, string[]> = {};
    for (let day = 15; day >= -3; day--) {
      await days(w, 1);
      const sent = w.take();
      if (sent.length) seen[day] = sent;
    }
    const both = ["email certificate", "webpush certificate"];
    // Each day ends an hour before the step's moment, so a step shows on the day after.
    expect(seen).toEqual({ 13: both, 6: both, 0: both, [-1]: ["email expired", "webpush expired"] });
    expect((await log()).map((row) => [row.subject, row.step])).toEqual([14, 14, 7, 7, 1, 1, 0, 0].map((step) => [rsa.info.notAfter, step]));
    expect((await see(w, id)).state).toBe("expired");
  });

  it("first seen late, alert once, for the step they have reached", async () => {
    const w = world(5);
    const id = await cert(w);
    await daily(w);
    await w.minute(3);
    expect(w.sent[0]!.alert).toMatchObject({
      event: "certificate", title: "Certificate expires in 5 days: Cert", since: rsa.info.notAfter, path: `/admin/monitors/${id}`, urgent: false,
    });
    expect(w.sent[0]!.alert.body).toMatch(/^The certificate of www\.site\.example \(Shop\), issued by .+, expires on .+ UTC\. Finch last read it on .+ UTC\.$/);
    expect(w.take()).toEqual(["email certificate", "webpush certificate"]);
    expect(new Set((await log()).map((row) => row.step))).toEqual(new Set([7]));
    expect((await see(w, id)).state).toBe("expiring");
    // Changed days do not repeat what a closer step has already said.
    await updateAlertRules(env, owner(), { certificate_days: [20, 10] });
    await w.minute(3);
    expect(w.sent).toEqual([]);
    expect(await count("alert_log")).toBe(2);
  });

  it("already expired, say so once", async () => {
    const w = world(-2);
    const id = await cert(w);
    await daily(w);
    await w.minute(3);
    expect(w.sent[0]!.alert).toMatchObject({ event: "expired", title: "Certificate expired: Cert", urgent: true });
    expect(w.take()).toEqual(["email expired", "webpush expired"]);
    expect((await see(w, id)).state).toBe("expired");
  });

  it("start over when the certificate is renewed", async () => {
    // Both recordings, whichever expires first.
    const [old, renewed] = [rsa, ecdsa].sort((a, b) => (a.info.notAfter < b.info.notAfter ? -1 : 1)) as [typeof rsa, typeof rsa];
    const w = world(5);
    w.clock.set(new Date(Date.parse(old.info.notAfter) - 2 * DAY).toISOString());
    w.deps.openSocket = fakeServer([old.bytes]).open;
    const id = await cert(w);
    await daily(w);
    await w.minute();
    expect(w.take()).toHaveLength(2);
    // Renewed: the same step of the new certificate alerts when it comes.
    const later = new Date(Date.parse(old.info.notAfter) + 90 * DAY).toISOString();
    await env.DB.prepare("UPDATE monitors SET certificate_expires_at = ? WHERE id = ?").bind(later, id).run();
    w.deps.openSocket = refuse; // Not read again, so this stays what is known.
    w.deps.fetcher = nothing;
    await w.minute();
    expect(w.take()).toEqual([]);
    w.clock.set(new Date(Date.parse(later) - 6 * DAY).toISOString());
    await w.minute();
    expect(w.take()).toHaveLength(2);
    expect((await log()).map((row) => [row.subject, row.step])).toEqual([[old.info.notAfter, 7], [old.info.notAfter, 7], [later, 7], [later, 7]]);
    // And a reading of another certificate replaces what was known.
    w.deps.openSocket = fakeServer([renewed.bytes]).open;
    await daily(w);
    expect((await see(w, id)).certificate).toMatchObject({ expires_at: renewed.info.notAfter, names: renewed.info.names });
  });

  it("do not send a warning still waiting when the certificate was renewed", async () => {
    const w = world(5);
    const id = await cert(w);
    await daily(w);
    w.answers = { email: () => ({ status: "retry", error: "Busy" }), webpush: () => ({ status: "retry", error: "Busy" }) };
    await w.minute();
    await env.DB.prepare("UPDATE monitors SET certificate_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();
    w.answers = {};
    await w.minute(2);
    expect(w.sent).toEqual([]);
    expect(await count("alert_log", "status = 'skipped' AND error = 'The certificate was replaced'")).toBe(2);
  });

  it("on Cloudflare are a quiet, healthy state without an expiry, and never alert", async () => {
    const w = world(5);
    const id = await cert(w);
    await daily(w); // Read before it moved to Cloudflare.
    w.deps.openSocket = refuse;
    w.deps.fetcher = cloudflare();
    await daily(w);
    w.clock.advance(86_400);
    await daily(w);
    expect(await see(w, id)).toMatchObject({ state: "cloudflare", certificate: { state: "cloudflare", expires_at: null, issuer: null, names: [], reason: null } });
    await w.minute(5);
    await days(w, 20);
    expect(w.sent).toEqual([]);
    expect(await count("alert_log")).toBe(0);
  });

  it("that cannot be read alert nothing by that, and go on warning about the expiry known from before", async () => {
    const w = world(16);
    const [known, unknown] = [await cert(w), await cert(w, { host: "tls13.site.example" })];
    const tls13 = fakeServer([recorded.tls13Only]).open;
    const readable = w.deps.openSocket!;
    w.deps.openSocket = (address) => (address.hostname === "tls13.site.example" ? tls13 : readable)(address);
    await daily(w);
    w.deps.openSocket = tls13;
    await days(w, 1);
    expect(await see(w, unknown)).toMatchObject({ state: "unreadable", certificate: { reason: "tls13_only", expires_at: null } });
    expect(await see(w, known)).toMatchObject({ state: "unreadable", certificate: { reason: "tls13_only", expires_at: rsa.info.notAfter, names: rsa.info.names } });
    expect(w.sent).toEqual([]);
    await days(w, 3);
    expect(w.sent.map(({ alert }) => alert.path)).toEqual([`/admin/monitors/${known}`, `/admin/monitors/${known}`]);
    expect(w.sent[0]!.alert.body).toContain("It could not read it the last time it tried, so it may have been renewed since.");
  });

  it("warn at their own days when they have some, else at those of the rules", async () => {
    const w = world(20);
    const own = await cert(w, { warning_days: [30] });
    const ruled = await cert(w);
    await daily(w);
    expect([(await see(w, own)).state, (await see(w, ruled)).state]).toEqual(["expiring", "up"]);
    await w.minute();
    expect(w.sent.map(({ alert }) => alert.path)).toEqual([`/admin/monitors/${own}`, `/admin/monitors/${own}`]);
    await updateAlertRules(env, owner(), { certificate_days: [25, 2] });
    expect((await listMonitors(env, owner(), { state: "expiring" }, w.clock)).map((monitor) => monitor.id).sort()).toEqual([own, ruled].sort());
    await w.minute();
    expect(await count("alert_log", "monitor_id = ? AND step = 25", ruled)).toBe(2);
    expect(await updateMonitor(env, owner(), own, { warning_days: null }, w.clock)).toMatchObject({ warning_days: null, state: "expiring" });
  });

  it("are not read or warned about while paused, and only read in deployment mode", async () => {
    const w = world(5);
    const id = await cert(w);
    await startMonitorDeployment(env, owner(), id, 10, w.clock);
    await daily(w);
    await w.minute(5);
    expect((await see(w, id)).certificate).toMatchObject({ expires_at: rsa.info.notAfter });
    expect(w.sent).toEqual([]);
    await w.minute(6);
    expect(w.take()).toHaveLength(2);
    await pauseMonitor(env, owner(), id, w.clock);
    const checked = (await see(w, id)).last_checked_at;
    await days(w, 5);
    expect(await see(w, id)).toMatchObject({ state: "paused", last_checked_at: checked });
    expect(w.sent).toEqual([]);
  });

  it("can be checked now", async () => {
    const w = world(5);
    const id = await cert(w);
    const { monitor, check } = await checkNow(w.env, owner(), id, w.deps);
    expect(check).toBeNull();
    expect(monitor).toMatchObject({ state: "expiring", certificate: { expires_at: rsa.info.notAfter } });
    await pauseMonitor(env, owner(), id, w.clock);
    expect((await appError(checkNow(w.env, owner(), id, w.deps))).status).toBe(409);
  });

  it("also watch the host of an HTTP monitor that asks for it, whose checks leave the reading alone", async () => {
    const w = world(5);
    const http = { type: "http", name: "Site", url: "https://www.site.example:8443/health", project_id: project };
    const watched = (await createMonitor(env, owner(), { ...http, watch_certificate: true }, w.clock)).id;
    const plain = (await createMonitor(env, owner(), http, w.clock)).id;
    const server = fakeServer([rsa.bytes]);
    w.deps.openSocket = server.open;
    await daily(w);
    expect(server.opened).toEqual([{ hostname: "www.site.example", port: 8443 }]);
    await w.minute(3);
    expect(w.take()).toEqual(["email certificate", "webpush certificate"]);
    expect(await getMonitor(env, owner(), watched, w.clock)).toMatchObject({ state: "up", certificate: { state: "expiring", names: rsa.info.names }, last_result: { ok: true } });
    expect(await getMonitor(env, owner(), plain, w.clock)).toMatchObject({ state: "up", certificate: null });

    w.clock.advance(60);
    const { monitor, check } = await checkNow(w.env, owner(), watched, w.deps);
    expect(check).toMatchObject({ ok: true });
    expect(monitor.certificate).toMatchObject({ checked_at: w.clock.iso() });
    // Another path is the same certificate; another host, or watching no longer, is not.
    expect((await updateMonitor(env, owner(), watched, { url: "https://www.site.example:8443/other" }, w.clock)).certificate).not.toBeNull();
    expect((await updateMonitor(env, owner(), watched, { url: "https://www.site.example/other" }, w.clock)).certificate).toBeNull();
    await daily(w);
    expect((await updateMonitor(env, owner(), watched, { watch_certificate: false }, w.clock)).certificate).toBeNull();
    await w.minute(3);
    expect(w.sent).toEqual([]);
  });

  it("do not take a reading of a host they no longer watch", async () => {
    const w = world(5);
    const [moved, other] = [await cert(w), await cert(w, { host: "other.site.example" })];
    const { open } = fakeServer([rsa.bytes]);
    w.deps.openSocket = (address) => {
      const socket = open(address);
      if (address.hostname !== "www.site.example") return socket;
      return { ...socket, opened: updateMonitor(env, owner(), moved, { host: "new.site.example" }, w.clock) };
    };
    await checkCertificates(w.env, w.deps);
    expect((await see(w, moved)).state).toBe("not_checked");
    expect((await see(w, other)).state).toBe("expiring");
  });

  it("one that cannot be stored does not stop the rest, nor do the roll-ups", async () => {
    const w = world(5);
    const ids = [await cert(w), await cert(w), await cert(w)];
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = env.DB.prepare.bind(env.DB);
    let failures = 0;
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.includes("SET certificate = ?2") && failures++ === 0) throw new Error("D1 is down");
      if (sql.includes("daily_rollups WHERE day >=")) throw new Error("no roll-ups today");
      return real(sql);
    });
    await expect(daily(w)).rejects.toThrow("no roll-ups today");
    prepare.mockRestore();
    expect(quiet).toHaveBeenCalledOnce();
    quiet.mockRestore();
    const states = await Promise.all(ids.map(async (id) => (await see(w, id)).state));
    expect(states.sort()).toEqual(["expiring", "expiring", "not_checked"]);
  });

  /** Stores a reading as if it had just been made. */
  const known = (id: string, w: World, expires: string, more: Record<string, unknown> = {}) =>
    env.DB.prepare("UPDATE monitors SET certificate = ?, certificate_expires_at = ? WHERE id = ?")
      .bind(JSON.stringify({ state: "read", checked_at: w.clock.iso(), read_at: w.clock.iso(), issuer: "CA", names: [], ...more }), expires, id).run();
  const inDays = (w: World, n: number) => new Date(w.clock.now() + n * DAY).toISOString();

  it("one sign of Cloudflare does not end the warnings about a known expiry; signs that last do", async () => {
    const w = world(1.5);
    const id = await cert(w);
    await daily(w);
    await w.minute();
    expect(w.take()).toHaveLength(2);
    w.deps.openSocket = refuse;
    w.deps.fetcher = cloudflare();
    await daily(w);
    expect(await see(w, id)).toMatchObject({ state: "unreadable", certificate: { expires_at: rsa.info.notAfter, starts_at: rsa.info.notBefore } });
    // Asking again at once is not a second opinion.
    await daily(w);
    expect((await see(w, id)).certificate).toMatchObject({ expires_at: rsa.info.notAfter });
    // It was a moment's trouble: read again, and another sign later starts from the beginning.
    w.clock.advance(3600);
    w.deps.openSocket = fakeServer([rsa.bytes]).open;
    await daily(w);
    w.clock.advance(10 * 3600);
    w.deps.openSocket = refuse;
    await daily(w);
    expect((await see(w, id)).certificate).toMatchObject({ expires_at: rsa.info.notAfter });
    w.clock.advance(3 * 3600);
    await w.minute(2);
    expect(w.take()).toEqual(["email certificate", "webpush certificate"]);
    w.clock.advance(12 * 3600);
    await daily(w);
    expect(await see(w, id)).toMatchObject({ state: "cloudflare", certificate: { expires_at: null } });
  });

  it("Cloudflare is believed at once for a host that was never read", async () => {
    const w = world(5);
    const id = await cert(w);
    w.deps.openSocket = refuse;
    w.deps.fetcher = cloudflare();
    await daily(w);
    expect((await see(w, id)).state).toBe("cloudflare");
  });

  it("take a host name only, not an address", async () => {
    const w = world(5);
    const status = async (input: Record<string, unknown>) => (await appError(createMonitor(env, owner(), { name: "x", project_id: project, ...input }, w.clock))).status;
    expect(await status({ type: "certificate", host: "203.0.113.7" })).toBe(400);
    for (const url of ["https://203.0.113.7/", "https://[2001:db8::1]/", "https://3405803783/"]) expect(await status({ type: "http", url, watch_certificate: true }), url).toBe(400);
    const id = (await createMonitor(env, owner(), { type: "http", name: "x", project_id: project, url: "https://203.0.113.7/" }, w.clock)).id;
    expect((await appError(updateMonitor(env, owner(), id, { watch_certificate: true }, w.clock))).status).toBe(400);
  });

  it("are read again before a warning, if the reading is old: one renewed since is not warned about", async () => {
    const [old, renewed] = [rsa, recorded.generalizedTime];
    const w = world(5);
    w.clock.set(new Date(Date.parse(old.info.notAfter) - 7 * DAY - 3 * 3_600_000).toISOString());
    w.deps.openSocket = fakeServer([old.bytes]).open;
    const id = await cert(w, { warning_days: [7] });
    await daily(w);
    w.deps.openSocket = fakeServer([renewed.bytes]).open;
    w.clock.advance(3 * 3600);
    await w.minute(2);
    expect(w.sent).toEqual([]);
    expect(await count("alert_log", "status = 'skipped' AND error = 'The certificate was replaced'")).toBe(2);
    expect((await see(w, id)).certificate).toMatchObject({ expires_at: renewed.info.notAfter });
  });

  it("are not read again when the reading is fresh, and the alert says when it was made", async () => {
    const w = world(5);
    await cert(w);
    const server = fakeServer([rsa.bytes]);
    w.deps.openSocket = server.open;
    await daily(w);
    const read = utcText(w.clock.iso());
    await w.minute(3);
    expect(server.opened).toHaveLength(1);
    expect(w.sent[0]!.alert.body).toContain(`Finch last read it on ${read}.`);
  });

  it("do not warn at steps longer than half the certificate's lifetime", async () => {
    const w = world(5);
    const id = await cert(w);
    // Lives a week, and is renewed every three days.
    const lives = (from: number) => ({ starts_at: inDays(w, from) });
    await known(id, w, inDays(w, 6.6), lives(-0.4));
    await w.minute(3);
    expect(w.sent).toEqual([]);
    expect((await see(w, id)).state).toBe("up");
    // Not renewed this time: the last day still counts.
    await known(id, w, inDays(w, 0.9), lives(-6.1));
    await w.minute(1);
    expect(w.take()).toEqual(["email certificate", "webpush certificate"]);
    expect((await log()).map((row) => row.step)).toEqual([1, 1]);
    expect((await see(w, id)).state).toBe("expiring");
  });

  it("warn from the very moment a step is reached", async () => {
    const w = world(5);
    const id = await cert(w);
    await known(id, w, new Date(w.clock.now() + 60_000 + 7 * DAY).toISOString());
    await updateAlertRules(env, owner(), { certificate_days: [7] });
    await runDueChecks(w.env, w.deps);
    expect(await count("alert_log")).toBe(0);
    await w.minute();
    expect(w.take()).toEqual(["email certificate", "webpush certificate"]);
  });

  it("a warning outlives an outage of its channel, and a closer step or the expiry takes its place", async () => {
    const w = world(0.8);
    await cert(w);
    await daily(w);
    w.answers.email = () => ({ status: "retry", error: "Busy" });
    await w.minute(30);
    expect(w.take()).toEqual(["webpush certificate"]);
    delete w.answers.email;
    await w.minute(60);
    expect(w.take()).toEqual(["email certificate"]);
  });

  it("the last word is that it has expired, also for a channel that missed the warning", async () => {
    const w = world(0.8);
    await cert(w);
    await daily(w);
    w.answers.email = () => ({ status: "later", error: "The daily limit" });
    await w.minute(5);
    w.clock.advance(86_400);
    await w.minute();
    delete w.answers.email;
    await w.minute(61);
    expect(w.take()).toEqual(["email expired", "webpush certificate", "webpush expired"]);
    expect(await count("alert_log", "event = 'certificate' AND status = 'skipped'")).toBe(1);
  });

  it("the news of an expiry waits for the end of a deployment or a pause", async () => {
    const w = world(0);
    const id = await cert(w, { warning_days: [1] });
    await known(id, w, new Date(w.clock.now() + 30_000).toISOString(), { starts_at: inDays(w, -90) });
    await startMonitorDeployment(env, owner(), id, 10, w.clock);
    await w.minute(9);
    expect(w.sent).toEqual([]);
    expect(await count("alert_log")).toBe(0);
    await w.minute(2);
    expect(w.take()).toEqual(["email expired", "webpush expired"]);
  });

  it("a new one, or one pointed elsewhere, is read at once and in the background", async () => {
    const w = world(40);
    const work: Promise<unknown>[] = [];
    const deps = { ...w.deps, defer: (job: Promise<unknown>) => void work.push(job) };
    const read = async (id: string) => {
      await Promise.all(work.splice(0));
      return (await getMonitor(env, owner(), id, w.clock)).certificate;
    };
    const made = await createMonitor(w.env, owner(), { type: "certificate", name: "Cert", host: "www.site.example", project_id: project }, deps);
    expect(made.certificate).toBeNull();
    expect(await read(made.id)).toMatchObject({ expires_at: rsa.info.notAfter });
    expect((await updateMonitor(w.env, owner(), made.id, { host: "new.site.example" }, deps)).certificate).toBeNull();
    expect(await read(made.id)).toMatchObject({ expires_at: rsa.info.notAfter });
    await updateMonitor(w.env, owner(), made.id, { name: "Renamed" }, deps);
    expect(work).toEqual([]);

    const http = await createMonitor(w.env, owner(), { type: "http", name: "Site", url: "https://www.site.example/", project_id: project }, deps);
    expect(work).toEqual([]);
    await updateMonitor(w.env, owner(), http.id, { watch_certificate: true }, deps);
    expect(await read(http.id)).toMatchObject({ expires_at: rsa.info.notAfter });
  });

  it("are read six at a time", async () => {
    const w = world(5);
    for (let i = 0; i < 15; i++) await cert(w);
    const { open } = fakeServer([rsa.bytes]);
    let [now, most, all] = [0, 0, 0];
    w.deps.openSocket = (address) => {
      const socket = open(address);
      all++;
      most = Math.max(most, ++now);
      return { ...socket, opened: new Promise((resolve) => setTimeout(resolve, 5)).then(() => { now--; }) };
    };
    await checkCertificates(w.env, w.deps);
    expect([all, most]).toEqual([15, 6]);
  });

  it("the news that it expired is no news after a week", async () => {
    const w = world(-2);
    await cert(w);
    await daily(w);
    w.answers = { email: () => ({ status: "later", error: "The daily limit" }), webpush: () => ({ status: "later", error: "The daily limit" }) };
    await w.minute();
    w.clock.advance(6 * 86_400);
    await w.minute();
    expect(await count("alert_log", "event = 'expired' AND status = 'pending'")).toBe(2);
    w.answers = {};
    w.clock.advance(86_400);
    await w.minute();
    expect(w.sent).toEqual([]);
    expect(await count("alert_log", "event = 'expired' AND error = 'Too long ago'")).toBe(2);
  });

  it.each([["certificate", 5], ["expired", -2]])("a refused %s alert arrives once the setup is put right", async (event, left) => {
    const w = world(left);
    await cert(w);
    await daily(w);
    w.answers.email = () => ({ status: "failed", error: "The sender address is not allowed" });
    await w.minute();
    expect(w.take()).toEqual([`webpush ${event}`]);
    expect(await count("alert_log", "status = 'pending' AND error = 'The sender address is not allowed'")).toBe(1);
    delete w.answers.email;
    await w.minute(61);
    expect(w.take()).toEqual([`email ${event}`]);
  });
});
