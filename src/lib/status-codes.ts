/** Expected HTTP statuses as text: "200-299", "200, 204" or a mix. */
type Range = [low: number, high: number];

const PART = /^(\d{3})(?:\s*-\s*(\d{3}))?$/;

/** The ranges, or null when the text is not a valid list. */
export function parseStatuses(text: string): Range[] | null {
  const ranges: Range[] = [];
  for (const part of text.split(",")) {
    const match = PART.exec(part.trim());
    if (!match) return null;
    const low = Number(match[1]);
    const high = Number(match[2] ?? match[1]);
    if (low < 100 || high > 599 || low > high) return null;
    ranges.push([low, high]);
  }
  return ranges;
}

export const formatStatuses = (ranges: Range[]): string =>
  ranges.map(([low, high]) => (low === high ? `${low}` : `${low}-${high}`)).join(", ");

export const statusMatches = (ranges: Range[], status: number): boolean =>
  ranges.some(([low, high]) => status >= low && status <= high);
