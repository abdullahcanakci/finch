import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import manifest from "../public/manifest.webmanifest?raw";
import worker from "../public/sw.js?raw";
import { deviceLabel, notificationRoute, registerServiceWorker } from "../src/lib/pwa";
import type { PushDevice } from "../src/api/types";
import { at, channel, http, mockApi, refuse, renderApp, type RouteTable, rowsOf } from "./utils";

const KEY = "BPk_-A"; // base64url; four bytes are enough here
const KEY_BYTES = [4, 249, 63, 248];
const ID = "11111111-1111-4111-8111-111111111111";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";

// ---- The panel's side

interface World {
  permission?: NotificationPermission;
  answer?: NotificationPermission;
  subscribed?: boolean;
  userAgent?: string;
  standalone?: boolean;
  supported?: boolean;
  routes?: RouteTable;
  channels?: unknown[];
  /** The endpoint this browser remembers to have registered. */
  remembered?: string;
  /** The server does not list this device. */
  unknown?: boolean;
  key?: number[];
  path?: string;
}

function pushWorld({ permission = "default", answer = "granted", subscribed = false, userAgent = "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36", standalone, supported = true, routes = {}, channels = [], remembered, unknown = false, key = KEY_BYTES, path = "/alerts" }: World = {}) {
  if (remembered !== undefined) localStorage.setItem("finch.push.endpoint", remembered);
  const make = (made = KEY_BYTES) => ({
    endpoint: "https://push.example/this", options: { applicationServerKey: new Uint8Array(made).buffer }, toJSON: () => ({ endpoint: "https://push.example/this", expirationTime: null, keys: { p256dh: "p", auth: "a" } }), unsubscribe,
  });
  let subscription: ReturnType<typeof make> | null = null;
  const unsubscribe = vi.fn(async () => { subscription = null; return true; });
  if (subscribed) subscription = make(key);
  const Notification = { permission };
  const subscribe = vi.fn(async (_options: PushSubscriptionOptionsInit) => {
    Notification.permission = answer;
    if (answer !== "granted") throw new DOMException("denied", "NotAllowedError");
    return (subscription = make());
  });
  const registration = { active: {}, pushManager: { subscribe, getSubscription: async () => subscription } };
  const container = Object.assign(new EventTarget(), { getRegistration: vi.fn(async () => registration), register: vi.fn(async () => registration), ready: Promise.resolve(registration) });
  const nav = Object.assign(Object.create(navigator) as object, { standalone });
  Object.defineProperty(nav, "userAgent", { value: userAgent });
  if (supported) Object.defineProperty(nav, "serviceWorker", { value: container });
  vi.stubGlobal("navigator", nav);
  if (supported) {
    vi.stubGlobal("PushManager", class {});
    vi.stubGlobal("Notification", Notification);
  }
  let devices: Partial<PushDevice>[] = subscribed && !unknown ? [{ id: "d1", endpoint: "https://push.example/this", label: "Chrome on Linux" }] : [];
  let list = channels;
  const api = mockApi({
    "GET /push": () => ({ body: { available: true, missing: [], public_key: KEY, devices } }),
    "GET /channels": () => ({ body: { channels: list, kinds: [] } }),
    "POST /push/subscriptions": () => {
      devices = [{ id: "d1", endpoint: "https://push.example/this", label: "Chrome on Linux", created_at: at(0) }];
      return { status: 201, body: { device: devices[0] } };
    },
    "DELETE /push/subscriptions/d1": () => {
      devices = [];
      return { status: 204 };
    },
    "POST /channels": () => {
      list = [{ ...channel, id: "c2", kind: "webpush" }];
      return { status: 201, body: { channel: list[0] } };
    },
    ...routes,
  });
  renderApp(path);
  return { ...api, subscribe, unsubscribe, container };
}
const webpush = { ...channel, id: "c2", kind: "webpush" };
const device = () => rowsOf(screen.getByRole("region", { name: "Channels" })).at(-1)!.slice(0, 3);
const turn = async (name: "Turn on" | "Turn off") => fireEvent.click(await screen.findByRole("button", { name }));

