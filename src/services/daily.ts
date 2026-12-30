import type { Env } from "../env";
import { checkCertificates } from "./certificates";
import type { Deps } from "./deps";
import { runDailyRollup } from "./rollups";

/** The daily job: roll-ups and retention, then the certificates. One failing does not stop the other; the run still fails, visibly. */
export async function runDaily(env: Env, deps: Deps = {}): Promise<void> {
  try {
    await runDailyRollup(env, deps);
  } finally {
    await checkCertificates(env, deps);
  }
}
