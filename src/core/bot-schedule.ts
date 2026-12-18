import {
  BOT_SCHEDULE_MAX_MINUTES,
  BOT_SCHEDULE_MIN_MINUTES,
  type BotScheduleCadence,
} from "../types/bots";

/**
 * When a routine runs next — pure, in the machine's local time, shared by
 * main (which schedules) and the renderer (which shows "próxima: 14:30").
 */

const MINUTE = 60_000;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS = [1, 2, 3, 4, 5];
/** A week and a day: enough to find the next allowed day of any week. */
const SEARCH_DAYS = 8;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/u;

/** "09:30" → minutes since midnight; null when it is not a time. */
export function parseTime(value: string | undefined): number | null {
  const match = typeof value === "string" ? TIME.exec(value) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Minutes since midnight → "09:30". */
export function formatTime(minutes: number): string {
  const hours = Math.floor(minutes / 60) % 24;
  return `${String(hours).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** The days a cadence runs on, sorted, without repeats; all of them when it
 * names none. */
export function cadenceDays(days: readonly number[] | undefined): number[] {
  const valid = [...new Set((days ?? []).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  return valid.length > 0 ? valid.sort((a, b) => a - b) : [...ALL_DAYS];
}

function atMinute(dayStart: Date, minutes: number): number {
  const at = new Date(dayStart);
  at.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return at.getTime();
}

function startOfDay(time: number, plusDays = 0): Date {
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + plusDays);
  return day;
}

/**
 * The first moment at or after `time` inside the window — on one of `days`,
 * between `from` and `to` — or `time` itself when there is no window.
 */
export function fitWindow(
  time: number,
  window: { days?: readonly number[]; from?: string; to?: string },
): number {
  const days = cadenceDays(window.days);
  const from = parseTime(window.from) ?? 0;
  const to = parseTime(window.to) ?? 24 * 60;
  for (let offset = 0; offset < SEARCH_DAYS; offset += 1) {
    const day = startOfDay(time, offset);
    if (!days.includes(day.getDay())) continue;
    const opens = atMinute(day, from);
    const closes = to >= 24 * 60 ? startOfDay(time, offset + 1).getTime() : atMinute(day, to);
    if (time < closes) return Math.max(time, opens);
  }
  return time;
}

/**
 * When a routine runs next, given that it is `now` and when it last
 * started (if ever):
 * - interval: `minutes` after the last run (now, when that is past — a
 *   routine the app was closed for runs once on opening), moved into its
 *   window;
 * - daily: the next `time` on one of its days, after `now`;
 * - once: its moment, unless it already ran; null after.
 */
export function nextRunAt(
  cadence: BotScheduleCadence,
  now: number,
  lastRunAt: number | null = null,
): number | null {
  switch (cadence.kind) {
    case "interval": {
      const minutes = Math.min(BOT_SCHEDULE_MAX_MINUTES, Math.max(BOT_SCHEDULE_MIN_MINUTES, cadence.minutes));
      const due = lastRunAt === null ? now : Math.max(now, lastRunAt + minutes * MINUTE);
      return fitWindow(due, cadence);
    }
    case "daily": {
      const time = parseTime(cadence.time);
      if (time === null) return null;
      const days = cadenceDays(cadence.days);
      for (let offset = 0; offset < SEARCH_DAYS; offset += 1) {
        const day = startOfDay(now, offset);
        if (!days.includes(day.getDay())) continue;
        const at = atMinute(day, time);
        if (at > now) return at;
      }
      return null;
    }
    case "once":
      return lastRunAt !== null && lastRunAt >= cadence.at ? null : cadence.at;
    default:
      return null;
  }
}

/** Every day, the weekdays, or some days: for the summary of a cadence. */
export function daysKind(days: readonly number[] | undefined): "all" | "weekdays" | "some" {
  const list = cadenceDays(days);
  if (list.length === 7) return "all";
  if (list.length === 5 && WEEKDAYS.every((day) => list.includes(day))) return "weekdays";
  return "some";
}