describe("this device", () => {
  it("is turned on with the server's key, and the channel is made if there is none", async () => {
    const { subscribe, sent } = pushWorld();
    await turn("Turn on");
    await waitFor(() => expect(device()).toEqual(["On", "This device", "Gets a notification for every alert"]));
    const options = subscribe.mock.calls[0]![0];
    expect(options.userVisibleOnly).toBe(true);
    expect([...(options.applicationServerKey as Uint8Array)]).toEqual(KEY_BYTES);
    expect(sent("POST").map(({ path, body }) => [path, body])).toEqual([
      ["/push/subscriptions", { subscription: { endpoint: "https://push.example/this", keys: { p256dh: "p", auth: "a" } }, label: "Chrome on Linux" }],
      ["/channels", { kind: "webpush" }],
    ]);
  });

  it("uses the channel there is, and turns it on again if it was off", async () => {
    const { sent } = pushWorld({ channels: [{ ...webpush, enabled: false }], routes: { "PATCH /channels/c2": { body: { channel: webpush } } } });
    await turn("Turn on");
    await waitFor(() => expect(sent("PATCH")).toMatchObject([{ path: "/channels/c2", body: { enabled: true } }]));
    expect(sent("POST").map(({ path }) => path)).toEqual(["/push/subscriptions"]);
  });

  it("is turned off at the server first, then in the browser", async () => {
    const { sent, unsubscribe } = pushWorld({ permission: "granted", subscribed: true, channels: [webpush] });
    await turn("Turn off");
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "Not getting notifications"]));
    expect(sent("DELETE")).toMatchObject([{ path: "/push/subscriptions/d1" }]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("stays on when the server did not hear of turning it off", async () => {
    const { unsubscribe } = pushWorld({ permission: "granted", subscribed: true, channels: [webpush], routes: { "DELETE /push/subscriptions/d1": refuse(500, "Something went wrong", "internal") } });
    await turn("Turn off");
    expect(await screen.findByText("Something went wrong", { exact: false })).toBeTruthy();
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(device()[0]).toBe("On");
  });

  it("with the channel off or gone gets nothing, says so, and can turn alerts on again", async () => {
    let on = false;
    const { sent } = pushWorld({
      permission: "granted", subscribed: true,
      routes: {
        "GET /channels": () => ({ body: { channels: [{ ...webpush, enabled: on }], kinds: [] } }),
        "PATCH /channels/c2": () => { on = true; return { body: { channel: webpush } }; },
      },
    });
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "Web push is turned off"]));
    await turn("Turn on");
    await waitFor(() => expect(device()[0]).toBe("On"));
    expect(sent("PATCH")).toMatchObject([{ path: "/channels/c2", body: { enabled: true } }]);
  });

  it("without a channel is off, and turning it on makes one", async () => {
    const { sent } = pushWorld({ permission: "granted", subscribed: true });
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "Web push is turned off"]));
    await turn("Turn on");
    await waitFor(() => expect(device()[0]).toBe("On"));
    expect(sent("POST").map(({ path }) => path)).toEqual(["/push/subscriptions", "/channels"]);
  });

  it("subscribed with another server key is off, and takes its old place when it is turned on", async () => {
    let made = 0;
    const { sent, unsubscribe, subscribe } = pushWorld({ permission: "granted", subscribed: true, key: [1, 2, 3, 4], channels: [webpush] });
    subscribe.mockImplementation(async () => { made += 1; return { endpoint: "https://push.example/new", options: {}, toJSON: () => ({ endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } }) } as never; });
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "Not getting notifications"]));
    await turn("Turn on");
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    expect([unsubscribe.mock.calls.length, made]).toEqual([1, 1]);
    expect(sent("POST")[0]!.body).toMatchObject({ subscription: { endpoint: "https://push.example/new" }, old_endpoint: "https://push.example/this" });
  });

  it("is registered again, on any page, when the browser replaced its subscription and Finch did not hear of it", async () => {
    const { sent } = pushWorld({ permission: "granted", subscribed: true, unknown: true, remembered: "https://push.example/old", channels: [webpush], path: "/projects" });
    await waitFor(() => expect(sent("POST").map(({ path, body }) => [path, body])).toEqual([
      ["/push/subscriptions", { subscription: { endpoint: "https://push.example/this", keys: { p256dh: "p", auth: "a" } }, label: "Chrome on Linux", old_endpoint: "https://push.example/old" }],
    ]));
    await waitFor(() => expect(localStorage.getItem("finch.push.endpoint")).toBe("https://push.example/this"));
  });

  it("is left alone when it was removed, was never on here, has another key, or may not notify", async () => {
    const lost = { permission: "granted", subscribed: true, unknown: true, channels: [webpush] } satisfies World;
    const worlds: World[] = [{ ...lost, remembered: "https://push.example/this" }, lost, { ...lost, remembered: "https://push.example/old", key: [1, 2, 3, 4] }, { ...lost, remembered: "https://push.example/old", permission: "default" }];
    for (const world of worlds) {
      localStorage.clear();
      const { sent } = pushWorld(world);
      await waitFor(() => expect(device()).toEqual(["Off", "This device", "Not getting notifications"]));
      expect(sent("POST")).toEqual([]);
      cleanup();
    }
  });

  it("follows a subscription the service worker replaced, so that removing it later stays removed", async () => {
    pushWorld({ permission: "granted", subscribed: true, remembered: "https://push.example/old", channels: [webpush], path: "/projects" });
    await waitFor(() => expect(localStorage.getItem("finch.push.endpoint")).toBe("https://push.example/this"));
  });

  it("says that notifications are blocked after a refusal, and sends nothing", async () => {
    const { sent } = pushWorld({ answer: "denied" });
    await turn("Turn on");
    await waitFor(() => expect(device()).toEqual(["Blocked", "This device", "Notifications are blocked"]));
    expect(screen.getByText("Allow notifications for this site", { exact: false })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(sent("POST")).toEqual([]);
  });

  it("says when the browser cannot", async () => {
    pushWorld({ supported: false });
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "This browser has no web push"]));
  });

  it("on an iPhone asks for the Home Screen first, and only outside the installed app", async () => {
    pushWorld({ supported: false, userAgent: IPHONE });
    await waitFor(() => expect(device()).toEqual(["Off", "This device", "Add Finch to the Home Screen first"]));
    expect(screen.getByText("On iPhone and iPad: tap Share, then Add to Home Screen", { exact: false })).toBeTruthy();
  });

  it("can be turned on in the app on an iPhone's Home Screen", async () => {
    pushWorld({ userAgent: IPHONE, standalone: true });
    expect(await screen.findByRole("button", { name: "Turn on" })).toBeTruthy();
  });

  it("goes to the monitor a tapped notification is about, and nowhere else", async () => {
    const { container } = pushWorld({ routes: { [`GET /monitors/${ID}`]: { body: { monitor: http({ id: ID }) } } } });
    await screen.findByRole("heading", { level: 1, name: "Alerts" });
    const say = (path: unknown) => act(() => container.dispatchEvent(new MessageEvent("message", { data: { type: "finch:navigate", path } })));
    say("https://elsewhere.example/admin/");
    say("/admin/agents/new");
    expect(screen.getByRole("heading", { level: 1, name: "Alerts" })).toBeTruthy();
    say(`/admin/monitors/${ID}`);
    expect(await screen.findByRole("heading", { level: 1, name: "api.site.example" })).toBeTruthy();
  });

  it("has a short name for the list", () => {
    expect(deviceLabel(IPHONE, 5)).toBe("Safari on iPhone");
    expect(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/26.0 Safari/605.1.15", 5)).toBe("Safari on iPad");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0", 0)).toBe("Edge on Windows");
    expect(deviceLabel("curl", 0)).toBe("Browser");
    expect(notificationRoute("/admin/")).toBe("/");
    expect(notificationRoute("/status/example")).toBeNull();
  });
});

