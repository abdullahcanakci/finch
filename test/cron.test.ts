import { describe, expect, it } from "vitest";
import { CronError, nextOccurrence, parseCron, previousOccurrence } from "../src/lib/cron";

const next = (expression: string, after: string): string | null => {
  const time = nextOccurrence(parseCron(expression), Date.parse(after));
  return time === null ? null : new Date(time).toISOString().replace(":00.000Z", "Z");
};
const several = (expression: string, after: string, n: number): string[] => {
  const found: string[] = [];
  for (let from = after; found.length < n; from = found.at(-1)!) found.push(next(expression, from)!);
  return found;
};

describe("parseCron", () => {
  it("reads lists, ranges, steps and stars", () => {
    const cron = parseCron("0,30,45 8-18/5 */10 1-3,12 1-5");
    expect([...cron.minutes]).toEqual([0, 30, 45]);
    expect([...cron.hours]).toEqual([8, 13, 18]);
    expect([...cron.days]).toEqual([1, 11, 21, 31]);
    expect([...cron.months]).toEqual([1, 2, 3, 12]);
    expect([...cron.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("* * * * *").minutes.size).toBe(60);
    expect(parseCron("  5   4 * *\t* ").hours).toEqual(new Set([4]));
  });

  it("takes 0 and 7 as Sunday, also at the end of a range", () => {
    expect(parseCron("0 0 * * 0").weekdays).toEqual(new Set([0]));
    expect(parseCron("0 0 * * 7").weekdays).toEqual(new Set([0]));
    expect(parseCron("0 0 * * 5-7").weekdays).toEqual(new Set([5, 6, 0]));
    expect([...parseCron("0 0 * * *").weekdays]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // Not Sunday through 7: 0, 2, 4, 6 and for */7 only 0.
    expect([...parseCron("0 0 * * */2").weekdays]).toEqual([0, 2, 4, 6]);
    expect([...parseCron("0 0 * * */7").weekdays]).toEqual([0]);
  });

  it("refuses anything else", () => {
    for (const expression of [
      "", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 0 *", "* * * 13 *", "* * * * 8",
      "5-1 * * * *", "*/0 * * * *", "5/10 * * * *", "1,,2 * * * *", ",1 * * * *", "a * * * *", "* * * JAN *", "* * * * MON", "-1 * * * *",
      "1.5 * * * *", "1- * * * *", "*/ * * * *", "**  * * * *", "@daily", "* * L * *", "* * ? * *",
    ]) {
      expect(() => parseCron(expression), expression).toThrow(CronError);
    }
    expect(() => parseCron("* * * * 8")).toThrow("0 and 7 are both Sunday");
  });
});

describe("nextOccurrence", () => {
  it("is strictly after the given time, on a whole minute", () => {
    expect(next("0 2 * * *", "2027-03-01T01:59:59.999Z")).toBe("2027-03-01T02:00Z");
    expect(next("0 2 * * *", "2027-03-01T02:00:00.000Z")).toBe("2027-03-02T02:00Z");
    expect(next("0 2 * * *", "2027-03-01T02:00:30.000Z")).toBe("2027-03-02T02:00Z");
    expect(next("* * * * *", "2027-03-01T23:59:10.000Z")).toBe("2027-03-02T00:00Z");
  });

  it("goes through steps, ranges and lists", () => {
    expect(several("*/20 9-10 * * *", "2027-03-01T00:00Z", 7)).toEqual([
      "2027-03-01T09:00Z", "2027-03-01T09:20Z", "2027-03-01T09:40Z", "2027-03-01T10:00Z", "2027-03-01T10:20Z", "2027-03-01T10:40Z", "2027-03-02T09:00Z",
    ]);
    expect(several("15 0,12 * * *", "2027-03-01T00:15Z", 2)).toEqual(["2027-03-01T12:15Z", "2027-03-02T00:15Z"]);
  });

  it("skips weekends (1 March 2027 is a Monday) and finds Sunday as 0 and 7", () => {
    expect(several("0 2 * * 1-5", "2027-03-04T02:00Z", 2)).toEqual(["2027-03-05T02:00Z", "2027-03-08T02:00Z"]);
    expect(next("0 0 * * 0", "2027-03-01T00:00Z")).toBe("2027-03-07T00:00Z");
    expect(next("0 0 * * 7", "2027-03-01T00:00Z")).toBe("2027-03-07T00:00Z");
    expect(next("0 0 * * 1", "2027-03-01T00:00Z")).toBe("2027-03-08T00:00Z");
  });

  it("matches either day field when both are restricted", () => {
    // The 13th, and every Friday.
    expect(several("0 0 13 * 5", "2027-03-01T00:00Z", 4)).toEqual(["2027-03-05T00:00Z", "2027-03-12T00:00Z", "2027-03-13T00:00Z", "2027-03-19T00:00Z"]);
  });

  it("needs both when one is * or starts with it", () => {
    expect(several("0 0 13 * *", "2027-03-01T00:00Z", 2)).toEqual(["2027-03-13T00:00Z", "2027-04-13T00:00Z"]);
    // Odd days (1, 3, 5...) that are also Fridays.
    expect(several("0 0 */2 * 5", "2027-03-01T00:00Z", 2)).toEqual(["2027-03-05T00:00Z", "2027-03-19T00:00Z"]);
  });

  it("handles month ends, year ends and leap days", () => {
    expect(several("0 0 31 * *", "2027-03-31T00:00Z", 2)).toEqual(["2027-05-31T00:00Z", "2027-07-31T00:00Z"]);
    expect(next("0 0 1 1 *", "2027-01-01T00:00Z")).toBe("2028-01-01T00:00Z");
    expect(next("0 0 29 2 *", "2027-03-01T00:00Z")).toBe("2028-02-29T00:00Z");
    expect(next("0 0 29 2 *", "2096-03-01T00:00Z")).toBe("2104-02-29T00:00Z");
  });

  it("gives up on a date that never comes", () => {
    expect(next("0 0 30 2 *", "2027-03-01T00:00Z")).toBeNull();
    expect(next("0 0 31 4,6,9,11 *", "2027-03-01T00:00Z")).toBeNull();
  });
});

describe("previousOccurrence", () => {
  const previous = (expression: string, before: string) => {
    const time = previousOccurrence(parseCron(expression), Date.parse(before));
    return time === null ? null : new Date(time).toISOString();
  };
  it("is at or before the given time", () => {
    expect(previous("0 2 * * *", "2027-03-01T02:00:59.000Z")).toBe("2027-03-01T02:00:00.000Z");
    expect(previous("0 2 * * *", "2027-03-01T01:59:59.000Z")).toBe("2027-02-28T02:00:00.000Z");
    expect(previous("30 23 * * 5", "2027-03-01T00:00:00.000Z")).toBe("2027-02-26T23:30:00.000Z");
    expect(previous("0 0 29 2 *", "2027-03-01T00:00:00.000Z")).toBe("2024-02-29T00:00:00.000Z");
    expect(previous("0 0 30 2 *", "2027-03-01T00:00:00.000Z")).toBeNull();
  });
  it("is the other side of nextOccurrence", () => {
    for (const expression of ["*/7 3-5 * * *", "0 0 13 * 5", "15 0,12 1 */2 *"]) {
      const cron = parseCron(expression);
      let time = Date.parse("2027-03-01T00:00:00.000Z");
      for (let i = 0; i < 30; i++) {
        const next = nextOccurrence(cron, time)!;
        expect(previousOccurrence(cron, next)).toBe(next);
        if (i) expect(previousOccurrence(cron, next - 1)).toBe(time);
        time = next;
      }
    }
  });
});
