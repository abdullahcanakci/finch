/** What a chip can say. Its tone is its colour on desktop and its dot on a phone. */
const CHIPS = {
  up: ["up", "Up"],
  all_up: ["up", "All up"],
  on: ["up", "On"],
  public: ["up", "Public"],
  active: ["up", "Active"],
  sent: ["up", "Sent"],
  valid: ["up", "Valid"],
  alerted: ["up", "Alerted"],
  /** Cloudflare renews it: healthy, and nothing to watch. The row's text says "Cloudflare certificate" in full. */
  cloudflare: ["up", "Cloudflare"],
  down: ["down", "Down"],
  expired: ["down", "Expired"],
  failed: ["down", "Not sent"],
  late: ["warn", "Late"],
  expiring: ["warn", "Expiring"],
  unreadable: ["warn", "Unreadable"],
  setup: ["warn", "Not set up"],
  flapping: ["warn", "Flapping"],
  deploying: ["off", "Deploying"],
  sending: ["off", "Sending"],
  off: ["off", "Off"],
  private: ["off", "Not public"],
  empty: ["off", "Empty"],
  skipped: ["off", "Skipped"],
  revoked: ["off", "Revoked"],
  signed_out: ["off", "Signed out"],
  paused: ["off", "Paused"],
  pending: ["off", "Waiting"],
  not_checked: ["off", "Waiting"],
} as const satisfies Record<string, readonly ["up" | "down" | "warn" | "off", string]>;

export type Status = keyof typeof CHIPS;

/** A state as a word on its colour. In a row on a phone only a dot is left; the word stays for screen readers. */
export function StatusChip({ status, label }: { status: Status; label?: string }) {
  const [tone, text] = CHIPS[status];
  return (
    <span className={`chip chip-${tone}`}>
      <span className="chip-text">{label ?? text}</span>
    </span>
  );
}
