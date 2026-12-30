import { nextOccurrence, parseCron, previousOccurrence } from "../lib/cron";
import { SECOND } from "../lib/time";

/** A callback monitor's schedule: exactly one of the two is set. */
export interface Schedule {
  interval_seconds: number | null;
  cron: string | null;
}

/** When the first ping is expected, counting from creation, resume or a changed schedule. */
export function firstExpected(schedule: Schedule, from: number): number {
  if (schedule.cron === null) return from + schedule.interval_seconds! * SECOND;
  // Validation refuses an expression with no occurrence.
  return nextOccurrence(parseCron(schedule.cron), from)!;
}

/**
 * When the next ping is expected after one at `ping`, given the time one was `expected` so far.
 *
 * For a cron schedule each ping answers for one occurrence, and the next is the one after that.
 * Usually it is the last one before the ping. But a job may also report a little early (its clock
 * runs ahead, or it starts before its time), so a ping close before an occurrence answers for that
 * one: within the grace period, and nearer to it than to the one before. Not while the one before is
 * still waited for and in time, though: then the ping is that one's, and the coming one stays due.
 */
export function nextExpected(schedule: Schedule & { grace_seconds: number }, ping: number, expected: number | null): number {
  if (schedule.cron === null) return firstExpected(schedule, ping);
  const cron = parseCron(schedule.cron);
  const grace = schedule.grace_seconds * SECOND;
  const coming = nextOccurrence(cron, ping)!;
  const gap = coming - (previousOccurrence(cron, ping) ?? -Infinity);
  const early = coming - ping <= Math.min(grace, gap / 2);
  const inTimeForLast = expected !== null && expected <= ping && ping <= expected + grace;
  return early && !inTimeForLast ? nextOccurrence(cron, coming)! : coming;
}
