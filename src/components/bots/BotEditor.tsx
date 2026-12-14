import { useEffect, useId, useMemo, useRef, useState } from "react";

import { DEFAULT_CLAUDE_ACCOUNT_ID } from "../../core/claude-accounts";
import {
  botsErrorMessage,
  findBot,
  selectChildren,
  selectProjectMasters,
  useBotsStore,
} from "../../core/bots-store";
import { confirmInApp } from "../../core/confirm-dialog";
import { logEvent } from "../../core/logger";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotAccountsInfo,
  type BotConfig,
  type BotPermission,
  type BotsState,
} from "../../types/bots";
import { IconFolder, IconTrash, IconWarning } from "../ui/Icons";
import {
  engineAccountGroups,
  needsCodexLogin,
  parseEngineAccountValue,
  type ClaudeProfileRef,
} from "./bot-accounts";
import {
  applyTemplate,
  botFromForm,
  emptyBotForm,
  formFromBot,
  formsEqual,
  validateBotForm,
  type BotForm,
} from "./bot-form";
import { templateLabel, templatesFor } from "./bot-templates";
import { BotEngineIcon } from "./BotEngineIcon";
import { ModelPicker } from "./ModelPicker";

const PERMISSIONS: BotPermission[] = ["auto", "edits", "full"];

function permissionLabel(permission: BotPermission): string {
  switch (permission) {
    case "auto":
      return msg.bots.editor.permissionAuto;
    case "edits":
      return msg.bots.editor.permissionEdits;
    default:
      return msg.bots.editor.permissionFull;
  }
}

interface BotEditorProps {
  /** The bot being edited; absent when creating one. */
  bot?: BotConfig;
  /** Creating: the master the new bot works for (null: a new master). */
  parentId: string | null;
  /** The project on screen: a new master's folder, and where the masters a
   * child may work for come from. */
  projectPath: string | null;
  state: BotsState;
  profiles: ClaudeProfileRef[];
  accounts: BotAccountsInfo | null;
}

/**
 * The form of one bot. Changes stay local until "Salvar"; main validates
 * and its message (a duplicate name, a master without folder) shows under
 * the form. Creating, the ready-made models fill it in one click.
 */
