import { render, within } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AppRoutes, BASENAME, createQueryClient, Providers } from "../src/App";
import type {
  AlertLogEntry,
  Attention,
  AttentionItem,
  CallbackMonitor,
  Certificate,
  CertificateMonitor,
  Check,
  HttpMonitor,
  Incident,
  MonitorDetail,
  MonitorHistory,
  Project,
} from "../src/api/types";
import { AuthGate } from "../src/shell/AuthGate";
import { NOW } from "./setup";

export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
  credentials: RequestCredentials | undefined;
}

type Answer = { status?: number; body?: unknown };
type Handler = (call: Call, match: RegExpMatchArray) => Answer | undefined;
export type RouteTable = Record<string, Handler | Answer>;

/**
 * A fake API. Routes are "METHOD /path-regex" below /admin/api; the first match answers, a test's own before `baseRoutes`. A call to anywhere
 * else throws, so every test also checks the API's prefix. One without a mock gets a 404 in the API's error
 * shape, and shows up as an error on the screen, not a hang.
 */
export function mockApi(routes: RouteTable = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://finch.example");
    if (!url.pathname.startsWith("/admin/api/")) throw new Error(`Not the panel's API: ${url.pathname}`);
    const method = (init.method ?? "GET").toUpperCase();
    const call: Call = {
      method,
      path: url.pathname.slice("/admin/api".length) + url.search,
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      headers: new Headers(init.headers),
      credentials: init.credentials,
    };
    calls.push(call);
    for (const [key, handler] of [...Object.entries(routes), ...Object.entries(baseRoutes)]) {
      const [routeMethod, pattern] = key.split(" ") as [string, string];
      const match = routeMethod === method ? call.path.match(new RegExp(`^${pattern}$`)) : null;
      const answer = match && (typeof handler === "function" ? handler(call, match) : handler);
      if (!answer) continue;
      const status = answer.status ?? 200;
      return status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(answer.body ?? {}), { status });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: `No mock for ${method} ${call.path}` } }), { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock, sent: (method: string) => calls.filter((call) => call.method === method) };
}

export const refuse = (status: number, message: string, code = "bad_request"): Answer => ({ status, body: { error: { code, message } } });

/** The whole panel at `path`, written without /admin as in the app, with a fresh query cache, `client`. */
export function renderApp(path: string, { strict = false }: { strict?: boolean } = {}) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } });
  const Wrap = strict ? StrictMode : ({ children }: { children: ReactNode }) => <>{children}</>;
  const view = render(
    <Wrap>
      <Providers client={client}>
        <MemoryRouter basename={BASENAME} initialEntries={[BASENAME + path.slice(1)]}>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </MemoryRouter>
      </Providers>
    </Wrap>,
  );
  return { ...view, client };
}

/** The rows of a section or list, each as [chip or time, name, detail, value, label]. */
export const rowsOf = (container: HTMLElement): string[][] =>
  within(container)
    .getAllByRole("listitem")
    .map((row) => [".row-lead", ".row-name", ".row-detail", ".row-value", ".row-label"].map((part) => row.querySelector(part)?.textContent ?? ""));

// ---- Fixtures. Sample data only, on *.example domains.

const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const at = (offset: number) => new Date(NOW + offset).toISOString();

export const project = (over: Partial<Project> = {}): Project => ({
  id: "p1", name: "Example", slug: "example", color: "#2F8FE8", status_public: false, status_title: null, deploying_until: null,
  created_at: at(-90 * DAY), channel_ids: null, permissions: ["read", "operate", "manage"], ...over,
});
export const shop = project({ id: "p2", name: "Shop", slug: "shop", color: "#D9569E", created_at: at(-80 * DAY) });

export const item = (over: Partial<AttentionItem> = {}): AttentionItem => ({
  monitor_id: "m1", about: "monitor", project: { id: "p1", name: "Example", color: "#2F8FE8" }, name: "api.site.example", type: "http", state: "up",
  certificate_state: null, flapping: false, uptime_24h: 1, deployment: null, incident: null, detail: "HTTP 200 in 182 ms", time: at(-20_000), time_label: "Last checked", ...over,
});
export const attention = (over: Partial<Attention> = {}): Attention => ({
  generated_at: at(0), last_checked_at: at(-20_000), now: [], coming_up: [], later: { count: 0, items: [] }, unreadable: [], quiet: [], paused: [], ...over,
});

