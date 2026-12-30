import type { Env } from "../env";
import { type Input, onlyFields, text } from "../lib/input";
import { cleanText, escapeHtml } from "../lib/text";
import { badRequest } from "../lib/util";
import type { Alert } from "../services/alert-content";
import { type Channel, type Outcome, testAlert } from "./channel";

export interface EmailConfig {
  to: string;
  /** On a domain that is set up for Cloudflare Email Sending. */
  from: string;
}

const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

function address(value: unknown, what: string): string {
  const given = text(value, what, 254);
  if (!ADDRESS.test(given)) throw badRequest(`${what} is one bare address, e.g. alerts@finch.example`);
  return given;
}

/** The codes of docs/cloudflare-notes.md ("Email Sending") that another try cannot change, in words. */
const PERMANENT: Record<string, string> = {
  E_VALIDATION_ERROR: "Cloudflare rejected the message as invalid",
  E_SENDER_NOT_VERIFIED: "The sender address is not allowed",
  E_SENDER_DOMAIN_NOT_AVAILABLE: "The sender's domain is not available for Email Sending",
  E_SENDER_DOMAIN_NOT_CONFIGURED: "The sender's domain is not set up for Email Sending",
  E_RECIPIENT_NOT_ALLOWED: "Cloudflare does not allow sending to this recipient",
  E_RECIPIENT_PLAN_RESTRICTED: "The account's plan does not allow sending to this recipient",
  E_RECIPIENT_SUPPRESSED: "The recipient is on Cloudflare's suppression list",
  E_ACCOUNT_SUSPENDED: "Email Sending is paused for the account",
  E_CONTENT_TOO_LARGE: "The message is too large",
};

/** Those that pass, or may. A code that is in neither list is tried again too: the tries are few. */
const TEMPORARY: Record<string, string> = {
  E_EMAIL_SENDING_NOT_READY: "Email Sending is still being set up for the sender's domain",
  E_DELIVERY_FAILED: "Cloudflare could not deliver the message",
  E_RATE_LIMIT_EXCEEDED: "Cloudflare's sending rate limit was reached",
  E_INTERNAL_SERVER_ERROR: "Email Sending is temporarily unavailable",
};

/** Passes, but not within the minutes that a retry waits. */
const DAILY_LIMIT = "E_DAILY_LIMIT_EXCEEDED";

function failure(error: unknown): Outcome {
  const given = (error as { code?: unknown } | null)?.code;
  // Repeated only when it looks like one of Cloudflare's codes. Its message is not: it can quote addresses.
  const code = typeof given === "string" && /^E_[A-Z0-9_]{1,60}$/.test(given) ? given : null;
  // A TypeError too. It is documented for a malformed message, but Finch builds the message and checked
  // the addresses, so something passing is as likely, and a recovery is announced only once.
  if (code === null) return { status: "retry", error: "Email Sending did not take the message" };
  if (code === DAILY_LIMIT) return { status: "later", error: `Cloudflare's daily sending limit was reached (${code})` };
  if (code in PERMANENT) return { status: "failed", error: `${PERMANENT[code]} (${code})` };
  return { status: "retry", error: `${TEMPORARY[code] ?? "Cloudflare did not send the message"} (${code})` };
}

/** The panel's address, for links; null when PUBLIC_ORIGIN is not set, as a scheduled run cannot know it. */
function origin(env: Env): string | null {
  try {
    const url = new URL(env.PUBLIC_ORIGIN ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function formatEmail(alert: Alert, panel: string | null): { subject: string; text: string; html: string } {
  const link = panel === null ? null : `${panel}${alert.path}`;
  return {
    subject: cleanText(alert.title, 200),
    text: `${alert.body}\n\n${link ?? `In Finch: ${alert.path}`}\n`,
    html: `<p>${escapeHtml(alert.body)}</p>\n<p>${link === null ? `In Finch: ${escapeHtml(alert.path)}` : `<a href="${escapeHtml(link)}">Open in Finch</a>`}</p>\n`,
  };
}

/** Alert email through Cloudflare Email Sending. */
export const email: Channel<EmailConfig> = {
  missing: (env) => (env.EMAIL ? [] : ["EMAIL"]),

  validate(config: Input) {
    onlyFields(config, ["to", "from"], "An email channel");
    return { to: address(config.to, "The recipient (to)"), from: address(config.from, "The sender (from)") };
  },

  async send({ to, from }, alert, env) {
    try {
      await env.EMAIL.send({ to, from: { email: from, name: "Finch" }, ...formatEmail(alert, origin(env)) });
      return { status: "sent" };
    } catch (error) {
      return failure(error);
    }
  },

  test: (config, env, context) => email.send(config, testAlert((context?.now ?? Date.now)()), env, context),
};
