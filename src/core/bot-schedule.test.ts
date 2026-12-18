import { describe, expect, it } from "vitest";

import type { BotScheduleCadence } from "../types/bots";
import { cadenceDays, daysKind, fitWindow, formatTime, nextRunAt, parseTime } from "./bot-schedule";

// Local times, as the routines are: 2026-12-16 is a Wednesday.
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();

describe("bot schedule", () => {
  it("reads and writes times of day", () => {
    expect(parseTime("09:30")).toBe(570);
    expect(parseTime("24:00")).toBeNull();
    expect(parseTime("9:30")).toBeNull();
    expect(formatTime(570)).toBe("09:30");
    expect(cadenceDays([3, 1, 1, 9])).toEqual([1, 3]);
    expect(cadenceDays([])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(daysKind([1, 2, 3, 4, 5])).toBe("weekdays");
    expect(daysKind(undefined)).toBe("all");
    expect(daysKind([0, 6])).toBe("some");
  });

  it("runs an interval routine at once the first time, then every N minutes", () => {
    const cadence = { kind: "interval", minutes: 15 } as const;
    expect(nextRunAt(cadence, at(16, 10))).toBe(at(16, 10));
    expect(nextRunAt(cadence, at(16, 10, 5), at(16, 10))).toBe(at(16, 10, 15));
    // Overdue (the app was closed): once, now.
    expect(nextRunAt(cadence, at(17, 8), at(16, 10))).toBe(at(17, 8));
  });

  it("keeps an interval routine inside its days and hours", () => {
    const cadence = { kind: "interval", minutes: 30, days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00" } satisfies BotScheduleCadence;
    // Wednesday 17:50 → 18:20 is past closing: Thursday 09:00.
    expect(nextRunAt(cadence, at(16, 17, 55), at(16, 17, 50))).toBe(at(17, 9));
    // Friday evening → Monday 09:00.
    expect(nextRunAt(cadence, at(18, 20), at(18, 17, 59))).toBe(at(21, 9));
    // Early morning waits for the window to open.
    expect(fitWindow(at(16, 6), cadence)).toBe(at(16, 9));
  });

  it("runs a daily routine at its time on its days", () => {
    const weekdays: BotScheduleCadence = { kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5] };
    expect(nextRunAt(weekdays, at(16, 8))).toBe(at(16, 9));
    expect(nextRunAt(weekdays, at(16, 9))).toBe(at(17, 9));
    // Friday after nine → Monday.
    expect(nextRunAt(weekdays, at(18, 10))).toBe(at(21, 9));
    expect(nextRunAt({ kind: "daily", time: "bad", days: [] }, at(16, 8))).toBeNull();
  });

  it("runs a one-off routine once", () => {
    const once = { kind: "once", at: at(20, 14) } as const;
    expect(nextRunAt(once, at(16, 8))).toBe(at(20, 14));
    // Missed while closed: still due, so it runs on opening.
    expect(nextRunAt(once, at(21, 8))).toBe(at(20, 14));
    expect(nextRunAt(once, at(21, 8), at(20, 14))).toBeNull();
  });
});