const base = {
  id: "m1", project_id: "p1", public_name: null, is_public: false, state_since: at(-9 * DAY), deployment: null, flapping: false,
  last_checked_at: at(-20_000), certificate: null, created_at: at(-60 * DAY), updated_at: at(-9 * DAY),
};
const detail = { checks: [], pings: [], incidents: [], uptime_30d: null, pings_30d: null };

export const http = (over: Partial<MonitorDetail & HttpMonitor> = {}): MonitorDetail => ({
  ...base, ...detail, type: "http", name: "api.site.example", state: "up", url: "https://api.site.example/health", method: "GET", interval_seconds: 60, expected_status: "200-299",
  body_contains: null, timeout_seconds: 10, failure_threshold: 2, watch_certificate: false, consecutive_failures: 0, next_check_at: at(40_000),
  last_result: { ok: true, status: 200, error: null, duration_ms: 182 }, uptime_30d: 0.99914, checks: [check()], ...over,
});
export const callback = (over: Partial<MonitorDetail & CallbackMonitor> = {}): MonitorDetail => ({
  ...base, ...detail, type: "callback", name: "nightly-backup", state: "up", interval_seconds: 86_400, cron: null, grace_seconds: 1800, next_expected_at: at(15 * HOUR),
  ingest_path: "/in/abc123", pings: [at(-9 * HOUR), at(-33 * HOUR)], pings_30d: { received: 29, missed: 1 }, ...over,
});
export const certificate = (over: Partial<Certificate> = {}): Certificate => ({
  state: "expiring", checked_at: at(-5 * HOUR), read_at: at(-5 * HOUR), starts_at: at(-78 * DAY), expires_at: at(12 * DAY), issuer: "Example Issuing CA",
  names: ["www.site.example", "site.example"], reason: null, ...over,
});
export const cert = (over: Partial<MonitorDetail & CertificateMonitor> = {}): MonitorDetail => ({
  ...base, ...detail, type: "certificate", name: "www.site.example", state: "expiring", state_since: null, host: "www.site.example", warning_days: null, certificate: certificate(), ...over,
});
export const check = (over: Partial<Check> = {}): Check => ({ checked_at: at(-20_000), ok: true, status: 200, error: null, duration_ms: 182, colo: "IST", deploying: false, ...over });
export const incident = (over: Partial<Incident> = {}): Incident => ({
  id: "i1", monitor_id: "m1", opened_at: at(-14 * MIN), closed_at: null, close_reason: null, cause: "HTTP 503", acknowledged_at: null, ...over,
});
export const alert = (over: Partial<AlertLogEntry> = {}): AlertLogEntry => ({
  id: "a1", monitor_id: "m1", incident_id: "i1", event: "down", step: 0, channel: { id: "c1", kind: "email" }, status: "sent",
  created_at: at(-13 * MIN), sent_at: at(-13 * MIN), attempts: 1, error: null, ...over,
});
export const history = (over: Partial<MonitorHistory> = {}): MonitorHistory => ({
  from: at(-6 * HOUR), to: at(0), step_seconds: 180, median_ms: 212,
  points: [
    { at: at(-9 * MIN), ms: 200, checks: 3, failures: 0 },
    { at: at(-6 * MIN), ms: 224, checks: 3, failures: 1 },
    { at: at(-3 * MIN), ms: null, checks: 3, failures: 3 },
  ],
  outages: [], outages_total: 0, ...over,
});

export const channel = { config: {}, enabled: true, available: true, missing: [], last_sent_at: null, created_at: at(-60 * DAY) };

/** What every screen may ask for, with a quiet answer. */
const baseRoutes: RouteTable = {
  "GET /health": { body: { ok: true, email: "owner@finch.example" } },
  "GET /attention": { body: attention({ quiet: [item()] }) },
  "GET /projects": { body: { projects: [project(), shop] } },
  "GET /monitors(\\?.*)?": { body: { monitors: [] } },
  "GET /monitors/[^/]+/history.*": { body: { history: history() } },
  "GET /alerts.*": { body: { alerts: [] } },
  "GET /alert-rules": {
    body: { rules: { down_repeat_minutes: 30, late_repeat_minutes: 60, certificate_days: [14, 7, 1], flap_incidents: 3, flap_window_minutes: 60, flap_quiet_minutes: 30 } },
  },
  "GET /channels": {
    body: { channels: [{ ...channel, id: "c1", kind: "email", config: { to: "ops@site.example", from: "finch@site.example" } }, { ...channel, id: "c2", kind: "webpush" }], kinds: [] },
  },
  "GET /push": { body: { available: true, missing: [], public_key: "k", devices: [{ id: "d1" }, { id: "d2" }] } },
};
