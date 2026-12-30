import type { MonitorType } from "./monitor-rows";

/**
 * The fields whose change makes a monitor a different thing to watch: saving one starts it afresh and closes
 * its open incident as `changed`. No other field does. `updateMonitor` goes by this list. It imports nothing
 * but a type, so that the panel can use it as well.
 */
export const RESTART_FIELDS: Record<MonitorType, readonly string[]> = {
  http: ["url"],
  callback: ["interval_seconds", "cron"],
  certificate: ["host"],
};
