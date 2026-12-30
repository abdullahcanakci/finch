/*
 * Finch's service worker. Hand-written, no build step, no imports. Registered for /admin/ (ui/src/lib/pwa.ts).
 *
 * It does three things: shows a notification for every push, opens the monitor it is about when one is
 * tapped, and re-registers a subscription the browser replaced. It has no fetch handler and keeps no cache:
 * a monitor's state from an hour ago, shown offline as if it were now, would be worse than an error. So every
 * page, file and API call goes over the network, through Cloudflare Access.
 */

/** Where the panel lives, "/admin/": the scope this was registered for. */
const BASE = new URL(self.registration.scope).pathname;
const MONITOR = /^monitors\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The panel page a notification may open: a monitor's, or home. Anything else a payload says is home. */
function pagePath(path) {
  return typeof path === "string" && path.startsWith(BASE) && MONITOR.test(path.slice(BASE.length)) ? path : BASE;
}

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

// A new version takes over without waiting for every tab to close. Nothing is cached, so there is nothing to migrate.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch {
    data = null;
  }
  // Always show something: browsers penalise a push that shows no notification.
  event.waitUntil(
    self.registration.showNotification(text(data && data.title, 120) || "Finch", {
      body: text(data && data.body, 300) || "Something changed. Open Finch to see what.",
      tag: text(data && data.tag, 120) || "finch",
      renotify: true,
      // Public, outside the panel: the system fetches it without the Access session.
      icon: "/icons/icon-192.png",
      data: { path: pagePath(data && data.path) },
    }),
  );
});

/** A window that shows the panel. The status pages and the page where an app is approved are not the panel. */
function isPanel(client) {
  const url = new URL(client.url);
  return url.origin === self.location.origin && url.pathname.startsWith(BASE) && !url.pathname.startsWith(`${BASE}oauth/`) && !url.pathname.startsWith(`${BASE}api/`);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Checked again, so that this can never open anything but the panel.
  const path = pagePath(event.notification.data && event.notification.data.path);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find(isPanel);
      if (open) {
        // The panel's router goes there (ui/src/shell/NotificationLinks.tsx); the page is not reloaded.
        open.postMessage({ type: "finch:navigate", path });
        await open.focus();
        return;
      }
      await self.clients.openWindow(path);
    })(),
  );
});

/*
 * The browser replaced the subscription (expiry, key rotation). Subscribe again with the same server key and
 * tell Finch, which puts it in the old one's place. This goes through Access like any API call; if the session
 * has ended it fails, and the panel does it the next time it is opened (ui/src/shell/KeepSubscription.tsx).
 */
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const old = event.oldSubscription || null;
      let subscription = event.newSubscription || null;
      if (!subscription) {
        let key = old && old.options ? old.options.applicationServerKey : null;
        if (!key) {
          const status = await fetch(`${BASE}api/push`, { credentials: "same-origin", headers: { Accept: "application/json" } });
          if (!status.ok) return;
          const body = await status.json();
          if (!body.available || typeof body.public_key !== "string") return;
          key = body.public_key;
        }
        subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      const { endpoint, keys } = subscription.toJSON();
      await fetch(`${BASE}api/push/subscriptions`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ subscription: { endpoint, keys }, old_endpoint: old ? old.endpoint : undefined }),
      });
    })().catch(() => undefined),
  );
});
