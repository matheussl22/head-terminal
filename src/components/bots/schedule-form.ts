import { msg } from "../../i18n";
import {
  BOT_SCHEDULE_MAX_MINUTES,
  BOT_SCHEDULE_MIN_MINUTES,
  type BotSchedule,
  type BotScheduleCadence,
  type BotScheduleReport,
} from "../../types/bots";
import { parseTime, WEEKDAYS } from "../../core/bot-schedule";

/** What the routine editor edits: a BotSchedule with every cadence's
 * fields side by side, so switching "A cada / Todo dia / Uma vez" back and
 * forth loses nothing. */
export interface ScheduleForm {
  title: string;
  prompt: string;
  kind: BotScheduleCadence["kind"];
  /** interval */
  minutes: number;
  /** interval: only on `days`, between `from` and `to`. */
  windowOn: boolean;
  /** interval (with the window) and daily. */
  days: number[];
  from: string;
  to: string;
  /** daily */
  time: string;
  /** once: `YYYY-MM-DDTHH:MM`, local, as <input type="datetime-local">. */
  onceAt: string;
  report: BotScheduleReport;
}

/** The interval chips: 15 min, 30 min, 1 h, 4 h. */
export const INTERVAL_PRESETS = [15, 30, 60, 240];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** A moment as <input type="datetime-local"> spells it. */
export function localDateTime(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A blank routine: every 30 minutes, weekdays 09:00–18:00 when the window
 * is turned on, daily at 09:00, once tomorrow at 09:00. */
export function emptyScheduleForm(now: number = Date.now()): ScheduleForm {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return {
    title: "",
    prompt: "",
    kind: "interval",
    minutes: 30,
    windowOn: false,
    days: [...WEEKDAYS],
    from: "09:00",
    to: "18:00",
    time: "09:00",
    onceAt: localDateTime(tomorrow.getTime()),
    report: "changes",
  };
}

export function formFromSchedule(schedule: BotSchedule, now: number = Date.now()): ScheduleForm {
  const form = { ...emptyScheduleForm(now), title: schedule.title, prompt: schedule.prompt, report: schedule.report };
  const cadence = schedule.cadence;
  form.kind = cadence.kind;
  if (cadence.kind === "interval") {
    form.minutes = cadence.minutes;
    form.windowOn = Boolean(cadence.from || cadence.to || (cadence.days && cadence.days.length < 7));
    if (cadence.days) form.days = [...cadence.days];
    if (cadence.from) form.from = cadence.from;
    if (cadence.to) form.to = cadence.to;
  } else if (cadence.kind === "daily") {
    form.time = cadence.time;
    form.days = [...cadence.days];
  } else {
    form.onceAt = localDateTime(cadence.at);
  }
  return form;
}

/** The cadence the form describes; main checks it again. */
export function cadenceFromForm(form: ScheduleForm): BotScheduleCadence | null {
  if (form.kind === "interval") {
    if (!Number.isInteger(form.minutes)) return null;
    return form.windowOn
      ? { kind: "interval", minutes: form.minutes, days: [...form.days].sort((a, b) => a - b), from: form.from, to: form.to }
      : { kind: "interval", minutes: form.minutes };
  }
  if (form.kind === "daily") {
    return { kind: "daily", time: form.time, days: [...form.days].sort((a, b) => a - b) };
  }
  const at = new Date(form.onceAt).getTime();
  return Number.isFinite(at) ? { kind: "once", at } : null;
}

/** What can be told before asking main. */
export function validateScheduleForm(form: ScheduleForm, now: number = Date.now()): string | null {
  const text = msg.main.bots;
  if (!form.title.trim()) return text.scheduleTitleRequired;
  if (!form.prompt.trim()) return text.schedulePromptRequired;
  if (form.kind === "interval") {
    if (!Number.isInteger(form.minutes) || form.minutes < BOT_SCHEDULE_MIN_MINUTES || form.minutes > BOT_SCHEDULE_MAX_MINUTES) {
      return text.scheduleInvalidInterval(BOT_SCHEDULE_MIN_MINUTES);
    }
    if (form.windowOn) {
      if (form.days.length === 0) return text.scheduleInvalidDays;
      const from = parseTime(form.from);
      const to = parseTime(form.to);
      if (from === null || to === null || from >= to) return text.scheduleInvalidWindow;
    }
  } else if (form.kind === "daily") {
    if (parseTime(form.time) === null) return text.scheduleInvalidTime;
    if (form.days.length === 0) return text.scheduleInvalidDays;
  } else {
    const at = new Date(form.onceAt).getTime();
    if (!Number.isFinite(at)) return text.scheduleInvalidTime;
    if (at <= now) return text.scheduleInPast;
  }
  return null;
}

/** The routine to save; `enabled`, `lastRun` and when it was made carry
 * over from the routine edited. */
export function scheduleFromForm(
  form: ScheduleForm,
  base: { id: string; botId: string; createdAt: number; enabled?: boolean },
): BotSchedule | null {
  const cadence = cadenceFromForm(form);
  if (!cadence) return null;
  return {
    id: base.id,
    botId: base.botId,
    title: form.title.trim(),
    prompt: form.prompt.trim(),
    cadence,
    report: form.report,
    enabled: base.enabled ?? true,
    createdAt: base.createdAt,
    createdBy: "user",
    nextRunAt: null,
  };
}

/** Toggles a day in a list, keeping it sorted. */
export function toggleDay(days: readonly number[], day: number): number[] {
  return (days.includes(day) ? days.filter((item) => item !== day) : [...days, day]).sort((a, b) => a - b);
}
