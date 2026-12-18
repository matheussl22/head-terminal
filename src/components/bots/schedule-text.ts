import { cadenceDays, daysKind } from "../../core/bot-schedule";
import { getLocale } from "../../i18n";
import { msg } from "../../i18n";
import type { BotSchedule, BotScheduleCadence } from "../../types/bots";

/**
 * How a routine reads on screen: "a cada 30 min · dias úteis, 09:00–18:00",
 * "próxima hoje 14:30", "14:00 · nada novo".
 */

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function clock(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** "hoje 14:30", "amanhã 09:00", "sex., 20/12 14:00". */
export function formatWhen(time: number, now: number = Date.now()): string {
  const date = new Date(time);
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameDay(date, today)) return `${msg.bots.schedules.today} ${clock(date)}`;
  if (sameDay(date, tomorrow)) return `${msg.bots.schedules.tomorrow} ${clock(date)}`;
  const day = new Intl.DateTimeFormat(getLocale(), { weekday: "short", day: "2-digit", month: "2-digit" }).format(date);
  return `${day} ${clock(date)}`;
}

/** "dias úteis", "todo dia", "seg, qua, sex". */
export function daysText(days: readonly number[] | undefined): string {
  switch (daysKind(days)) {
    case "all":
      return msg.bots.schedules.daysAll;
    case "weekdays":
      return msg.bots.schedules.daysWeekdays;
    default:
      return cadenceDays(days)
        .map((day) => msg.bots.schedules.dayNames[day].slice(0, 3))
        .join(", ");
  }
}

/** "a cada 30 min · dias úteis, 09:00–18:00", "dias úteis às 09:00". */
export function cadenceText(cadence: BotScheduleCadence, now: number = Date.now()): string {
  const text = msg.bots.schedules;
  switch (cadence.kind) {
    case "interval": {
      const every = text.everyMinutes(cadence.minutes);
      if (cadence.from && cadence.to) return `${every} · ${text.windowText(daysText(cadence.days), cadence.from, cadence.to)}`;
      if (cadence.days && cadence.days.length < 7) return `${every} · ${daysText(cadence.days)}`;
      return every;
    }
    case "daily":
      return text.dailyAt(daysText(cadence.days), cadence.time);
    case "once":
      return text.onceAt(formatWhen(cadence.at, now));
    default:
      return "";
  }
}

/** The routine's last run, in a line; null before the first. */
export function lastRunText(schedule: BotSchedule, now: number = Date.now()): string | null {
  const run = schedule.lastRun;
  if (!run) return null;
  if (run.status === "running") return msg.bots.schedules.last.running;
  const when = formatWhen(run.finishedAt ?? run.at, now);
  return msg.bots.schedules.last[run.status](when);
}

/** "próxima hoje 14:30", "pausada". */
export function nextRunText(schedule: BotSchedule, now: number = Date.now()): string {
  if (!schedule.enabled || schedule.nextRunAt === null) return msg.bots.schedules.paused;
  return msg.bots.schedules.next(formatWhen(schedule.nextRunAt, now));
}