export function BotEditor({
  bot,
  parentId,
  projectPath,
  state,
  profiles,
  accounts,
}: BotEditorProps) {
  useLocale();
  const fieldId = useId();
  const isNew = !bot;
  const master = (bot ? bot.parentId : parentId) === null;

  // The panel keys this editor by bot (or by draft), so the form starts
  // once per bot; later changes of the same bot come in through the effect
  // below.
  const [baseline, setBaseline] = useState<BotForm>(() =>
    bot
      ? formFromBot(bot)
      : emptyBotForm(parentId, DEFAULT_CLAUDE_ACCOUNT_ID, projectPath ?? ""),
  );
  const [form, setForm] = useState<BotForm>(baseline);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One id per draft: a retried "Criar" must not create two bots.
  const newIdRef = useRef<string>(crypto.randomUUID());
  const createdAtRef = useRef<number>(Date.now());

  const dirty = isNew || !formsEqual(form, baseline);

  // Main changed this bot (another window, a rename that went through):
  // show it, unless the user is in the middle of editing.
  useEffect(() => {
    if (!bot) {
      return;
    }
    const fresh = formFromBot(bot);
    if (formsEqual(baseline, fresh)) {
      return;
    }
    if (formsEqual(form, baseline)) {
      setForm(fresh);
    }
    setBaseline(fresh);
    // Only a new `bot` from main is news here; form and baseline are read
    // as they are in the render that brought it.
  }, [bot]);

  const choice = parseEngineAccountValue(form.engineAccount);
  const engine = master ? "claude" : (choice?.engine ?? "claude");
  const groups = useMemo(
    () =>
      engineAccountGroups(profiles, accounts, {
        master,
        currentValue: form.engineAccount,
      }),
    [accounts, form.engineAccount, master, profiles],
  );
  // A child works for a master of the same project: moving it to another
  // project's team is deleting and creating it there.
  const masters = useMemo(() => {
    const list = selectProjectMasters(state, projectPath);
    const parent = findBot(state, form.parentId);
    return parent && !list.includes(parent) ? [parent, ...list] : list;
  }, [form.parentId, projectPath, state]);
  const takenNames = useMemo(
    () => state.bots.filter((item) => item.id !== bot?.id).map((item) => item.name),
    [bot?.id, state.bots],
  );

  const validation = validateBotForm(form);
  const canSave = dirty && !saving && validation === null;

  const update = (patch: Partial<BotForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setError(null);
  };

  const changeEngineAccount = (value: string) => {
    const next = parseEngineAccountValue(value);
    const previous = parseEngineAccountValue(form.engineAccount);
    // Models and reasoning levels don't carry over between Claude and Codex.
    update({
      engineAccount: value,
      ...(next && previous && next.engine !== previous.engine ? { model: "", effort: "" } : {}),
    });
  };

  const save = async () => {
    const problem = validateBotForm(form);
    if (problem) {
      setError(problem);
      return;
    }
    const config = botFromForm(form, {
      id: bot?.id ?? newIdRef.current,
      createdAt: bot?.createdAt ?? createdAtRef.current,
    });
    if (!config) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await useBotsStore.getState().saveBot(config);
      if (isNew) {
        // Selecting the new bot ends the draft, opens its chat and remounts
        // this panel on it.
        useBotsStore.getState().selectBot(config.id);
      } else {
        setBaseline(formFromBot(config));
        setForm(formFromBot(config));
      }
    } catch (saveError) {
      setError(botsErrorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!bot) {
      return;
    }
    const children = master ? selectChildren(state, bot.id).length : 0;
    const ok = await confirmInApp({
      title: msg.bots.editor.deleteTitle(bot.name),
      message: master
        ? msg.bots.editor.deleteMasterDetail(children)
        : msg.bots.editor.deleteChildDetail,
      confirmLabel: msg.bots.editor.deleteConfirm,
      cancelLabel: msg.bots.editor.cancel,
      danger: true,
    });
    if (!ok) {
      return;
    }
    try {
      await useBotsStore.getState().deleteBot(bot.id);
    } catch (deleteError) {
      logEvent("warn", "bots.delete_failed", { message: botsErrorMessage(deleteError) });
      setError(botsErrorMessage(deleteError));
    }
  };

  const discard = () => {
    if (isNew) {
      useBotsStore.getState().cancelDraft();
      return;
    }
    setForm(baseline);
    setError(null);
  };

  const id = (name: string) => `${fieldId}-${name}`;

  return (
    <form
      className="bot-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h3 className="bot-editor__title">
        {isNew
          ? master
            ? msg.bots.editor.newMasterTitle
            : msg.bots.editor.newBotTitle
          : bot.name}
      </h3>

      {isNew && (
        <div className="bot-editor__templates">
          <span className="bots-section-label">{msg.bots.editor.templates}</span>
          <div className="bot-editor__chips">
            {templatesFor(master ? "master" : "child").map((template) => (
              <button
                key={template.id}
                type="button"
                className="bots-chip"
                onClick={() =>
                  setForm((current) =>
                    applyTemplate(current, template.id, {
                      takenNames,
                      claudeAccountId: DEFAULT_CLAUDE_ACCOUNT_ID,
                    }),
                  )
                }
              >
                <BotEngineIcon engine={template.engine} size={11} />
                <span>{templateLabel(template.id)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="bots-field">
        <label htmlFor={id("name")}>{msg.bots.editor.name}</label>
        <input
          id={id("name")}
          data-testid="editor-name"
          className="bots-input"
          value={form.name}
          maxLength={BOT_NAME_MAX_LENGTH}
          placeholder={msg.bots.editor.namePlaceholder}
          onChange={(event) => update({ name: event.target.value })}
        />
      </div>

      <div className="bots-field">
        <label htmlFor={id("engine")}>{msg.bots.editor.engineAccount}</label>
        <select
          id={id("engine")}
          data-testid="editor-engine"
          className="bots-input"
          value={form.engineAccount}
          onChange={(event) => changeEngineAccount(event.target.value)}
        >
          {groups.map((group) => (
            <optgroup key={group.id} label={group.label}>
              {group.options.map((option) => (
                <option key={option.value} value={option.value} disabled={option.disabled}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <small className="bots-hint">
          {master ? msg.bots.editor.masterEngineHint : msg.bots.editor.engineAccountHint}
        </small>
        {needsCodexLogin({ engine }, accounts) && (
          <div className="bots-alert bots-alert--warning">
            <IconWarning size={12} />
            <span>{msg.bots.accounts.codexNoLogin}</span>
          </div>
        )}
      </div>

      <div className="bots-field">
        <span className="bots-field__label">{msg.bots.editor.modelAndEffort}</span>
        <ModelPicker
          variant="field"
          engine={engine}
          accountId={choice?.accountId ?? DEFAULT_CLAUDE_ACCOUNT_ID}
          model={form.model}
          effort={form.effort}
          onChange={update}
        />
      </div>

      <div className="bots-field">
        <span className="bots-field__label" id={id("permission")}>
          {msg.bots.editor.permission}
        </span>
        <div className="bots-segmented" role="radiogroup" aria-labelledby={id("permission")}>
          {PERMISSIONS.map((permission) => (
            <button
              key={permission}
              type="button"
              role="radio"
              aria-checked={form.permission === permission}
              className={`bots-segmented__option${
                form.permission === permission ? " bots-segmented__option--active" : ""
              }${permission === "full" ? " bots-segmented__option--danger" : ""}`}
              onClick={() => update({ permission })}
            >
              {permissionLabel(permission)}
            </button>
          ))}
        </div>
        {form.permission === "full" ? (
          <div className="bots-alert bots-alert--danger">
            <IconWarning size={12} />
            <span>{msg.bots.editor.permissionFullWarning}</span>
          </div>
        ) : (
          <small className="bots-hint">
            {form.permission === "auto"
              ? msg.bots.editor.permissionAutoHint
              : msg.bots.editor.permissionEditsHint}
          </small>
        )}
      </div>

      {master ? (
        <div className="bots-field">
          <span className="bots-field__label">{msg.bots.editor.cwd}</span>
          <div className="bots-readonly" title={form.cwd || undefined}>
            <IconFolder size={12} />
            <span>{form.cwd || "—"}</span>
          </div>
          <small className="bots-hint">{msg.bots.editor.cwdHint}</small>
        </div>
      ) : (
        <div className="bots-field">
          <label htmlFor={id("master")}>{msg.bots.editor.master}</label>
          <select
            id={id("master")}
            className="bots-input"
            value={form.parentId ?? ""}
            onChange={(event) => update({ parentId: event.target.value })}
          >
            {masters.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <small className="bots-hint">{msg.bots.editor.masterHint}</small>
        </div>
      )}

      <div className="bots-field">
        <div className="bots-field__label-row">
          <label htmlFor={id("instructions")}>{msg.bots.editor.instructions}</label>
          <span className="bots-counter">
            {msg.bots.editor.count(form.instructions.length, BOT_INSTRUCTIONS_MAX_LENGTH)}
          </span>
        </div>
        <textarea
          id={id("instructions")}
          data-testid="editor-instructions"
          className="bots-input bots-textarea"
          value={form.instructions}
          maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
          rows={8}
          onChange={(event) => update({ instructions: event.target.value })}
        />
        <small className="bots-hint">
          {master ? msg.bots.editor.instructionsHintMaster : msg.bots.editor.instructionsHintChild}
        </small>
      </div>

      {error && (
        <div className="bots-alert bots-alert--danger" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="bot-editor__actions">
        {!isNew && (
          <button
            type="button"
            className="bots-button bots-button--ghost bots-button--danger-hover"
            data-testid="editor-delete"
            onClick={() => void remove()}
          >
            <IconTrash size={12} />
            <span>{msg.bots.editor.delete}</span>
          </button>
        )}
        <span className="bot-editor__spacer" />
        {(isNew || dirty) && (
          <button type="button" className="bots-button" onClick={discard} disabled={saving}>
            {isNew ? msg.bots.editor.cancel : msg.bots.editor.discard}
          </button>
        )}
        <button
          type="submit"
          className="bots-button bots-button--primary"
          data-testid="editor-save"
          disabled={!canSave}
        >
          {saving
            ? msg.bots.editor.saving
            : isNew
              ? master
                ? msg.bots.editor.createMaster
                : msg.bots.editor.create
              : msg.bots.editor.save}
        </button>
      </div>
    </form>
  );
}
