import { useId, useMemo, useRef, useState } from "react";

import { nextRunAt } from "../../core/bot-schedule";
import { botsErrorMessage, selectBotSchedules, useBotsStore } from "../../core/bots-store";
import { confirmInApp } from "../../core/confirm-dialog";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  BOT_SCHEDULE_PROMPT_MAX_LENGTH,
  BOT_SCHEDULE_TITLE_MAX_LENGTH,
  type BotConfig,
  type BotSchedule,
  type BotsState,
} from "../../types/bots";
import { IconPause, IconPencil, IconPlay, IconPlus, IconRoutine, IconTrash } from "../ui/Icons";
import { useNow } from "./BotActivity";
import { Markdown } from "./Markdown";
import {
  INTERVAL_PRESETS,
  cadenceFromForm,
  emptyScheduleForm,
  formFromSchedule,
  scheduleFromForm,
  toggleDay,
  validateScheduleForm,
  type ScheduleForm,
} from "./schedule-form";
import { cadenceText, formatWhen, lastRunText, nextRunText } from "./schedule-text";

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
/** The week as the user reads it: Monday first. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

/** The seven day toggles, with "todo dia" / "dias úteis" shortcuts. */
function DayPicker({ days, onChange, label }: { days: number[]; onChange: (days: number[]) => void; label: string }) {
  const same = (list: number[]) => list.length === days.length && list.every((day) => days.includes(day));
  return (
    <div className="schedule-days" role="group" aria-label={label}>
      <div className="schedule-days__week">
        {WEEK_ORDER.map((day) => (
          <button
            key={day}
            type="button"
            className={`schedule-days__day${days.includes(day) ? " schedule-days__day--on" : ""}`}
            aria-pressed={days.includes(day)}
            title={msg.bots.schedules.dayNames[day]}
            onClick={() => onChange(toggleDay(days, day))}
          >
            {msg.bots.schedules.dayShort[day]}
          </button>
        ))}
      </div>
      <div className="schedule-days__shortcuts">
        <button
          type="button"
          className={`bots-chip${same(ALL_DAYS) ? " bots-chip--on" : ""}`}
          onClick={() => onChange([...ALL_DAYS])}
        >
          {msg.bots.schedules.allDays}
        </button>
        <button
          type="button"
          className={`bots-chip${same(WEEKDAYS) ? " bots-chip--on" : ""}`}
          onClick={() => onChange([...WEEKDAYS])}
        >
          {msg.bots.schedules.weekdays}
        </button>
      </div>
    </div>
  );
}

/** "A cada": the common intervals as chips, any other in minutes or hours. */
function IntervalPicker({ minutes, onChange }: { minutes: number; onChange: (minutes: number) => void }) {
  const preset = INTERVAL_PRESETS.includes(minutes);
  const [custom, setCustom] = useState(!preset);
  const inHours = minutes % 60 === 0 && minutes >= 60;
  const [unit, setUnit] = useState<"min" | "h">(inHours ? "h" : "min");
  const value = unit === "h" ? minutes / 60 : minutes;
  return (
    <div className="schedule-interval">
      <div className="schedule-interval__chips">
        {INTERVAL_PRESETS.map((option) => (
          <button
            key={option}
            type="button"
            className={`bots-chip${!custom && minutes === option ? " bots-chip--on" : ""}`}
            onClick={() => {
              setCustom(false);
              onChange(option);
            }}
          >
            {option % 60 === 0 ? `${option / 60} ${msg.bots.schedules.hours}` : `${option} ${msg.bots.schedules.minutes}`}
          </button>
        ))}
        <button
          type="button"
          className={`bots-chip${custom ? " bots-chip--on" : ""}`}
          onClick={() => setCustom(true)}
        >
          {msg.bots.schedules.custom}
        </button>
      </div>
      {custom && (
        <div className="schedule-interval__custom">
          <input
            type="number"
            className="bots-input schedule-interval__number"
            data-testid="schedule-minutes"
            min={1}
            step={1}
            value={Number.isFinite(value) ? value : ""}
            onChange={(event) => {
              const next = Math.round(Number(event.target.value));
              onChange(unit === "h" ? next * 60 : next);
            }}
          />
          <select
            className="bots-input schedule-interval__unit"
            value={unit}
            onChange={(event) => {
              const next = event.target.value === "h" ? "h" : "min";
              setUnit(next);
              onChange(next === "h" ? Math.max(1, Math.round(minutes / 60)) * 60 : minutes);
            }}
          >
            <option value="min">{msg.bots.schedules.minutes}</option>
            <option value="h">{msg.bots.schedules.hours}</option>
          </select>
        </div>
      )}
    </div>
  );
}

