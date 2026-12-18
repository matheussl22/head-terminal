import { describe, expect, it } from "vitest";

import type { BotSchedule } from "../../types/bots";
import {
  cadenceFromForm,
  emptyScheduleForm,
  formFromSchedule,
  localDateTime,
  scheduleFromForm,
  toggleDay,
  validateScheduleForm,
} from "./schedule-form";
import { cadenceText, daysText, formatWhen, lastRunText, nextRunText } from "./schedule-text";

// 2026-12-16 is a Wednesday.
const NOW = new Date(2026, 11, 16, 10, 0).getTime();

const ROUTINE: BotSchedule = {
  id: "s1",
  botId: "c1",
  title: "Vigiar PRs",
  prompt: "Veja os PRs.",
  cadence: { kind: "interval", minutes: 30, days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00" },
  report: "changes",
  enabled: true,
  createdAt: 1,
  nextRunAt: new Date(2026, 11, 16, 10, 30).getTime(),
};

describe("schedule form", () => {
  it("starts blank, every 30 min, and asks for a name and a task first", () => {
    const form = emptyScheduleForm(NOW);
    expect(form.kind).toBe("interval");
    expect(form.minutes).toBe(30);
    expect(form.onceAt).toBe("2026-12-17T09:00");
    expect(validateScheduleForm(form, NOW)).toBe("Dê um nome à rotina.");
    expect(validateScheduleForm({ ...form, title: "x" }, NOW)).toBe("Diga o que o bot deve fazer em cada execução.");
    expect(validateScheduleForm({ ...form, title: "x", prompt: "y" }, NOW)).toBeNull();
  });

  it("refuses what would never run", () => {
    const form = { ...emptyScheduleForm(NOW), title: "x", prompt: "y" };
    expect(validateScheduleForm({ ...form, minutes: 2 }, NOW)).toContain("5");
    expect(validateScheduleForm({ ...form, windowOn: true, days: [] }, NOW)).toBeTruthy();
    expect(validateScheduleForm({ ...form, windowOn: true, from: "18:00", to: "09:00" }, NOW)).toBeTruthy();
    expect(validateScheduleForm({ ...form, kind: "daily", time: "" }, NOW)).toBeTruthy();
    expect(validateScheduleForm({ ...form, kind: "once", onceAt: localDateTime(NOW - 60_000) }, NOW)).toBeTruthy();
  });

  it("round-trips a routine, keeping every cadence's fields while switching", () => {
    const form = formFromSchedule(ROUTINE, NOW);
    expect(form).toMatchObject({ kind: "interval", minutes: 30, windowOn: true, from: "09:00", to: "18:00" });
    expect(cadenceFromForm(form)).toEqual(ROUTINE.cadence);
    // Switching to daily and back loses nothing.
    expect(cadenceFromForm({ ...form, kind: "daily" })).toEqual({ kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5] });
    expect(cadenceFromForm({ ...form, windowOn: false })).toEqual({ kind: "interval", minutes: 30 });

    const saved = scheduleFromForm({ ...form, title: "  PRs  " }, { id: "s1", botId: "c1", createdAt: 1, enabled: false });
    expect(saved).toMatchObject({ id: "s1", title: "PRs", enabled: false, createdBy: "user" });
    expect(toggleDay([1, 3], 2)).toEqual([1, 2, 3]);
    expect(toggleDay([1, 2, 3], 2)).toEqual([1, 3]);
  });
});

describe("schedule text", () => {
  it("tells a cadence in plain words", () => {
    expect(cadenceText(ROUTINE.cadence, NOW)).toBe("a cada 30 min · dias úteis, 09:00–18:00");
    expect(cadenceText({ kind: "interval", minutes: 120 }, NOW)).toBe("a cada 2 h");
    expect(cadenceText({ kind: "daily", time: "08:00", days: [0, 1, 2, 3, 4, 5, 6] }, NOW)).toBe("todo dia às 08:00");
    expect(daysText([1, 3, 5])).toBe("seg, qua, sex");
    expect(formatWhen(new Date(2026, 11, 16, 14, 5).getTime(), NOW)).toBe("hoje 14:05");
    expect(formatWhen(new Date(2026, 11, 17, 9, 0).getTime(), NOW)).toBe("amanhã 09:00");
  });

  it("tells the next and the last run", () => {
    expect(nextRunText(ROUTINE, NOW)).toBe("próxima hoje 10:30");
    expect(nextRunText({ ...ROUTINE, enabled: false }, NOW)).toBe("pausada");
    expect(lastRunText(ROUTINE, NOW)).toBeNull();
    expect(lastRunText({ ...ROUTINE, lastRun: { at: NOW - 1000, finishedAt: NOW - 500, status: "quiet" } }, NOW)).toBe(
      "hoje 09:59 · nada novo",
    );
    expect(lastRunText({ ...ROUTINE, lastRun: { at: NOW, status: "running" } }, NOW)).toBe("rodando agora");
  });
});
