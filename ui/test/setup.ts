import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

/** "Now" in every test, a Tuesday. Only Date is faked: timers run, so waitFor works as usual. */
export const NOW = Date.parse("2026-12-29T10:55:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  // jsdom has no layout to scroll. Browsers have begun to answer with a promise, which an effect must not return.
  vi.stubGlobal("scrollTo", vi.fn(async () => {}));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
