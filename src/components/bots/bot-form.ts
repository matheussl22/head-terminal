import { msg } from "../../i18n";
import {
  BOT_EFFORT_PATTERN,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_MODEL_MAX_LENGTH,
  BOT_MODEL_PATTERN,
  BOT_NAME_MAX_LENGTH,
  CODEX_DEFAULT_ACCOUNT_ID,
  type BotConfig,
  type BotPermission,
} from "../../types/bots";
import { engineAccountValue, parseEngineAccountValue } from "./bot-accounts";
import {
  BOT_TEMPLATES,
  templateInstructions,
  templateName,
  uniqueBotName,
  type BotTemplateId,
} from "./bot-templates";

/** What the bot editor edits: a BotConfig flattened for the form, with the
 * engine and the account as the one value of the "Motor e conta" select. */
export interface BotForm {
  name: string;
  engineAccount: string;
  /** Empty: the account's default model. */
  model: string;
  /** Empty: the model's (or account's) default reasoning level. */
  effort: string;
  permission: BotPermission;
  /** Masters only: the project's folder, shown but not edited. */
  cwd: string;
  /** null: a master. */
  parentId: string | null;
  instructions: string;
}

export function formFromBot(bot: BotConfig): BotForm {
  return {
    name: bot.name,
    engineAccount: engineAccountValue(bot.engine, bot.accountId),
    model: bot.model,
    effort: bot.effort ?? "",
    permission: bot.permission,
    cwd: bot.cwd ?? "",
    parentId: bot.parentId,
    instructions: bot.instructions,
  };
}

/** A new bot's form. A new master gets the project on screen as its folder:
 * a master belongs to the project it was made in. */
export function emptyBotForm(
  parentId: string | null,
  claudeAccountId: string,
  projectPath = "",
): BotForm {
  return {
    name: "",
    engineAccount: engineAccountValue("claude", claudeAccountId),
    model: "",
    effort: "",
    permission: "auto",
    cwd: parentId === null ? projectPath : "",
    parentId,
    instructions: "",
  };
}

/**
 * Fills the form from a ready-made model, keeping what is not the model's
 * business: the master, the project folder, and the Claude profile already chosen
 * (a template says "Claude", not which of the user's accounts).
 */
export function applyTemplate(
  form: BotForm,
  templateId: BotTemplateId,
  options: { takenNames: string[]; claudeAccountId: string },
): BotForm {
  const template = BOT_TEMPLATES.find((item) => item.id === templateId);
  if (!template) {
    return form;
  }
  const current = parseEngineAccountValue(form.engineAccount);
  const claudeAccountId =
    current?.engine === "claude" ? current.accountId : options.claudeAccountId;
  const name = templateName(templateId);
  return {
    ...form,
    name: name ? uniqueBotName(name, options.takenNames) : form.name,
    engineAccount:
      template.engine === "claude"
        ? engineAccountValue("claude", claudeAccountId)
        : engineAccountValue("codex", CODEX_DEFAULT_ACCOUNT_ID),
    model: "",
    effort: "",
    permission: template.permission,
    instructions: templateInstructions(templateId),
  };
}

export function formsEqual(a: BotForm, b: BotForm): boolean {
  return (
    a.name === b.name &&
    a.engineAccount === b.engineAccount &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.permission === b.permission &&
    a.cwd === b.cwd &&
    a.parentId === b.parentId &&
    a.instructions === b.instructions
  );
}

/** What can be told before asking main (which checks the rest: duplicate
 * names, a master without a folder, a child without a master). */
export function validateBotForm(form: BotForm): string | null {
  const name = form.name.trim();
  if (!name) {
    return msg.bots.editor.nameRequired;
  }
  const model = form.model.trim();
  if (model && (model.length > BOT_MODEL_MAX_LENGTH || !BOT_MODEL_PATTERN.test(model))) {
    return msg.bots.editor.modelInvalid;
  }
  if (form.effort && !BOT_EFFORT_PATTERN.test(form.effort)) {
    return msg.bots.editor.effortInvalid;
  }
  return null;
}

/** The config to save, or null when the engine/account value is not one. */
export function botFromForm(
  form: BotForm,
  base: { id: string; createdAt: number },
): BotConfig | null {
  const choice = parseEngineAccountValue(form.engineAccount);
  if (!choice) {
    return null;
  }
  const master = form.parentId === null;
  const bot: BotConfig = {
    id: base.id,
    name: form.name.trim().slice(0, BOT_NAME_MAX_LENGTH),
    parentId: form.parentId,
    engine: master ? "claude" : choice.engine,
    accountId: choice.accountId,
    model: form.model.trim(),
    instructions: form.instructions.slice(0, BOT_INSTRUCTIONS_MAX_LENGTH),
    permission: form.permission,
    createdAt: base.createdAt,
  };
  // Empty is "the default": left out rather than saved as "".
  if (form.effort) {
    bot.effort = form.effort;
  }
  if (master) {
    bot.cwd = form.cwd.trim();
  }
  return bot;
}