// ---- The service worker, run as it is in a stand-in for its world

const ORIGIN = "https://finch.example";
interface Shown {
  title: string;
  options: { body: string; tag: string; icon: string; data: { path: string } };
}

function serviceWorker(windows: string[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const clients = windows.map((url) => ({ url, postMessage: vi.fn(), focus: vi.fn(async () => {}) }));
  const subscribe = vi.fn(async () => ({ toJSON: () => ({ endpoint: "https://push.example/new", expirationTime: null, keys: { p256dh: "p", auth: "a" } }) }));
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
  const self = {
    location: new URL(`${ORIGIN}/admin/sw.js`),
    registration: { scope: `${ORIGIN}/admin/`, showNotification: async (title: string, options: Shown["options"]) => void shown.push({ title, options }), pushManager: { subscribe } },
    clients: { matchAll: async () => clients, openWindow: async (path: string) => void opened.push(path) },
    skipWaiting: vi.fn(),
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
  };
  new Function("self", "fetch", worker)(self, fetch);
  const fire = async (type: string, event: object) => {
    const work: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
    await Promise.all(work);
  };
  const push = (payload: unknown) => fire("push", { data: { json: () => payload } });
  const click = async (path: unknown) => {
    const close = vi.fn();
    await fire("notificationclick", { notification: { close, data: { path } } });
    expect(close).toHaveBeenCalled();
  };
  return { listeners, shown, opened, clients, fetch, subscribe, fire, push, click };
}

describe("the installed app", () => {
  it("is all of the panel and nothing else", () => {
    const app = JSON.parse(manifest) as { id: string; start_url: string; scope: string; icons: { src: string; purpose: string }[] };
    expect([app.id, app.start_url, app.scope]).toEqual(["/admin/", "/admin/", "/admin/"]);
    for (const { src } of app.icons) expect(src).toMatch(/^\/admin\/icons\//);
    expect(app.icons.map(({ purpose }) => purpose)).toContain("maskable");
    const { container } = pushWorld();
    registerServiceWorker();
    expect(container.register).toHaveBeenCalledWith("/admin/sw.js", { scope: "/admin/", updateViaCache: "none" });
  });
});

describe("the service worker", () => {
  it("answers no request and keeps nothing, so nothing old is ever shown", () => {
    expect([...serviceWorker().listeners.keys()].sort()).toEqual(["install", "notificationclick", "push", "pushsubscriptionchange"]);
    expect(worker).not.toMatch(/caches\b/);
  });

  it("shows what the alert says, and something for a push it cannot read", async () => {
    const { push, fire, shown } = serviceWorker();
    await push({ v: 1, title: "api.site.example is down", body: "HTTP 503", tag: "m1", path: `/admin/monitors/${ID}` });
    await fire("push", { data: { json: () => { throw new SyntaxError("no"); } } });
    await fire("push", { data: null });
    expect(shown[0]).toEqual({ title: "api.site.example is down", options: { body: "HTTP 503", tag: "m1", renotify: true, icon: "/admin/icons/icon-192.png", data: { path: `/admin/monitors/${ID}` } } });
    expect(shown.slice(1).map(({ title, options }) => [title, options.data.path])).toEqual([["Finch", "/admin/"], ["Finch", "/admin/"]]);
  });

  it("opens the monitor, and never a page that is not the panel's", async () => {
    const { push, click, shown, opened } = serviceWorker();
    const bad = ["https://elsewhere.example/", "//elsewhere.example", "/status/example", "/admin/../status/example", `/monitors/${ID}`, `/admin/monitors/${ID}/edit`, "/admin/oauth/authorize", 7, null];
    for (const path of bad) {
      await push({ title: "x", path });
      await click(path);
    }
    expect(new Set([...shown.map(({ options }) => options.data.path), ...opened])).toEqual(new Set(["/admin/"]));
    await click(`/admin/monitors/${ID}`);
    expect(opened.at(-1)).toBe(`/admin/monitors/${ID}`);
  });

  it("uses a window of the panel that is open, not a status page or an approval", async () => {
    const path = `/admin/monitors/${ID}`;
    const { click, clients, opened } = serviceWorker([`${ORIGIN}/status/example`, `${ORIGIN}/admin/oauth/authorize?x=1`, `${ORIGIN}/admin/alerts`]);
    await click(path);
    expect(clients.map(({ postMessage }) => postMessage.mock.calls)).toEqual([[], [], [[{ type: "finch:navigate", path }]]]);
    expect(clients[2]!.focus).toHaveBeenCalled();
    expect(opened).toEqual([]);
    const other = serviceWorker([`${ORIGIN}/status/example`]);
    await other.click(path);
    expect(other.opened).toEqual([path]);
  });

  it("puts a replaced subscription in the old one's place", async () => {
    const { fire, fetch, subscribe } = serviceWorker();
    await fire("pushsubscriptionchange", { oldSubscription: { endpoint: "https://push.example/old", options: { applicationServerKey: "k" } } });
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: "k" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/admin/api/push/subscriptions");
    expect(JSON.parse(String(init!.body))).toEqual({ subscription: { endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } }, old_endpoint: "https://push.example/old" });
  });
});
