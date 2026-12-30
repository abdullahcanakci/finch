import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** Where the Worker serves the panel (src/panel.ts). Every asset URL and the router's basename follow it. */
const BASE = "/admin/";
/** `wrangler dev` serves the Worker, and so the API, here. */
const WORKER = "http://localhost:8787";
const DEV_PORT = 5173;
const DEV_ORIGINS = new Set([`http://localhost:${DEV_PORT}`, `http://127.0.0.1:${DEV_PORT}`]);

/**
 * The tab's icon and the Home Screen's. The Worker serves them without Access at /icons/ (src/public/icons.ts),
 * because a phone fetches them without the owner's session. Added after Vite has rewritten the page's own
 * links, so they keep their path and do not get BASE.
 */
const publicIcons: Plugin = {
  name: "finch-public-icons",
  transformIndexHtml: {
    order: "post",
    handler: () => [
      { tag: "link", attrs: { rel: "icon", href: "/icons/finch.svg", type: "image/svg+xml" }, injectTo: "head" },
      { tag: "link", attrs: { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png" }, injectTo: "head" },
    ],
  },
};

export default defineConfig({
  base: BASE,
  plugins: [react(), publicIcons],
  server: {
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      // The approval page stays the Worker's own (src/connect-page.ts). Longer than "/admin/", so these win.
      "/admin/oauth": { target: WORKER, changeOrigin: true },
      // The public icons are the Worker's to serve; here they would be under /admin/ only.
      "/icons": { target: WORKER, changeOrigin: true },
      "/admin/api": {
        target: WORKER,
        changeOrigin: true,
        configure(proxy) {
          // The API refuses state-changing requests whose Origin is not its own (see src/api/app.ts).
          // Through this proxy the panel's origin is the dev server's, so rewrite it, but only when
          // it really is the dev server: any other site's Origin is passed on and refused.
          proxy.on("proxyReq", (proxyReq) => {
            const origin = proxyReq.getHeader("origin");
            if (typeof origin === "string" && DEV_ORIGINS.has(origin)) proxyReq.setHeader("origin", WORKER);
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    // Times are shown in the zone of the browser; here that is one the tests can name.
    // Vitest has its own BASE_URL, "/"; the panel gets the one it is built with.
    env: { TZ: "UTC", BASE_URL: BASE },
  },
});
