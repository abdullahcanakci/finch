import type { Context } from "hono";
import { AppError } from "../lib/util";
import type { ApiError } from "./types";

/** What the two HTTP APIs, the panel's and the scripts', have in common. */

export const errorBody = (code: string, message: string, details?: unknown): ApiError => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

/** A request's body as a JSON object; {} when there is none. */
export function parseObject(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppError(400, "invalid_json", "The request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError(400, "invalid_json", "The request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/** Errors in one shape. What is not an AppError is logged and not told. */
export function answerError(error: Error, c: Context): Response {
  if (error instanceof AppError) return c.json(errorBody(error.code, error.message, error.details), error.status);
  console.error("Unhandled API error", error);
  return c.json(errorBody("internal", "Something went wrong"), 500);
}
