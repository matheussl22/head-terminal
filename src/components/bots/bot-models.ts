import { msg } from "../../i18n";
import {
  CLAUDE_EFFORTS,
  type BotConfig,
  type BotEngine,
  type BotModelCatalog,
  type BotModelOption,
} from "../../types/bots";

/**
 * Model and reasoning level of a bot, the way the terminals offer them: the
 * account's catalog (main reads it from the CLI's own config and model list)
 * with "the account's default" first. Everything here works without a
 * catalog too — loading, or failed — so the editor never blocks on it.
 */

/** "Alto", "Muito alto"… A level the app doesn't know reads as it came. */
export function effortLabel(effort: string): string {
  const labels: Record<string, string> = msg.bots.efforts;
  return labels[effort] ?? effort;
}

export function findModel(
  catalog: BotModelCatalog | null,
  modelId: string,
): BotModelOption | undefined {
  return modelId ? catalog?.models.find((model) => model.id === modelId) : undefined;
}

/** The catalog's name for a model ("GPT-6.3-Astra"), else its id. */
export function modelLabel(catalog: BotModelCatalog | null, modelId: string): string {
  return findModel(catalog, modelId)?.label ?? modelId;
}

/**
 * The levels the "Raciocínio" select offers for this model. The account's
 * default model stands for "" when the catalog names it. Without a catalog
 * entry, Claude still has its fixed levels; an unknown Codex model has none
 * to offer beyond its own default.
 */
export function effortsFor(
  catalog: BotModelCatalog | null,
  engine: BotEngine,
  modelId: string,
): string[] {
  const model = findModel(catalog, modelId || (catalog?.defaultModel ?? ""));
  if (model) {
    return model.efforts;
  }
  return engine === "claude" ? [...CLAUDE_EFFORTS] : [];
}

/** What "Padrão" means for this model: its own default level, else the
 * account's. */
export function defaultEffortFor(
  catalog: BotModelCatalog | null,
  modelId: string,
): string | null {
  const model = findModel(catalog, modelId || (catalog?.defaultModel ?? ""));
  return model?.defaultEffort ?? catalog?.defaultEffort ?? null;
}

/** A level the new model doesn't take goes back to the default (""). */
export function reconcileEffort(effort: string, efforts: readonly string[]): string {
  return effort && !efforts.includes(effort) ? "" : effort;
}

/** "opus · Alto": a bot's model and level for a chip, or "" when it runs on
 * the account's defaults. */
export function botModelSummary(
  bot: Pick<BotConfig, "model" | "effort">,
  catalog: BotModelCatalog | null = null,
): string {
  return [bot.model ? modelLabel(catalog, bot.model) : "", bot.effort ? effortLabel(bot.effort) : ""]
    .filter(Boolean)
    .join(" · ");
}
