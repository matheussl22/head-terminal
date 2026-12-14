import { msg } from "../../i18n";
import {
  BOT_NAME_MAX_LENGTH,
  type BotEngine,
  type BotPermission,
} from "../../types/bots";

/**
 * Ready-made bots: a name, an engine and instructions that already work. They
 * only fill in the new-bot form — one bot at a time, which the user then
 * saves or changes; nothing here creates bots. Names and instructions are
 * read from `msg` when used, so they follow the language.
 */

export type BotTemplateId =
  | "director"
  | "programmer"
  | "textures"
  | "audio"
  | "reviewer"
  | "blank";

export interface BotTemplate {
  id: BotTemplateId;
  role: "master" | "child";
  engine: BotEngine;
  permission: BotPermission;
}

export const BOT_TEMPLATES: readonly BotTemplate[] = [
  { id: "director", role: "master", engine: "claude", permission: "auto" },
  { id: "programmer", role: "child", engine: "claude", permission: "auto" },
  // Codex makes images with its built-in tool, on the ChatGPT login.
  { id: "textures", role: "child", engine: "codex", permission: "auto" },
  // No CLI makes audio natively: Codex scripts it (synthesized WAV, the
  // system's TTS) — see the template's instructions.
  { id: "audio", role: "child", engine: "codex", permission: "auto" },
  { id: "reviewer", role: "child", engine: "claude", permission: "auto" },
  { id: "blank", role: "child", engine: "claude", permission: "auto" },
];

/** The chips the editor offers for a new master or a new child. "Em branco"
 * is offered to both. */
export function templatesFor(role: "master" | "child"): BotTemplate[] {
  return BOT_TEMPLATES.filter(
    (template) => template.role === role || template.id === "blank",
  );
}

export function templateLabel(id: BotTemplateId): string {
  return msg.bots.templates[id].label;
}

export function templateName(id: BotTemplateId): string {
  return msg.bots.templates[id].name;
}

export function templateInstructions(id: BotTemplateId): string {
  return msg.bots.templates[id].instructions;
}

/**
 * `base`, or `base 2`, `base 3`… — the first not taken (case-insensitive,
 * as main compares): a model chip picked twice must not fill in a name main
 * would refuse.
 */
export function uniqueBotName(base: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, (name) => name.trim().toLocaleLowerCase()));
  const trimmed = base.trim().slice(0, BOT_NAME_MAX_LENGTH);
  if (!used.has(trimmed.toLocaleLowerCase())) {
    return trimmed;
  }
  for (let index = 2; ; index += 1) {
    const suffix = ` ${index}`;
    const candidate = `${trimmed.slice(0, BOT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLocaleLowerCase())) {
      return candidate;
    }
  }
}
