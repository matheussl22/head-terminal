import path from "node:path";

import { msg } from "../../../src/i18n";
import {
  BOT_EFFORT_PATTERN,
  BOT_ID_PATTERN,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_MODEL_MAX_LENGTH,
  BOT_MODEL_PATTERN,
  BOT_NAME_MAX_LENGTH,
  CLAUDE_EFFORTS,
  CODEX_DEFAULT_ACCOUNT_ID,
  type BotConfig,
  type BotEngine,
  type BotPermission,
} from "../../../src/types/bots";

const ENGINES: readonly BotEngine[] = ["claude", "codex"];
const PERMISSIONS: readonly BotPermission[] = ["auto", "edits", "full"];
const CWD_MAX_LENGTH = 4_096;

/** A message the user sees as is: the renderer shows `error.message`. */
export class BotConfigError extends Error {}

function fail(message: string): never {
  throw new BotConfigError(message);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(msg.main.bots.invalidBot);
  return value as Record<string, unknown>;
}

function cleanName(value: unknown): string {
  if (typeof value !== "string") fail(msg.main.bots.nameRequired);
  // Control characters would break the roster the master reads.
  const name = value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!name) fail(msg.main.bots.nameRequired);
  if (name.length > BOT_NAME_MAX_LENGTH) fail(msg.main.bots.nameTooLong(BOT_NAME_MAX_LENGTH));
  return name;
}

/**
 * The config the renderer sent, checked against the bots there are: every
 * rule that keeps the team coherent (unique names, masters on Claude with a
 * folder, children under an existing master) lives here, so a bad save never
 * reaches disk. The folder's existence is checked by the caller (async).
 */
export function normalizeBot(value: unknown, existing: readonly BotConfig[], now = Date.now()): BotConfig {
  const input = record(value);
  const id = input.id;
  if (typeof id !== "string" || !BOT_ID_PATTERN.test(id)) fail(msg.main.bots.invalidBot);
  const name = cleanName(input.name);
  const others = existing.filter((bot) => bot.id !== id);
  if (others.some((bot) => bot.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    fail(msg.main.bots.nameTaken(name));
  }

  const parentId = input.parentId ?? null;
  if (parentId !== null) {
    if (typeof parentId !== "string" || parentId === id) fail(msg.main.bots.parentNotFound);
    const parent = others.find((bot) => bot.id === parentId);
    if (!parent || parent.parentId !== null) fail(msg.main.bots.parentNotFound);
    if (others.some((bot) => bot.parentId === id)) fail(msg.main.bots.masterHasChildren);
  }

  const engine = input.engine;
  if (typeof engine !== "string" || !ENGINES.includes(engine as BotEngine)) {
    fail(msg.main.bots.invalidBot);
  }
  if (parentId === null && engine !== "claude") fail(msg.main.bots.masterMustBeClaude);

  const accountId = input.accountId;
  if (
    typeof accountId !== "string"
    || (engine === "claude" && !BOT_ID_PATTERN.test(accountId))
    || (engine === "codex" && accountId !== CODEX_DEFAULT_ACCOUNT_ID)
  ) {
    fail(msg.main.bots.invalidAccount);
  }

  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (model && (model.length > BOT_MODEL_MAX_LENGTH || !BOT_MODEL_PATTERN.test(model))) {
    fail(msg.main.bots.invalidModel);
  }

  const effort = typeof input.effort === "string" ? input.effort.trim() : "";
  if (
    effort
    && (!BOT_EFFORT_PATTERN.test(effort)
      || (engine === "claude" && !(CLAUDE_EFFORTS as readonly string[]).includes(effort)))
  ) {
    fail(msg.main.bots.invalidEffort);
  }

  const instructions = typeof input.instructions === "string" ? input.instructions.trim() : "";
  if (instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
    fail(msg.main.bots.instructionsTooLong(BOT_INSTRUCTIONS_MAX_LENGTH));
  }

  const permission = PERMISSIONS.includes(input.permission as BotPermission)
    ? (input.permission as BotPermission)
    : "auto";

  let cwd: string | undefined;
  if (parentId === null) {
    const raw = typeof input.cwd === "string" ? input.cwd.trim() : "";
    if (!raw || raw.length > CWD_MAX_LENGTH || /[\0\n\r]/u.test(raw) || !path.isAbsolute(raw)) {
      fail(msg.main.bots.masterNeedsFolder);
    }
    cwd = path.normalize(raw);
  }

  const previous = existing.find((bot) => bot.id === id);
  const createdAt = previous?.createdAt
    ?? (typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : now);

  return {
    id,
    name,
    parentId: parentId as string | null,
    engine: engine as BotEngine,
    accountId: accountId as string,
    model,
    ...(effort ? { effort } : {}),
    instructions,
    permission,
    ...(cwd ? { cwd } : {}),
    createdAt,
  };
}

/** Bots read back from disk: the invalid ones are dropped, not fixed. */
export function sanitizeLoadedBots(value: unknown): BotConfig[] {
  if (!Array.isArray(value)) return [];
  const kept: BotConfig[] = [];
  // Masters first, so a child finds its parent.
  const ordered = [...value].sort((left, right) => {
    const leftMaster = (left as { parentId?: unknown })?.parentId == null ? 0 : 1;
    const rightMaster = (right as { parentId?: unknown })?.parentId == null ? 0 : 1;
    return leftMaster - rightMaster;
  });
  for (const candidate of ordered) {
    try {
      kept.push(normalizeBot(candidate, kept));
    } catch {
      // A bot this version cannot run (or a hand-edited file): skip it.
    }
  }
  return kept;
}

/** `output_path` as a master gives it, resolved inside the project folder;
 * null when it would land outside. */
export function resolveOutputPath(cwd: string, outputPath: string): string | null {
  const trimmed = outputPath.trim();
  if (!trimmed || trimmed.length > CWD_MAX_LENGTH || /[\0\n\r]/u.test(trimmed)) return null;
  const resolved = path.resolve(cwd, trimmed);
  const relative = path.relative(cwd, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}

/** A folder-friendly version of a bot name: `Texturas PBR` → `texturas-pbr`. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.slice(0, 40) || "bot";
}
