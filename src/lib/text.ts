/**
 * Text from outside (names, a certificate's issuer) for a subject line or a lock screen: one line, no
 * control or bidirectional-override characters, which could make it read as something else, cut to
 * `max` characters.
 */
export function cleanText(value: string, max: number): string {
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

/** As `cleanText`, for text of several lines: those stay, with at most one empty line between two. */
export function cleanLines(value: string, max: number): string {
  const lines = value.split(/\r\n|[\n\r\u2028\u2029]/).map((line) => cleanText(line, max));
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
