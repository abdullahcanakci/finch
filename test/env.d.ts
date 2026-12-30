import type { D1Migration } from "cloudflare:test";
import type { Env as FinchEnv } from "../src/env";

// Types `env` from "cloudflare:workers" in tests: the app's bindings plus the values from vitest.config.ts.
declare global {
  namespace Cloudflare {
    interface Env extends FinchEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** wrangler.jsonc's `triggers.crons` as JSON. */
      TEST_CRONS: string;
      /** wrangler.jsonc's `queues` as JSON. */
      TEST_QUEUES: string;
      /** wrangler.jsonc's `assets` as JSON. */
      TEST_ASSETS_CONFIG: string;
    }
  }
}