/** The form of one routine, new or edited, in place of its card. */
function ScheduleEditor({
  bot,
  schedule,
  onDone,
}: {
  bot: BotConfig;
  schedule?: BotSchedule;
  onDone: () => void;
}) {
  const fieldId = useId();
  const [form, setForm] = useState<ScheduleForm>(() => (schedule ? formFromSchedule(schedule) : emptyScheduleForm()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newIdRef = useRef<string>(crypto.randomUUID());
  const createdAtRef = useRef<number>(Date.now());
  const now = useNow(true);
  const id = (name: string) => `${fieldId}-${name}`;

  const update = (patch: Partial<ScheduleForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setError(null);
  };

  // When it would run first with what is on the form now.
  const preview = useMemo(() => {
    const cadence = cadenceFromForm(form);
    if (!cadence || validateScheduleForm(form, now)) return null;
    return nextRunAt(cadence, now, null);
  }, [form, now]);

  const save = async () => {
    const problem = validateScheduleForm(form);
    if (problem) {
      setError(problem);
      return;
    }
    const value = scheduleFromForm(form, {
      id: schedule?.id ?? newIdRef.current,
      botId: bot.id,
      createdAt: schedule?.createdAt ?? createdAtRef.current,
      enabled: schedule?.enabled ?? true,
    });
    if (!value) return;
    setSaving(true);
    try {
      await useBotsStore.getState().saveSchedule(value);
      onDone();
    } catch (saveError) {
      setError(botsErrorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="schedule-editor"
      data-testid="schedule-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h4 className="schedule-editor__title">
        {schedule ? msg.bots.schedules.formEdit : msg.bots.schedules.formNew}
      </h4>
      <div className="bots-field">
        <label htmlFor={id("title")}>{msg.bots.schedules.name}</label>
        <input
          id={id("title")}
          data-testid="schedule-title"
          className="bots-input"
          value={form.title}
          maxLength={BOT_SCHEDULE_TITLE_MAX_LENGTH}
          placeholder={msg.bots.schedules.namePlaceholder}
          onChange={(event) => update({ title: event.target.value })}
        />
      </div>
      <div className="bots-field">
        <label htmlFor={id("prompt")}>{msg.bots.schedules.prompt}</label>
        <textarea
          id={id("prompt")}
          data-testid="schedule-prompt"
          className="bots-input bots-textarea schedule-editor__prompt"
          value={form.prompt}
          rows={5}
          maxLength={BOT_SCHEDULE_PROMPT_MAX_LENGTH}
          placeholder={msg.bots.schedules.promptPlaceholder}
          onChange={(event) => update({ prompt: event.target.value })}
        />
        <small className="bots-hint">{msg.bots.schedules.promptHint}</small>
      </div>

      <div className="bots-field">
        <span className="bots-field__label" id={id("when")}>
          {msg.bots.schedules.when}
        </span>
        <div className="bots-segmented" role="radiogroup" aria-labelledby={id("when")}>
          {(["interval", "daily", "once"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={form.kind === kind}
              data-testid={`schedule-kind-${kind}`}
              className={`bots-segmented__option${form.kind === kind ? " bots-segmented__option--active" : ""}`}
              onClick={() => update({ kind })}
            >
              {msg.bots.schedules.kind[kind]}
            </button>
          ))}
        </div>

        {form.kind === "interval" && (
          <div className="schedule-editor__group">
            <IntervalPicker minutes={form.minutes} onChange={(minutes) => update({ minutes })} />
            <label className="schedule-editor__check">
              <input
                type="checkbox"
                checked={form.windowOn}
                onChange={(event) => update({ windowOn: event.target.checked })}
              />
              <span>{msg.bots.schedules.window}</span>
            </label>
            {form.windowOn && (
              <div className="schedule-editor__window">
                <DayPicker days={form.days} onChange={(days) => update({ days })} label={msg.bots.schedules.days} />
                <div className="schedule-editor__hours">
                  <span>{msg.bots.schedules.from}</span>
                  <input
                    type="time"
                    className="bots-input schedule-editor__time"
                    value={form.from}
                    onChange={(event) => update({ from: event.target.value })}
                  />
                  <span>{msg.bots.schedules.to}</span>
                  <input
                    type="time"
                    className="bots-input schedule-editor__time"
                    value={form.to}
                    onChange={(event) => update({ to: event.target.value })}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {form.kind === "daily" && (
          <div className="schedule-editor__group">
            <div className="schedule-editor__hours">
              <span>{msg.bots.schedules.time}</span>
              <input
                type="time"
                className="bots-input schedule-editor__time"
                data-testid="schedule-time"
                value={form.time}
                onChange={(event) => update({ time: event.target.value })}
              />
            </div>
            <DayPicker days={form.days} onChange={(days) => update({ days })} label={msg.bots.schedules.days} />
          </div>
        )}

        {form.kind === "once" && (
          <div className="schedule-editor__group">
            <input
              type="datetime-local"
              className="bots-input"
              aria-label={msg.bots.schedules.date}
              value={form.onceAt}
              onChange={(event) => update({ onceAt: event.target.value })}
            />
          </div>
        )}
      </div>

      <div className="bots-field">
        <span className="bots-field__label" id={id("report")}>
          {msg.bots.schedules.report}
        </span>
        <div className="bots-segmented bots-segmented--two" role="radiogroup" aria-labelledby={id("report")}>
          {(["changes", "always"] as const).map((report) => (
            <button
              key={report}
              type="button"
              role="radio"
              aria-checked={form.report === report}
              className={`bots-segmented__option${form.report === report ? " bots-segmented__option--active" : ""}`}
              onClick={() => update({ report })}
            >
              {report === "changes" ? msg.bots.schedules.reportChanges : msg.bots.schedules.reportAlways}
            </button>
          ))}
        </div>
        <small className="bots-hint">
          {form.report === "changes" ? msg.bots.schedules.reportChangesHint : msg.bots.schedules.reportAlwaysHint}
        </small>
      </div>

      <p className="schedule-editor__preview" data-testid="schedule-preview">
        <IconRoutine size={12} />
        <span>
          {preview === null ? msg.bots.schedules.previewNone : msg.bots.schedules.preview(formatWhen(preview, now))}
        </span>
      </p>

      {error && (
        <div className="bots-alert bots-alert--danger" role="alert">
          <span>{error}</span>
        </div>
      )}
      <div className="bot-editor__actions">
        <span className="bot-editor__spacer" />
        <button type="button" className="bots-button" onClick={onDone} disabled={saving}>
          {msg.bots.schedules.cancel}
        </button>
        <button
          type="submit"
          className="bots-button bots-button--primary"
          data-testid="schedule-save"
          disabled={saving}
        >
          {saving ? msg.bots.schedules.saving : schedule ? msg.bots.schedules.save : msg.bots.schedules.create}
        </button>
      </div>
    </form>
  );
}

/** One routine: what it does, when it runs next, what its last run found. */
function ScheduleCard({ schedule, onEdit }: { schedule: BotSchedule; onEdit: () => void }) {
  const now = useNow(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const running = schedule.lastRun?.status === "running";
  const last = lastRunText(schedule, now);
  const status = schedule.lastRun?.status;

  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (actionError) {
      setError(botsErrorMessage(actionError));
    } finally {
      setBusy(false);
    }
  };

  const toggle = () =>
    act(() => useBotsStore.getState().saveSchedule({ ...schedule, enabled: !schedule.enabled }));

  const remove = async () => {
    const ok = await confirmInApp({
      title: msg.bots.schedules.deleteTitle(schedule.title),
      message: msg.bots.schedules.deleteMessage,
      confirmLabel: msg.bots.schedules.delete,
      cancelLabel: msg.bots.schedules.cancel,
      danger: true,
    });
    if (ok) await act(() => useBotsStore.getState().deleteSchedule(schedule.id));
  };

  return (
    <li
      className={`schedule-card${schedule.enabled ? "" : " schedule-card--paused"}${running ? " schedule-card--running" : ""}`}
      data-testid="schedule-card"
      data-schedule-id={schedule.id}
      data-enabled={String(schedule.enabled)}
    >
      <div className="schedule-card__head">
        <IconRoutine size={13} className="schedule-card__icon" />
        <strong className="schedule-card__title" title={schedule.title}>
          {schedule.title}
        </strong>
        <button
          type="button"
          role="switch"
          aria-checked={schedule.enabled}
          className={`schedule-switch${schedule.enabled ? " schedule-switch--on" : ""}`}
          title={schedule.enabled ? msg.bots.schedules.pause : msg.bots.schedules.resume}
          aria-label={schedule.enabled ? msg.bots.schedules.pause : msg.bots.schedules.resume}
          data-testid="schedule-toggle"
          disabled={busy}
          onClick={() => void toggle()}
        >
          <span className="schedule-switch__knob" />
        </button>
      </div>
      <p className="schedule-card__cadence">{cadenceText(schedule.cadence, now)}</p>
      <p className="schedule-card__meta">
        <span className={schedule.enabled ? "schedule-card__next" : "schedule-card__paused"}>
          {nextRunText(schedule, now)}
        </span>
        <span aria-hidden>·</span>
        <span>{schedule.report === "changes" ? msg.bots.schedules.reportChanges : msg.bots.schedules.reportAlways}</span>
        {schedule.createdBy === "master" && (
          <>
            <span aria-hidden>·</span>
            <span>{msg.bots.schedules.byMaster}</span>
          </>
        )}
      </p>
      <p className={`schedule-card__last${status ? ` schedule-card__last--${status}` : ""}`}>
        <span className="schedule-card__dot" aria-hidden />
        {last ?? msg.bots.schedules.never}
        {schedule.lastRun?.summary && (status === "alert" || status === "error") && (
          <button type="button" className="bot-link-button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            {open ? msg.bots.task.seeLess : msg.bots.task.seeMore}
          </button>
        )}
      </p>
      {open && schedule.lastRun?.summary && (
        <div className="schedule-card__summary">
          <Markdown text={schedule.lastRun.summary} />
        </div>
      )}
      {error && <p className="bot-inline-error">{error}</p>}
      <div className="schedule-card__actions">
        <button
          type="button"
          className="bots-button bots-button--ghost"
          data-testid="schedule-run"
          disabled={busy || running}
          onClick={() => void act(() => useBotsStore.getState().runScheduleNow(schedule.id))}
        >
          {running ? <IconPause size={12} /> : <IconPlay size={12} />}
          <span>{running ? msg.bots.schedules.running : msg.bots.schedules.runNow}</span>
        </button>
        <button type="button" className="bots-button bots-button--ghost" data-testid="schedule-edit" onClick={onEdit}>
          <IconPencil size={12} />
          <span>{msg.bots.schedules.edit}</span>
        </button>
        <span className="bot-editor__spacer" />
        <button
          type="button"
          className="bot-icon-button bot-icon-button--danger"
          data-testid="schedule-delete"
          title={msg.bots.schedules.delete}
          aria-label={msg.bots.schedules.delete}
          disabled={busy}
          onClick={() => void remove()}
        >
          <IconTrash size={12} />
        </button>
      </div>
    </li>
  );
}

/**
 * A bot's routines, under its settings: each one's cadence, next run and
 * last finding, with pause, run now, edit and delete; and the form for a
 * new one — kept to what anyone reads at a glance ("a cada 30 min, dias
 * úteis 09:00–18:00", "só novidades").
 */
export function BotSchedules({ bot, state }: { bot: BotConfig; state: BotsState }) {
  useLocale();
  const schedules = selectBotSchedules(state, bot.id);
  const [editing, setEditing] = useState<string | null>(null);
  const editingSchedule = schedules.find((schedule) => schedule.id === editing);

  return (
    <section className="bot-schedules" data-testid="bot-schedules" id={`bot-schedules-${bot.id}`}>
      <header className="bot-schedules__head">
        <span className="bots-section-label bot-schedules__label">
          <IconRoutine size={11} />
          {msg.bots.schedules.title}
        </span>
        {editing === null && (
          <button
            type="button"
            className="bots-button bots-button--ghost"
            data-testid="schedule-add"
            onClick={() => setEditing("new")}
          >
            <IconPlus size={12} />
            <span>{msg.bots.schedules.add}</span>
          </button>
        )}
      </header>
      <p className="bots-hint">{schedules.length === 0 && editing !== "new" ? msg.bots.schedules.empty : msg.bots.schedules.hint}</p>
      {editing === "new" && <ScheduleEditor bot={bot} onDone={() => setEditing(null)} />}
      {schedules.length > 0 && (
        <ul className="bot-schedules__list">
          {schedules.map((schedule) =>
            editingSchedule?.id === schedule.id ? (
              <li key={schedule.id} className="bot-schedules__editing">
                <ScheduleEditor bot={bot} schedule={schedule} onDone={() => setEditing(null)} />
              </li>
            ) : (
              <ScheduleCard key={schedule.id} schedule={schedule} onEdit={() => setEditing(schedule.id)} />
            ),
          )}
        </ul>
      )}
    </section>
  );
}
