import { expect, test } from "bun:test";
import { formatHistoryRelativeTime } from "./formatting";

const NOW = Date.parse("2026-01-02T12:00:00Z");
/** The label of a commit made this many seconds before `NOW`; negative is after it. */
const ageTest = (seconds: number) =>
  formatHistoryRelativeTime(new Date(NOW - seconds * 1_000).toISOString(), NOW);

test("a commit from the last minute is from just now, also when history's clock lags behind it", () => {
  for (const seconds of [59, 1, 0, -1, -59])
    expect(ageTest(seconds), `${seconds}`).toBe("just now");
});

test("older commits, and ones really dated ahead, say how far", () => {
  expect(ageTest(60)).toBe("1 minute ago");
  expect(ageTest(2 * 3_600)).toBe("2 hours ago");
  expect(ageTest(-60)).toBe("in 1 minute");
  expect(ageTest(-3 * 86_400)).toBe("in 3 days");
});
