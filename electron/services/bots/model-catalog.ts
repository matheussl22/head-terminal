import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  BOT_EFFORT_PATTERN,
  BOT_MODEL_PATTERN,
  CLAUDE_EFFORTS,
  type BotModelCatalog,
  type BotModelOption,
} from "../../../src/types/bots";
import { codexHome } from "../codex-usage";

/**
 * The models (and their reasoning levels) a bot can pick, read from where
 * the CLIs themselves keep them: a Claude profile's settings.json (its
 * default model and the effort set for each model), Codex's own model list
 * (`models_cache.json`, refreshed by the Codex CLI) and its config.toml.
 */

/** Claude Code's aliases, newest models first, and the model each one runs
 * today (the key settings.json keeps per-model settings under). */
const CLAUDE_MODELS: ReadonlyArray<{ id: string; label: string; fullId: string }> = [
  { id: "opus", label: "Opus 5.5", fullId: "claude-opus-5-5" },
  { id: "fable", label: "Fable 5.2", fullId: "claude-fable-5-2" },
  { id: "sonnet", label: "Sonnet 5.5", fullId: "claude-sonnet-5-5" },
  { id: "haiku", label: "Haiku 5.5", fullId: "claude-haiku-5-5" },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function effortOf(value: unknown): string | undefined {
  return typeof value === "string" && BOT_EFFORT_PATTERN.test(value) ? value : undefined;
}

export function claudeCatalogFrom(settingsRaw: string | null): BotModelCatalog {
  let settings: Record<string, unknown> | null = null;
  try {
    settings = settingsRaw ? asRecord(JSON.parse(settingsRaw)) : null;
  } catch {
    settings = null;
  }
  const perModel = asRecord(settings?.modelSettings) ?? {};
  const models: BotModelOption[] = CLAUDE_MODELS.map((model) => {
    const effort = effortOf(asRecord(perModel[model.fullId])?.effortLevel);
    return {
      id: model.id,
      label: model.label,
      efforts: [...CLAUDE_EFFORTS],
      ...(effort ? { defaultEffort: effort } : {}),
    };
  });
  const configured = typeof settings?.model === "string" && BOT_MODEL_PATTERN.test(settings.model)
    ? settings.model
    : null;
  const match = configured
    ? CLAUDE_MODELS.find((model) => model.id === configured || model.fullId === configured)
    : undefined;
  return {
    defaultModel: configured,
    defaultEffort: match ? effortOf(asRecord(perModel[match.fullId])?.effortLevel) ?? null : null,
    models,
  };
}

/** `key = "value"` among the top-level lines of a config.toml (before the
 * first table). */
function topLevelTomlString(toml: string, key: string): string | null {
  for (const line of toml.split(/\r?\n/u)) {
    if (/^\s*\[/u.test(line)) break;
    const match = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "u").exec(line);
    if (match) return match[1];
  }
  return null;
}

export function codexCatalogFrom(cacheRaw: string | null, configRaw: string | null): BotModelCatalog {
  const config = configRaw ?? "";
  // `model_reasoning_effort` in config.toml applies to whichever model runs:
  // it, not the model's own default, is what a bot gets with no level set.
  const configEffort = effortOf(topLevelTomlString(config, "model_reasoning_effort"));
  let models: BotModelOption[] = [];
  try {
    const cache = cacheRaw ? asRecord(JSON.parse(cacheRaw)) : null;
    const list = Array.isArray(cache?.models) ? cache.models : [];
    models = list.flatMap((entry): BotModelOption[] => {
      const model = asRecord(entry);
      const id = typeof model?.slug === "string" ? model.slug : "";
      // `hide`: internal models the Codex picker does not offer either.
      if (!model || !id || !BOT_MODEL_PATTERN.test(id) || model.visibility === "hide") return [];
      const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
      const efforts = levels
        .map((level) => effortOf(asRecord(level)?.effort ?? level))
        .filter((effort): effort is string => Boolean(effort));
      const defaultEffort = configEffort && efforts.includes(configEffort)
        ? configEffort
        : effortOf(model.default_reasoning_level);
      return [{
        id,
        label: typeof model.display_name === "string" && model.display_name ? model.display_name : id,
        efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
      }];
    });
  } catch {
    models = [];
  }
  const defaultModel = topLevelTomlString(config, "model");
  return {
    defaultModel: defaultModel && BOT_MODEL_PATTERN.test(defaultModel) ? defaultModel : null,
    defaultEffort: configEffort ?? null,
    models,
  };
}

export async function readModelCatalog(
  engine: "claude" | "codex",
  claudeConfigDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BotModelCatalog> {
  const read = (file: string) => readFile(file, "utf8").catch(() => null);
  if (engine === "claude") {
    return claudeCatalogFrom(await read(path.join(claudeConfigDir, "settings.json")));
  }
  const home = codexHome(homeDir, env);
  const [cache, config] = await Promise.all([
    read(path.join(home, "models_cache.json")),
    read(path.join(home, "config.toml")),
  ]);
  return codexCatalogFrom(cache, config);
}
