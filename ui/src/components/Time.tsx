import { utc } from "../lib/format";

/** A moment, however it is worded. The exact UTC time is in the tooltip and in `datetime`. */
export function Time({ at, children }: { at: string; children: string }) {
  return (
    <time dateTime={at} title={utc(at)}>
      {children}
    </time>
  );
}
