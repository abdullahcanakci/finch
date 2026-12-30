import type { Env } from "../env";
import { runDueChecks } from "./checks";
import { runDaily } from "./daily";

/*
 * The Cron Triggers in wrangler.jsonc, character for character: `controller.cron` is the configured
 * string. They live here and not in index.ts because a Worker's entry module may export only handlers.
 */
export const CHECKS_CRON = "* * * * *";
export const DAILY_CRON = "17 3 * * *";

export const JOBS: Record<string, (env: Env) => Promise<unknown>> = {
  [CHECKS_CRON]: runDueChecks,
  [DAILY_CRON]: runDaily,
};

/* The same for the queues: their names and the consumer's max_retries, compared with wrangler.jsonc by a test. */
export const ALERTS_QUEUE = "finch-alerts";
export const DEAD_ALERTS_QUEUE = "finch-alerts-dead";
export const ALERT_RETRIES = 5;
