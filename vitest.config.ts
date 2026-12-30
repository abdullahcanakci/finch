import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const migrationsDir = decodeURIComponent(new URL("./migrations", import.meta.url).pathname);
// Tests serve a small fixture panel instead of ui/dist, so they do not depend on a panel build.
// The rest of wrangler.jsonc's `assets` still applies.
const panelFixtureDir = decodeURIComponent(new URL("./test/fixtures/panel", import.meta.url).pathname);

// Without a .dev.vars file the plugin loads .env as Worker variables, and .env will hold a
// deployer's settings. Tests must not depend on whether a deployer has one.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(migrationsDir);
  // scheduled() dispatches on the cron string and queue() on the queue's name, so test/entry.test.ts
  // checks what is configured against what the code knows. test/panel.test.ts does so for `assets`:
  // tests call the Worker directly and never pass through Cloudflare's asset router.
  const { triggers, queues, assets } = unstable_readConfig({ config: "./wrangler.jsonc" });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Read here in Node, used inside the Workers runtime by test/apply-migrations.ts and test/entry.test.ts.
          bindings: { TEST_MIGRATIONS: migrations, TEST_CRONS: JSON.stringify(triggers.crons ?? []), TEST_QUEUES: JSON.stringify(queues), TEST_ASSETS_CONFIG: JSON.stringify(assets ?? null) },
          assets: { directory: panelFixtureDir },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The panel (ui/) has its own Vitest setup in jsdom, and scripts/ is Node: node --test runs those.
      exclude: [...configDefaults.exclude, "ui/**", "scripts/**"],
    },
  };
});
