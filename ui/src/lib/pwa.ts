/*
 * The installable app and web push, browser side. The service worker is public/sw.js; this registers it,
 * reads what the browser can do, and turns a subscription into what the API takes.
 */

const BASE = import.meta.env.BASE_URL;

/** The page a notification asks for, without the panel's base, as the router wants it. null: not one of the panel's. */
export function notificationRoute(path: unknown): string | null {
  if (typeof path !== "string" || !path.startsWith(BASE)) return null;
  const route = path.slice(BASE.length);
  return /^(monitors\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/i.test(route) ? `/${route}` : null;
}

const register = () => navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE, updateViaCache: "none" });

/** A failure (an old browser, Access answering in its place) only means no push. */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  register().catch((error: unknown) => console.warn("Finch's service worker did not register", error));
}

const READY_TIMEOUT_MS = 5000;

/** The active service worker's registration; null when there is none. `ready` never settles after a failure, hence the limit. */
export async function activeRegistration(): Promise<ServiceWorkerRegistration | null> {
  try {
    const existing = await navigator.serviceWorker.getRegistration(BASE);
    if (existing?.active) return existing;
    if (!existing) await register();
    return await Promise.race([navigator.serviceWorker.ready, new Promise<null>((resolve) => setTimeout(() => resolve(null), READY_TIMEOUT_MS))]);
  } catch {
    return null;
  }
}

export const pushSupported = (): boolean =>
  "serviceWorker" in navigator && typeof window.PushManager !== "undefined" && typeof window.Notification !== "undefined";

/** iPadOS asks for desktop sites and says "Macintosh"; only touch gives it away. */
const isIpad = (userAgent: string, touchPoints: number) => /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
export const isIos = (userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): boolean => /iPhone|iPod/.test(userAgent) || isIpad(userAgent, touchPoints);

/** Running as the installed app, not in a browser tab. */
export const isStandalone = (): boolean =>
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches);

const BROWSERS: [RegExp, string][] = [
  [/Edg(A|iOS)?\//, "Edge"], [/SamsungBrowser\//, "Samsung Internet"], [/Firefox\/|FxiOS\//, "Firefox"], [/Chrome\/|CriOS\//, "Chrome"], [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPod/, "iPhone"], [/Android/, "Android"], [/Macintosh/, "Mac"], [/Windows/, "Windows"], [/CrOS/, "ChromeOS"], [/Linux/, "Linux"],
];

/** "Chrome on Android", for the device list. Only these names, never the whole user agent. */
export function deviceLabel(userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): string {
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? "Browser";
  const system = isIpad(userAgent, touchPoints) ? "iPad" : SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  return system === undefined ? browser : `${browser} on ${system}`;
}

/** The server's base64url VAPID key as bytes, for `applicationServerKey`. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Whether a subscription was made for this server key. One made for another receives nothing. */
export function sameKey(subscription: PushSubscription, base64url: string): boolean {
  const key = subscription.options?.applicationServerKey;
  if (!key) return true; // The browser does not say.
  const theirs = new Uint8Array(key);
  const ours = keyBytes(base64url);
  return theirs.length === ours.length && theirs.every((byte, index) => byte === ours[index]);
}

/** What the API stores. Throws when the browser gave no keys. */
export function subscriptionJson(subscription: PushSubscription): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error("The browser gave a push subscription without keys");
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

const REMEMBERED = "finch.push.endpoint";

/**
 * The endpoint this browser was last known to Finch by. It tells a subscription the browser has replaced since,
 * which Finch may not have heard of, from a device that was removed on purpose.
 */
export function rememberedEndpoint(): string | null {
  try {
    return localStorage.getItem(REMEMBERED);
  } catch {
    return null;
  }
}

export function rememberEndpoint(endpoint: string | null): void {
  try {
    if (endpoint === null) localStorage.removeItem(REMEMBERED);
    else localStorage.setItem(REMEMBERED, endpoint);
  } catch {
    // Not remembered, then. A replaced subscription has to be turned on by hand.
  }
}
