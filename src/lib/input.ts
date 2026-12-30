import { badRequest } from "./util";

/** Checks on what a caller sent. Services take `unknown` fields and use these, so every surface validates alike. */
export type Input = Record<string, unknown>;

/** A misspelt or misplaced field is an error, not a setting that silently did nothing. */
export function onlyFields(input: Input, allowed: readonly string[], what: string): void {
  const extra = Object.keys(input).filter((key) => input[key] !== undefined && !allowed.includes(key));
  if (extra.length) throw badRequest(`${what} has no field ${extra.map((key) => `"${key.slice(0, 40)}"`).join(", ")}`);
}

export function text(value: unknown, what: string, max: number): string {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw badRequest(`${what} is required`);
  if (result.length > max) throw badRequest(`${what} is at most ${max} characters`);
  return result;
}

/** As `text`, with null, undefined and "" meaning none. */
export const optionalText = (value: unknown, what: string, max: number): string | null =>
  value === null || value === undefined || value === "" ? null : text(value, what, max);

export function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw badRequest(`${what} is true or false`);
  return value;
}

export function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${what} is a whole number from ${min} to ${max}`);
  }
  return value;
}

export function oneOf<T extends string | number>(value: unknown, options: readonly T[], what: string): T {
  if (!options.includes(value as T)) throw badRequest(`${what} is one of ${options.join(", ")}`);
  return value as T;
}

/** Days before an expiry, as a list without repeats, most first. */
export function dayList(value: unknown, what: string): number[] {
  if (!Array.isArray(value) || !value.length || value.length > 10) throw badRequest(`${what} is a list of 1 to 10 numbers of days`);
  return [...new Set(value.map((day) => integer(day, `Each of ${what}`, 1, 90)))].sort((a, b) => b - a);
}
