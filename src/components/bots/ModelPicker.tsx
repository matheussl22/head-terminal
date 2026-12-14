import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { botsErrorMessage, modelCatalogKey, useBotsStore } from "../../core/bots-store";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  BOT_MODEL_MAX_LENGTH,
  BOT_MODEL_PATTERN,
  type BotEngine,
  type BotModelCatalog,
} from "../../types/bots";
import { IconCheck, IconChevronDown } from "../ui/Icons";
import {
  defaultEffortFor,
  effortLabel,
  effortsFor,
  findModel,
  modelLabel,
  reconcileEffort,
} from "./bot-models";
import { BotEngineIcon } from "./BotEngineIcon";

export interface ModelChoice {
  /** Empty: the account's default model. */
  model: string;
  /** Empty: the model's default reasoning level. */
  effort: string;
}

type CatalogStatus = "loading" | "ready" | "failed";

/**
 * The account's models, from the store's cache while main reads them again.
 * Read once when shown and again when the picker opens (the CLI's config may
 * have changed meanwhile). Never blocks: without a catalog the picker still
 * takes a typed model and Claude's fixed levels.
 */
function useModelCatalog(engine: BotEngine, accountId: string, refreshKey: number) {
  const key = modelCatalogKey(engine, accountId);
  const catalog = useBotsStore((store) => store.modelCatalogs[key] ?? null);
  const [status, setStatus] = useState<CatalogStatus>(catalog ? "ready" : "loading");
  const [failure, setFailure] = useState("");

  useEffect(() => {
    let cancelled = false;
    const cached = Boolean(useBotsStore.getState().modelCatalogs[key]);
    setStatus(cached ? "ready" : "loading");
    useBotsStore
      .getState()
      .loadModelCatalog(engine, accountId)
      .then(() => {
        if (!cancelled) {
          setStatus("ready");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && !cached) {
          setFailure(botsErrorMessage(error));
          setStatus("failed");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, engine, key, refreshKey]);

  return { catalog, status, failure };
}

/** "GPT-6.3-Astra · Alto", "Padrão (Opus 5.5) · Muito alto": what the
 * trigger says, defaults spelled out. */
export function modelChoiceLabel(
  catalog: BotModelCatalog | null,
  choice: ModelChoice,
): string {
  const defaultModel = catalog?.defaultModel ?? "";
  const modelText = choice.model
    ? modelLabel(catalog, choice.model)
    : msg.bots.picker.defaultModel(defaultModel ? modelLabel(catalog, defaultModel) : "");
  const level = choice.effort || defaultEffortFor(catalog, choice.model) || "";
  return level ? `${modelText} · ${effortLabel(level)}` : modelText;
}

function ModelRow({
  title,
  detail,
  selected,
  model,
  onPick,
}: {
  title: string;
  detail?: string;
  selected: boolean;
  /** The model the row picks ("" for the account's default); absent on
   * "Outro…", which is not a model. */
  model?: string;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      data-testid={model === undefined ? "model-picker-other" : "model-picker-option"}
      data-model={model}
      aria-checked={selected}
      className={`model-picker__row${selected ? " model-picker__row--selected" : ""}`}
      onClick={onPick}
    >
      <span className="model-picker__row-text">
        <span className="model-picker__row-title">{title}</span>
        {detail && <span className="model-picker__row-detail">{detail}</span>}
      </span>
      <span className="model-picker__check" aria-hidden>
        {selected && <IconCheck size={13} />}
      </span>
    </button>
  );
}

/** The reasoning slider: one stop per level the model takes. With the
 * default on, the thumb rests (dimmed) where the default level is; moving
 * it picks a level, "Padrão" goes back. */
function EffortSlider({
  efforts,
  effort,
  defaultEffort,
  onChange,
}: {
  efforts: string[];
  effort: string;
  defaultEffort: string | null;
  onChange: (effort: string) => void;
}) {
  const isDefault = !effort;
  const defaultIndex = defaultEffort ? efforts.indexOf(defaultEffort) : -1;
  const restIndex = defaultIndex >= 0 ? defaultIndex : Math.floor((efforts.length - 1) / 2);
  const index = isDefault || !efforts.includes(effort) ? restIndex : efforts.indexOf(effort);
  const last = Math.max(1, efforts.length - 1);
  const levelText = isDefault
    ? msg.bots.picker.effortDefault(defaultEffort ? effortLabel(defaultEffort) : "")
    : effortLabel(effort);

  return (
    <div className={`model-picker__effort${isDefault ? " model-picker__effort--default" : ""}`}>
      <div className="model-picker__level" aria-hidden>
        {levelText}
      </div>
      <input
        type="range"
        className="model-picker__slider"
        data-testid="model-picker-effort"
        min={0}
        max={efforts.length - 1}
        step={1}
        value={index}
        aria-label={msg.bots.picker.effort}
        aria-valuetext={levelText}
        style={{ "--model-picker-fill": `${(index / last) * 100}%` } as CSSProperties}
        onChange={(event) => onChange(efforts[Number(event.target.value)] ?? "")}
        // A press on the resting thumb picks that level too: there is no
        // value change to report, but the user did choose it.
        onPointerUp={(event) => {
          if (isDefault) {
            onChange(efforts[Number(event.currentTarget.value)] ?? "");
          }
        }}
      />
      <div className="model-picker__ticks" aria-hidden>
        {efforts.map((level, tick) => (
          <span
            key={level}
            className={tick <= index ? "model-picker__tick model-picker__tick--on" : "model-picker__tick"}
          />
        ))}
      </div>
      <div className="model-picker__ends" aria-hidden>
        <span>{effortLabel(efforts[0])}</span>
        {efforts.length > 1 && <span>{effortLabel(efforts[efforts.length - 1])}</span>}
      </div>
    </div>
  );
}

interface ModelPickerProps {
  engine: BotEngine;
  accountId: string;
  model: string;
  effort: string;
  onChange: (choice: ModelChoice) => void;
  disabled?: boolean;
  /** `pill`: the composer's compact trigger. `field`: a form field as wide
   * as its column. */
  variant?: "pill" | "field";
  /** Where the popover opens: above the trigger (the composer, at the
   * bottom of the screen) or below it. */
  placement?: "top" | "bottom";
  /** Which edge of the trigger the popover lines up with. */
  align?: "start" | "end";
}

/**
 * Model and reasoning level in one control, ChatGPT-style: a pill that says
 * what the bot runs ("GPT-6.3-Astra · Alto"), opening the account's models —
 * its default first — and a slider over the levels the chosen model takes.
 * Picking a model drops a level it doesn't have. `onChange` gets both values
 * every time; the composer saves right away, the editor keeps them in its
 * form.
 */
export function ModelPicker({
  engine,
  accountId,
  model,
  effort,
  onChange,
  disabled = false,
  variant = "pill",
  placement = "bottom",
  align = "start",
}: ModelPickerProps) {
  useLocale();
  const popoverId = useId();
  const [open, setOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [typedError, setTypedError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { catalog, status, failure } = useModelCatalog(engine, accountId, refreshKey);

  const listed = Boolean(findModel(catalog, model));
  const efforts = effortsFor(catalog, engine, model);
  const defaultEffort = defaultEffortFor(catalog, model);
  const defaultModel = catalog?.defaultModel ?? "";
  const label = modelChoiceLabel(catalog, { model, effort });

  useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);

  useEffect(() => {
    if (!open) {
      setTyping(false);
      setTypedError(null);
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    // Capture: Esc closes the popover only — not a dictation, not a search.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const pickModel = (next: string) => {
    setTyping(false);
    setTypedError(null);
    onChange({ model: next, effort: reconcileEffort(effort, effortsFor(catalog, engine, next)) });
  };

  const openTyping = () => {
    setTyping(true);
    setTyped(listed ? "" : model);
    setTypedError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const commitTyped = () => {
    const value = typed.trim();
    if (value && (value.length > BOT_MODEL_MAX_LENGTH || !BOT_MODEL_PATTERN.test(value))) {
      setTypedError(msg.bots.editor.modelInvalid);
      return;
    }
    pickModel(value);
  };

  const onTypedKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Inside the editor's <form>: Enter takes the model, not "Salvar".
    if (event.key === "Enter") {
      event.preventDefault();
      commitTyped();
    }
  };

  const toggleOpen = () => {
    if (disabled) {
      return;
    }
    if (!open) {
      setRefreshKey((key) => key + 1);
    }
    setOpen(!open);
  };

  return (
    <div
      ref={rootRef}
      className={`model-picker model-picker--${variant} model-picker--${placement} model-picker--${align}`}
    >
      <button
        ref={triggerRef}
        type="button"
        className="model-picker__trigger"
        data-testid="model-picker"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={`${msg.bots.picker.title}: ${label}`}
        title={label}
        disabled={disabled}
        onClick={toggleOpen}
      >
        <BotEngineIcon engine={engine} size={12} className="model-picker__engine" />
        <span className="model-picker__label">{label}</span>
        <IconChevronDown size={12} className="model-picker__chevron" />
      </button>

      {open && (
        <div
          id={popoverId}
          className="model-picker__popover"
          role="dialog"
          aria-label={msg.bots.picker.title}
        >
          <section className="model-picker__section">
            <span className="bots-section-label">{msg.bots.picker.model}</span>
            <div className="model-picker__models" role="radiogroup" aria-label={msg.bots.picker.model}>
              <ModelRow
                title={msg.bots.picker.accountDefault}
                detail={defaultModel ? modelLabel(catalog, defaultModel) : undefined}
                model=""
                selected={!model && !typing}
                onPick={() => pickModel("")}
              />
              {catalog?.models.map((option) => (
                <ModelRow
                  key={option.id}
                  title={option.label}
                  detail={option.label === option.id ? undefined : option.id}
                  model={option.id}
                  selected={model === option.id && !typing}
                  onPick={() => pickModel(option.id)}
                />
              ))}
              {model && !listed && !typing && (
                <ModelRow
                  title={model}
                  detail={msg.bots.picker.custom}
                  model={model}
                  selected
                  onPick={openTyping}
                />
              )}
              {typing ? (
                <div className="model-picker__other">
                  <input
                    ref={inputRef}
                    className="bots-input bots-input--mono"
                    value={typed}
                    maxLength={BOT_MODEL_MAX_LENGTH}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={msg.bots.picker.otherPlaceholder}
                    aria-label={msg.bots.picker.other}
                    aria-invalid={typedError ? true : undefined}
                    onChange={(event) => {
                      setTyped(event.target.value);
                      setTypedError(null);
                    }}
                    onKeyDown={onTypedKeyDown}
                  />
                  <button type="button" className="bots-button" onClick={commitTyped}>
                    {msg.bots.picker.use}
                  </button>
                </div>
              ) : (
                <ModelRow title={msg.bots.picker.other} selected={false} onPick={openTyping} />
              )}
              {typedError && <span className="bot-inline-error">{typedError}</span>}
            </div>
            {status === "loading" && !catalog && (
              <p className="bots-hint">{msg.bots.picker.loading}</p>
            )}
            {status === "failed" && <p className="bots-hint">{msg.bots.picker.failed(failure)}</p>}
          </section>

          <section className="model-picker__section">
            <div className="model-picker__effort-head">
              <span className="bots-section-label">{msg.bots.picker.effort}</span>
              <button
                type="button"
                className={`model-picker__default-chip${
                  effort ? "" : " model-picker__default-chip--active"
                }`}
                aria-pressed={!effort}
                onClick={() => onChange({ model, effort: "" })}
              >
                {msg.bots.picker.defaultChip}
              </button>
            </div>
            {efforts.length > 0 ? (
              <EffortSlider
                efforts={efforts}
                effort={effort}
                defaultEffort={defaultEffort}
                onChange={(next) => onChange({ model, effort: next })}
              />
            ) : (
              <p className="bots-hint">{msg.bots.picker.noEfforts}</p>
            )}
            <p className="model-picker__help">{msg.bots.picker.help}</p>
          </section>
        </div>
      )}
    </div>
  );
}
