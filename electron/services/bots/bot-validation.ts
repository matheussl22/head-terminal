import path from "node:path";

import { msg } from "../../../src/i18n";
import { nextRunAt, parseTime } from "../../../src/core/bot-schedule";
import {
  BOT_SCHEDULE_MAX_MINUTES,
  BOT_SCHEDULE_MIN_MINUTES,
  BOT_SCHEDULE_PROMPT_MAX_LENGTH,
  BOT_SCHEDULE_TITLE_MAX_LENGTH,
  type BotSchedule,
  type BotScheduleCadence,
  type BotScheduleRun,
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

/** How a project folder compares: Windows and macOS file systems ignore
 * case, and a trailing separator changes nothing. */
export function projectKey(folder: string): string {
  const normalized = path.normalize(folder.trim()).replace(/[\\/]+$/u, "");
  return process.platform === "linux" ? normalized : normalized.toLowerCase();
}

/** The project folder a bot belongs to: its own as a master, its master's
 * otherwise. */
function botProject(bot: Pick<BotConfig, "parentId" | "cwd">, bots: readonly BotConfig[]): string | null {
  const folder = bot.parentId === null ? bot.cwd : bots.find((item) => item.id === bot.parentId)?.cwd;
  return folder ? projectKey(folder) : null;
}

/**
 * The config the renderer sent, checked against the bots there are: every
 * rule that keeps the team coherent (names unique in the project, masters
 * on Claude with a folder, children under an existing master) lives here,
 * so a bad save never reaches disk. The folder's existence is checked by the
 * caller (async).
 */
export function normalizeBot(value: unknown, existing: readonly BotConfig[], now = Date.now()): BotConfig {
  const input = record(value);
  const id = input.id;
  if (typeof id !== "string" || !BOT_ID_PATTERN.test(id)) fail(msg.main.bots.invalidBot);
  const name = cleanName(input.name);
  const others = existing.filter((bot) => bot.id !== id);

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

  // Names are how a master addresses its team: unique inside the project
  // (every project has its own "Master").
  const project = botProject({ parentId: parentId as string | null, cwd }, others);
  if (
    others.some(
      (bot) => bot.name.toLocaleLowerCase() === name.toLocaleLowerCase() && botProject(bot, others) === project,
    )
  ) {
    fail(msg.main.bots.nameTaken(name));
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

// ------------------------------------------------------------- routines

const DAY_LIST_MAX = 7;

function cleanDays(value: unknown, required: boolean): number[] | undefined {
  if (value === undefined || value === null) {
    if (required) fail(msg.main.bots.scheduleInvalidDays);
    return undefined;
  }
  if (!Array.isArray(value) || value.length > DAY_LIST_MAX * 2) fail(msg.main.bots.scheduleInvalidDays);
  const days = [...new Set(value)].filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6);
  if (days.length === 0 || days.length !== new Set(value).size) fail(msg.main.bots.scheduleInvalidDays);
  return days.sort((a, b) => a - b);
}

/** A cadence as the user (or a master) gave it, checked. */
export function normalizeCadence(value: unknown): BotScheduleCadence {
  const input = record(value);
  if (input.kind === "interval") {
    const minutes = input.minutes;
    if (
      typeof minutes !== "number"
      || !Number.isInteger(minutes)
      || minutes < BOT_SCHEDULE_MIN_MINUTES
      || minutes > BOT_SCHEDULE_MAX_MINUTES
    ) {
      fail(msg.main.bots.scheduleInvalidInterval(BOT_SCHEDULE_MIN_MINUTES));
    }
    const days = cleanDays(input.days, false);
    const hasWindow = input.from !== undefined || input.to !== undefined;
    let window: { from?: string; to?: string } = {};
    if (hasWindow) {
      const from = parseTime(input.from as string);
      const to = parseTime(input.to as string);
      if (from === null || to === null || from >= to) fail(msg.main.bots.scheduleInvalidWindow);
      window = { from: input.from as string, to: input.to as string };
    }
    return {
      kind: "interval",
      minutes,
      ...(days && days.length < 7 ? { days } : {}),
      ...window,
    };
  }
  if (input.kind === "daily") {
    if (parseTime(input.time as string) === null) fail(msg.main.bots.scheduleInvalidTime);
    return { kind: "daily", time: input.time as string, days: cleanDays(input.days, true) as number[] };
  }
  if (input.kind === "once") {
    const at = input.at;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) fail(msg.main.bots.scheduleInvalidTime);
    return { kind: "once", at: Math.round(at) };
  }
  fail(msg.main.bots.scheduleInvalid);
}

function cleanRun(value: unknown): BotScheduleRun | undefined {
  if (!value || typeof value !== "object") return undefined;
  const run = value as Record<string, unknown>;
  if (typeof run.at !== "number") return undefined;
  const status = run.status === "quiet" || run.status === "alert" || run.status === "error" ? run.status : null;
  // A run that was going when the app closed did not finish.
  if (!status) return undefined;
  return {
    at: run.at,
    status,
    ...(typeof run.finishedAt === "number" ? { finishedAt: run.finishedAt } : {}),
    ...(typeof run.summary === "string" ? { summary: run.summary.slice(0, 4_000) } : {}),
    ...(typeof run.taskId === "string" ? { taskId: run.taskId } : {}),
  };
}

/**
 * A routine the renderer (or a master) sent, checked against the bots:
 * it belongs to a bot that exists, has a title, a task and a cadence that
 * can run. `nextRunAt` is computed here, never taken from the input; a
 * new `once` in the past is refused rather than run at once by surprise.
 */
export function normalizeSchedule(
  value: unknown,
  bots: readonly BotConfig[],
  existing: readonly BotSchedule[],
  now = Date.now(),
): BotSchedule {
  const input = record(value);
  const id = input.id;
  if (typeof id !== "string" || !BOT_ID_PATTERN.test(id)) fail(msg.main.bots.scheduleInvalid);
  const previous = existing.find((schedule) => schedule.id === id);
  const botId = input.botId;
  if (typeof botId !== "string" || !bots.some((bot) => bot.id === botId)) fail(msg.main.bots.botNotFound);
  if (previous && previous.botId !== botId) fail(msg.main.bots.scheduleInvalid);

  const title = typeof input.title === "string"
    ? input.title.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim()
    : "";
  if (!title) fail(msg.main.bots.scheduleTitleRequired);
  if (title.length > BOT_SCHEDULE_TITLE_MAX_LENGTH) fail(msg.main.bots.scheduleTitleTooLong(BOT_SCHEDULE_TITLE_MAX_LENGTH));

  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) fail(msg.main.bots.schedulePromptRequired);
  if (prompt.length > BOT_SCHEDULE_PROMPT_MAX_LENGTH) {
    fail(msg.main.bots.schedulePromptTooLong(BOT_SCHEDULE_PROMPT_MAX_LENGTH));
  }

  const cadence = normalizeCadence(input.cadence);
  const cadenceChanged = !previous || JSON.stringify(previous.cadence) !== JSON.stringify(cadence);
  if (cadence.kind === "once" && cadenceChanged && cadence.at <= now) fail(msg.main.bots.scheduleInPast);

  const enabled = input.enabled !== false;
  const lastRun = previous?.lastRun;
  // A new cadence starts over; the same one keeps counting from the last run.
  const lastRunAt = cadenceChanged ? null : lastRun?.at ?? null;
  const report = input.report === "always" ? "always" : "changes";
  return {
    id,
    botId,
    title,
    prompt,
    cadence,
    report,
    enabled,
    createdAt: previous?.createdAt
      ?? (typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : now),
    ...(input.createdBy === "master" || previous?.createdBy === "master" ? { createdBy: "master" as const } : {}),
    nextRunAt: enabled ? nextRunAt(cadence, now, lastRunAt) : null,
    ...(lastRun ? { lastRun } : {}),
  };
}

/** Routines read back from disk: the ones of bots that are gone, or that
 * this version cannot read, are dropped. */
export function sanitizeLoadedSchedules(value: unknown, bots: readonly BotConfig[], now = Date.now()): BotSchedule[] {
  if (!Array.isArray(value)) return [];
  const kept: BotSchedule[] = [];
  for (const candidate of value) {
    try {
      const raw = candidate as BotSchedule;
      const lastRun = cleanRun(raw?.lastRun);
      // Read back as saved, with itself as the previous version: a `once`
      // already past is due (it runs on opening), not refused as if typed.
      const saved = { ...raw, ...(lastRun ? { lastRun } : {}) };
      if (!lastRun) delete (saved as Partial<BotSchedule>).lastRun;
      kept.push(normalizeSchedule(saved, bots, [saved], now));
    } catch {
      // A routine this version cannot run (or a hand-edited file): skip it.
    }
  }
  return kept;
}
