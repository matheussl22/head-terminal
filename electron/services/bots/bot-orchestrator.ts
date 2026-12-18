import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { msg } from "../../../src/i18n";
import { nextRunAt } from "../../../src/core/bot-schedule";
import {
  BOT_CONVERSATION_MAX_ITEMS,
  BOT_SCHEDULE_MIN_MINUTES,
  BOT_SCHEDULE_QUIET_TOKEN,
  BOT_SCHEDULES_PER_BOT_MAX,
  DEFAULT_MASTER_NAME,
  BOT_ID_PATTERN,
  CLAUDE_EFFORTS,
  CODEX_DEFAULT_ACCOUNT_ID,
  BOT_MESSAGE_MAX_LENGTH,
  BOT_TASK_MAX_STEPS,
  type BotAccountsInfo,
  type BotActivity,
  type BotChatItem,
  type BotClaudeProfile,
  type BotConfig,
  type BotConversation,
  type BotFileKind,
  type BotFileOutput,
  type BotFilePreview,
  type BotModelCatalog,
  type BotPermission,
  type BotProject,
  type BotSchedule,
  type BotScheduleCadence,
  type BotsEvent,
  type BotsState,
  type BotTask,
} from "../../../src/types/bots";
import {
  lastMeaningfulLine,
  type AgentCli,
  type AgentProcessLauncher,
  type RunningAgentProcess,
} from "./agent-process";
import {
  AGENT_SESSION_ID,
  createClaudeParser,
  isAuthFailure,
  mentionedFiles,
  parseClaudeLine,
  parseCodexLine,
  type ActivityCategory,
  type AgentLineEvent,
} from "./agent-events";
import {
  BotConfigError,
  normalizeBot,
  normalizeSchedule,
  resolveOutputPath,
  sanitizeLoadedBots,
  sanitizeLoadedSchedules,
  slugify,
} from "./bot-validation";
import {
  BOTS_MCP_SERVER_NAME,
  BotsMcpServer,
  type McpTool,
  type McpToolResult,
} from "./bots-mcp-server";
import { codexGeneratedImagesDir, readCodexAccount, type CodexAccountInfo } from "./codex-account";
import { readModelCatalog } from "./model-catalog";
import type { PreviewService } from "../preview/preview-service";

/**
 * The bots layer, main side. Owns the team (BotConfig), each bot's chat,
 * every delegation (BotTask) and the routines (BotSchedule); runs them all
 * as headless agent CLIs on accounts the user is already signed in to;
 * persists to `<userData>/bots/bots.v1.json`; and tells the renderer every
 * change.
 *
 * Every project has a master from the moment it is opened. A master is a
 * coordinator that is never out of reach:
 * - its main line is one `claude -p` per turn (resumed turn after turn)
 *   whose `--mcp-config` points at BotsMcpServer. Its turns are short: a
 *   delegation never waits — the task runs in the background and, when it
 *   ends, the master is woken with the result (an "event" turn);
 * - a message sent while the main line is busy reaches it at its next step
 *   (the turn's hooks); if no step comes within a moment, a quick line — a
 *   fresh `claude -p` with the same tools and a digest of the chat —
 *   answers at once, and what it said and did is handed to the main line;
 * - it can steer a Claude task mid-way (the task's own hooks), start a
 *   helper on its own account when no bot fits, and schedule routines.
 *
 * Children run `claude -p` on another profile, or `codex exec` on the
 * ChatGPT login, which can generate images. What is told to the agents is
 * behaviour and stays in Portuguese, like the voice brainstorm's.
 */

const STATE_VERSION = 1;
const STATE_DIR = "bots";
const STATE_FILE = "bots.v1.json";
const MCP_DIR = "mcp";
const SAVE_DEBOUNCE_MS = 400;
const SAVE_MAX_WAIT_MS = 3_000;
const MAX_TASKS_KEPT = 200;
const MAX_RUNNING_TASKS_PER_MASTER = 6;
/** How big a team a master may build on its own. */
const MAX_CHILDREN_PER_MASTER = 12;
/** Live content (a thought, a file being typed) streams at most this often. */
const ACTIVITY_STREAM_MS = 250;
/** How long a message sent to a busy master waits for its main line to
 * read it at a step before a quick line answers it instead. */
const QUICK_GRACE_MS = 2_500;
/** Quick lines of one master running at the same time. */
const MAX_QUICK_LINES = 3;
const QUICK_TURN_TIMEOUT_MS = 10 * 60_000;
/** The quick line answers fast: little thinking. */
const QUICK_EFFORT = "low";
/** Results that arrive together wake the master once. */
const EVENT_DEBOUNCE_MS = 1_500;
/** Turns a master may take on its own (woken by results) in a row before
 * it waits for the user: a master that keeps re-delegating stops here. */
const MAX_AUTO_WAKES = 25;
/** How the chat reads for a quick line: the latest items, shortened. */
const DIGEST_ITEMS = 40;
const DIGEST_ITEM_MAX_CHARS = 700;
/** How often due routines are looked for. */
const SCHEDULE_TICK_MS = 20_000;
/** What a routine run keeps of its answer. */
const SCHEDULE_SUMMARY_MAX_CHARS = 4_000;
/** A routine answer this short that says the token is "nothing new". */
const QUIET_ANSWER_MAX_CHARS = 200;
/** Claude streams a summary of its thinking as it thinks (in English). */
const LIVE_SETTINGS = { showThinkingSummaries: true } as const;
const MASTER_TURN_TIMEOUT_MS = 3 * 60 * 60_000;
const TASK_TIMEOUT_MS = 60 * 60_000;
/** What a tool result carries of a bot's answer. */
const RESULT_FOR_MASTER_MAX_CHARS = 8_000;
const TASK_TEXT_MAX_CHARS = 20_000;
const PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
const ROSTER_INSTRUCTIONS_MAX_CHARS = 280;
/** A file older than the task by more than this was not made by it. */
const MTIME_SLACK_MS = 2_000;
/** Where Claude keeps the profiles the terminals log in with. */
const CLAUDE_PROFILES = [".head-terminal", "claude-profiles"];
/** The profile the terminals use when none is picked. */
const DEFAULT_CLAUDE_PROFILE = "default";
/** Under `<userData>/bots/`: where a generated image the master gave no
 * path for is kept. Never inside the project, whose git must stay clean. */
const OUTPUT_DIR = "outputs";

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|tga|dds|exr|svg)$/iu;
const AUDIO_EXT = /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus)$/iu;
const MEDIA_EXT = /\.(png|jpe?g|webp|gif|bmp|tga|dds|exr|svg|wav|mp3|ogg|oga|flac|m4a|aac|opus)$/iu;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  opus: "audio/ogg",
};

const CLAUDE_PERMISSION: Record<BotPermission, string> = {
  auto: "auto",
  edits: "acceptEdits",
  full: "bypassPermissions",
};

const CODEX_PERMISSION: Record<BotPermission, string[]> = {
  auto: ["--approve-for-me"],
  edits: ["--sandbox", "workspace-write"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

type Listener = (event: BotsEvent) => void;

interface PersistedBots {
  version: typeof STATE_VERSION;
  projects: BotProject[];
  bots: BotConfig[];
  conversations: Record<string, BotConversation>;
  tasks: Record<string, BotTask>;
  /** `<masterId>:<botId>` → the child conversation `continue_previous` resumes. */
  childSessions: Record<string, string>;
  schedules?: BotSchedule[];
}

interface TaskRun {
  done: Promise<void>;
  stop(): Promise<void>;
}

/** A turn of a bot's own chat (a master's main line, or a child's). */
interface MasterRun {
  process: RunningAgentProcess | null;
  stopRequested: boolean;
}

/** A master's quick line: one fresh `claude -p` answering what the user
 * wrote while the main line was busy. */
interface QuickRun {
  /** Its own MCP path, so what it does is told apart from the main line. */
  key: string;
  masterId: string;
  process: RunningAgentProcess | null;
  stopRequested: boolean;
  /** What it did through the tools, for the main line. */
  actions: string[];
}

type TaskOrigin = { scheduleId?: string; helper?: boolean };

export interface BotOrchestratorOptions {
  userDataPath: string;
  homeDir: string;
  launcher: AgentProcessLauncher;
  openPath(target: string): Promise<string | void>;
  revealPath(target: string): void;
  log?(event: string, meta?: Record<string, unknown>): void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** The viewer, for the master's `open_preview` / `capture_preview`. */
  preview?: Pick<PreviewService, "requestOpen" | "captureFor" | "capturesDir">;
  /** For tests: an MCP server double. */
  mcp?: Pick<BotsMcpServer, "configFor" | "hookSettingsFor" | "close">;
  /** Runs due routines on a timer (default). Tests call runDueSchedules(). */
  scheduler?: boolean;
  /** For tests: how long a busy master's message waits before a quick line
   * answers it, and how long results wait to wake it. */
  timing?: { quickGraceMs?: number; eventDebounceMs?: number };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fileKind(target: string): BotFileKind {
  if (IMAGE_EXT.test(target)) return "image";
  if (AUDIO_EXT.test(target)) return "audio";
  return "other";
}

function shortId(): string {
  return randomBytes(4).toString("hex");
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[…cortado: ${text.length - max} caracteres]` : text;
}

/** A user's words inside a note to the master. */
function quoted(text: string): string {
  return `"${text.length > 600 ? `${text.slice(0, 599)}…` : text}"`;
}

/** Shortened, keeping its line breaks (a routine's answer is a list). */
function oneLineKeepBreaks(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function seconds(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1_000));
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} min ${total % 60} s`;
}

/** A folder as projects are stored: absolute, normalized, no trailing
 * separator. Null for anything that is not an absolute path. */
function normalizeFolder(folder: string): string | null {
  const trimmed = folder.trim();
  if (!trimmed || trimmed.length > 4_096 || /[\0\n\r]/u.test(trimmed) || !path.isAbsolute(trimmed)) return null;
  const normalized = path.normalize(trimmed);
  const root = path.parse(normalized).root;
  return normalized.length > root.length ? normalized.replace(/[\\/]+$/u, "") : normalized;
}

/** How two spellings of one folder compare: Windows and macOS file systems
 * ignore case. */
function folderKey(folder: string): string {
  return process.platform === "linux" ? folder : folder.toLowerCase();
}

/** `target` stays inside `root` once symlinks and junctions are followed:
 * a bot cannot turn `assets` into a link that sends the app's copy (which
 * runs outside any sandbox) somewhere else. */
async function isInsideRealFolder(root: string, target: string): Promise<boolean> {
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    const relative = path.relative(realRoot, realTarget);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

async function writeFileAtomically(target: string, contents: string): Promise<void> {
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporary, target);
  } catch {
    // Windows refuses to replace a file another process holds open.
    await rm(temporary, { force: true });
    await writeFile(target, contents, { encoding: "utf8", mode: 0o600 });
  }
}

function isChatItem(value: unknown): value is BotChatItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.at !== "number") return false;
  if (item.kind === "delegation") return typeof item.taskId === "string";
  if (item.kind === "files") {
    return Array.isArray(item.files)
      && item.files.every((file) => Boolean(file) && typeof (file as BotFileOutput).path === "string");
  }
  return ["user", "assistant", "step", "error", "notice", "thought", "output"].includes(item.kind as string)
    && typeof item.text === "string";
}

function isTask(value: unknown): value is BotTask {
  if (!value || typeof value !== "object") return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === "string"
    && typeof task.masterId === "string"
    && typeof task.botId === "string"
    && typeof task.botName === "string"
    && typeof task.task === "string"
    && typeof task.startedAt === "number"
    && Array.isArray(task.steps)
    && Array.isArray(task.files);
}

export class BotOrchestrator {
  private readonly userDataPath: string;
  private readonly homeDir: string;
  private readonly launcher: AgentProcessLauncher;
  private readonly openPathImpl: (target: string) => Promise<string | void>;
  private readonly revealPathImpl: (target: string) => void;
  private readonly log: (event: string, meta?: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly mcp: Pick<BotsMcpServer, "configFor" | "hookSettingsFor" | "close">;
  private readonly preview: BotOrchestratorOptions["preview"];
  private readonly listeners = new Set<Listener>();

  private projects: BotProject[] = [];
  /** The renderer's names for the Claude profiles (setClaudeProfiles). */
  private claudeProfiles: BotClaudeProfile[] = [];
  private bots: BotConfig[] = [];
  private readonly conversations = new Map<string, BotConversation>();
  private readonly tasks = new Map<string, BotTask>();
  private readonly childSessions = new Map<string, string>();
  private readonly masterRuns = new Map<string, MasterRun>();
  private readonly taskRuns = new Map<string, TaskRun>();
  private liveSettings: Promise<string> | null = null;
  /** When each live activity was last sent, and of which kind. */
  private readonly activityMeta = new Map<
    string,
    { category: ActivityCategory; sentAt: number; timer?: ReturnType<typeof setTimeout> }
  >();
  /** Messages sent to a bot while it worked, not handed over yet. */
  private readonly inbox = new Map<string, Array<{ itemId: string; text: string }>>();
  /** By master: results and routine alerts its main line has not read yet. */
  private readonly events = new Map<string, string[]>();
  private readonly eventTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** By master: turns taken on its own since the user last wrote. */
  private readonly autoWakes = new Map<string, number>();
  /** By master: its quick lines running now. */
  private readonly quickRuns = new Map<string, Set<QuickRun>>();
  /** By quick line MCP key. */
  private readonly quickKeys = new Map<string, QuickRun>();
  /** By master: what its quick lines said and did, for the main line. */
  private readonly sideNotes = new Map<string, string[]>();
  /** A busy master's message, waiting a moment for the main line. */
  private readonly graceTimers = new Set<ReturnType<typeof setTimeout>>();
  /** By task: what its master told it mid-way, not read yet. */
  private readonly steering = new Map<string, string[]>();
  /** By task: what a routine run said, held back until it is known to be
   * worth showing (a run with nothing new stays out of the chat). */
  private readonly deferred = new Map<string, BotChatItem[]>();
  /** Tasks stopped together with their master: no result wakes it. */
  private readonly silenced = new Set<string>();
  private schedules: BotSchedule[] = [];
  /** By routine: the task of its run going now. */
  private readonly scheduleRuns = new Map<string, string>();
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly quickGraceMs: number;
  private readonly eventDebounceMs: number;
  private readonly loaded: Promise<void>;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private firstPendingSave: number | null = null;
  private saving: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: BotOrchestratorOptions) {
    this.userDataPath = options.userDataPath;
    this.homeDir = options.homeDir;
    this.launcher = options.launcher;
    this.openPathImpl = options.openPath;
    this.revealPathImpl = options.revealPath;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.preview = options.preview;
    this.quickGraceMs = options.timing?.quickGraceMs ?? QUICK_GRACE_MS;
    this.eventDebounceMs = options.timing?.eventDebounceMs ?? EVENT_DEBOUNCE_MS;
    this.mcp = options.mcp ?? new BotsMcpServer({
      log: this.log,
      handler: {
        instructions: (masterId) => this.mcpInstructions(masterId),
        tools: (masterId) => this.mcpTools(masterId),
        callTool: (masterId, name, args, signal) => this.mcpCall(masterId, name, args, signal),
        hook: (masterId, event) => this.hookAnswer(masterId, event),
      },
    });
    this.loaded = this.load()
      .then(() => this.ensureMasters())
      .catch((error: unknown) => {
        this.log("bots.load_failed", { reason: errorMessage(error) });
      })
      .then(() => {
        if (options.scheduler !== false && !this.disposed) this.startScheduler();
      });
  }

  // ------------------------------------------------------------------ API

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getState(): Promise<BotsState> {
    await this.loaded;
    return this.snapshot();
  }

  async addProject(folder: string): Promise<BotsState> {
    await this.loaded;
    const project = await this.openProject(folder);
    await this.ensureMaster(project);
    this.changedState();
    return this.snapshot();
  }

  async removeProject(folder: string): Promise<BotsState> {
    await this.loaded;
    const project = this.findProject(folder);
    if (project) {
      for (const master of this.bots.filter((bot) => bot.parentId === null && bot.cwd === project.path)) {
        await this.removeBot(master.id);
      }
      this.projects = this.projects.filter((item) => item !== project);
      this.changedState();
    }
    return this.snapshot();
  }

  async saveBot(value: unknown): Promise<BotsState> {
    await this.loaded;
    const bot = normalizeBot(value, this.bots, this.now());
    if (bot.parentId === null && bot.cwd) {
      // The master's folder is its project: spelled as the project is, so
      // the renderer can group by plain equality.
      bot.cwd = (await this.openProject(bot.cwd)).path;
    }
    const index = this.bots.findIndex((item) => item.id === bot.id);
    const previous = index >= 0 ? this.bots[index] : undefined;
    if (previous && (previous.engine !== bot.engine || previous.accountId !== bot.accountId)) {
      // Its conversations live in the old account: they cannot be resumed.
      for (const key of [...this.childSessions.keys()]) {
        if (key.endsWith(`:${bot.id}`)) this.childSessions.delete(key);
      }
    }
    this.bots = index >= 0
      ? this.bots.map((item) => (item.id === bot.id ? bot : item))
      : [...this.bots, bot];
    this.changedState();
    return this.snapshot();
  }

  /** Deletes a child, or a master with its team — but never a project's
   * only master: the project is what goes, then (removeProject). */
  async deleteBot(botId: string): Promise<BotsState> {
    await this.loaded;
    const bot = this.findBot(botId);
    if (
      bot.parentId === null
      && !this.bots.some((other) => other.parentId === null && other.id !== bot.id && other.cwd === bot.cwd)
    ) {
      throw new BotConfigError(msg.main.bots.lastMaster);
    }
    await this.removeBot(botId);
    return this.snapshot();
  }

  private async removeBot(botId: string): Promise<void> {
    const bot = this.findBot(botId);
    const removed = new Set([bot.id]);
    if (bot.parentId === null) {
      for (const child of this.bots) if (child.parentId === bot.id) removed.add(child.id);
    }
    for (const id of removed) {
      this.inbox.delete(id);
      await this.stop(id);
      this.conversations.delete(id);
    }
    if (bot.parentId === null) {
      for (const key of [...this.childSessions.keys()]) {
        if (key.startsWith(`${bot.id}:`)) this.childSessions.delete(key);
      }
      this.sideNotes.delete(bot.id);
      this.autoWakes.delete(bot.id);
      await rm(this.mcpConfigPath(bot.id), { force: true }).catch(() => undefined);
    }
    await Promise.all(
      [...this.tasks.values()]
        .filter((task) => removed.has(task.botId) && task.status === "running")
        .map((task) => this.cancelTask(task.id)),
    );
    this.schedules = this.schedules.filter((schedule) => !removed.has(schedule.botId));
    this.bots = this.bots.filter((item) => !removed.has(item.id));
    this.changedState();
  }

  async send(botId: string, text: string): Promise<void> {
    await this.loaded;
    const target = this.findBot(botId);
    const message = text.trim();
    if (!message) throw new BotConfigError(msg.main.bots.messageEmpty);
    if (message.length > BOT_MESSAGE_MAX_LENGTH) {
      throw new BotConfigError(msg.main.bots.messageTooLong(BOT_MESSAGE_MAX_LENGTH));
    }
    // The user wrote: the master may wake on its own again.
    if (target.parentId === null) this.autoWakes.delete(target.id);
    const conversation = this.conversation(target.id);
    if (conversation.running || this.masterRuns.has(target.id)) {
      // Working: the message waits in the bot's inbox for a moment. A
      // Claude bot reads it at its next step (the turn's hooks); a master
      // whose step does not come answers it on a quick line instead.
      const item: BotChatItem = { id: randomUUID(), kind: "user", text: message, at: this.now(), pending: true };
      this.pushItem(conversation, item);
      const queued = this.inbox.get(target.id) ?? [];
      queued.push({ itemId: item.id, text: message });
      this.inbox.set(target.id, queued);
      this.changedConversation(conversation);
      if (target.parentId === null) this.armQuickLine(target.id);
      return;
    }
    await this.beginTurn(target, message, true);
  }

  /** Starts one turn of a bot's chat; the turn after it runs whatever
   * arrived too late to be handed over mid-turn. `event`: the master was
   * woken by results, not by the user. */
  private async beginTurn(
    target: BotConfig,
    message: string,
    showUserItem: boolean,
    kind: "user" | "event" = "user",
  ): Promise<void> {
    const conversation = this.conversation(target.id);
    // Reserved before the first await: two sends arriving together must not
    // both start a turn and resume one conversation twice.
    const run: MasterRun = { process: null, stopRequested: false };
    this.masterRuns.set(target.id, run);
    try {
      await this.assertReady(target);
    } catch (error) {
      this.masterRuns.delete(target.id);
      throw error;
    }

    if (showUserItem) {
      this.pushItem(conversation, { id: randomUUID(), kind: "user", text: message, at: this.now() });
    }
    if (kind === "event") this.autoWakes.set(target.id, (this.autoWakes.get(target.id) ?? 0) + 1);
    conversation.running = true;
    this.changedConversation(conversation);
    // What the quick lines did meanwhile opens the master's next turn, and
    // results still unread (held while its login failed) close it.
    const pending = target.parentId === null && kind === "user" ? this.takeEvents(target.id) : [];
    const input = target.parentId === null
      ? this.withSideNotes(target.id, pending.length > 0 ? `${message}\n\n${this.eventText(pending)}` : message)
      : message;

    void this.runTurn(target, input, run)
      .catch((error: unknown) => {
        this.pushItem(conversation, { id: randomUUID(), kind: "error", text: errorMessage(error), at: this.now() });
      })
      .finally(() => {
        if (this.masterRuns.get(target.id) === run) this.masterRuns.delete(target.id);
        conversation.running = false;
        this.clearActivity({ botId: target.id });
        // A bot deleted mid-turn has no chat left to update.
        if (!this.bots.some((bot) => bot.id === target.id)) {
          this.inbox.delete(target.id);
          return;
        }
        this.changedConversation(conversation);
        void this.afterTurn(target.id);
      });
  }

  /** Once a turn ended: the messages still waiting become the next turn
   * (with any results that came meanwhile); else the results alone. */
  private async afterTurn(botId: string): Promise<void> {
    const bot = this.bots.find((item) => item.id === botId);
    if (!bot || this.masterRuns.has(botId) || this.disposed) return;
    const messages = this.takeInbox(botId);
    if (messages.length === 0) {
      if (bot.parentId === null) this.scheduleEventTurn(botId);
      return;
    }
    const events = bot.parentId === null ? this.takeEvents(botId) : [];
    const text = [
      messages.map((item) => item.text).join("\n\n"),
      ...(events.length > 0 ? [this.eventText(events)] : []),
    ].join("\n\n");
    try {
      await this.beginTurn(bot, text, false);
    } catch (error) {
      const conversation = this.conversation(botId);
      this.pushItem(conversation, { id: randomUUID(), kind: "error", text: errorMessage(error), at: this.now() });
      this.changedConversation(conversation);
    }
  }

  /** Hands the queued messages over: they stop being `pending`. */
  private takeInbox(botId: string): Array<{ itemId: string; text: string }> {
    const queued = this.inbox.get(botId) ?? [];
    this.inbox.delete(botId);
    if (queued.length > 0) {
      const delivered = new Set(queued.map((item) => item.itemId));
      const conversation = this.conversation(botId);
      conversation.items = conversation.items.map((item) =>
        item.kind === "user" && delivered.has(item.id) ? { ...item, pending: false } : item,
      );
      this.changedConversation(conversation);
    }
    return queued;
  }

  /**
   * The hooks of a Claude turn (see BotsMcpServer.hookSettingsFor). A bot's
   * chat turn: after each step (PostToolUse) the user's queued messages — and,
   * for a master, the results that arrived and what its quick lines did —
   * ride along as context; at the end (Stop) messages and results keep the
   * turn going instead of waiting for the next. A task (`task-<id>`): what
   * its master told it mid-way.
   */
  private hookAnswer(key: string, event: Record<string, unknown>): Record<string, unknown> {
    const name = event.hook_event_name;
    if (name !== "PostToolUse" && name !== "Stop") return {};
    if (key.startsWith("task-")) return this.taskHookAnswer(key.slice("task-".length), name);
    const run = this.masterRuns.get(key);
    if (!run || run.stopRequested) return {};
    const isMaster = this.bots.some((bot) => bot.id === key && bot.parentId === null);
    const messages = this.inbox.get(key)?.length ? this.takeInbox(key) : [];
    const events = isMaster ? this.takeEvents(key) : [];
    const notes = isMaster && name === "PostToolUse" ? this.takeSideNotes(key) : [];
    if (messages.length === 0 && events.length === 0 && notes.length === 0) return {};
    const list = messages.map((item) => `- ${item.text}`).join("\n");
    const parts: string[] = [];
    if (messages.length > 0) {
      parts.push(
        name === "Stop"
          ? `O usuário mandou mensagens novas enquanto você trabalhava. Responda a ele agora em texto e atenda ao pedido antes de terminar (o que já está rodando continua rodando):\n${list}`
          : `Mensagens novas do usuário, enviadas enquanto você trabalhava. Responda a ele AGORA em texto, em 1–2 frases (o que está acontecendo e o próximo passo), antes de usar qualquer outra ferramenta; depois siga, sem abandonar o que já está rodando:\n${list}`,
      );
    }
    if (notes.length > 0) parts.push(this.sideNotesText(notes));
    if (events.length > 0) parts.push(this.eventText(events));
    if (name === "Stop") return { decision: "block", reason: parts.join("\n\n") };
    return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: parts.join("\n\n") } };
  }

  /** A Claude task's hooks: what its master told it mid-way, at its next step. */
  private taskHookAnswer(taskId: string, name: "PostToolUse" | "Stop"): Record<string, unknown> {
    const task = this.tasks.get(taskId);
    const notes = this.steering.get(taskId) ?? [];
    if (!task || task.status !== "running" || notes.length === 0) return {};
    this.steering.delete(taskId);
    const master = this.bots.find((bot) => bot.id === task.masterId);
    const text = `Recado do master "${master?.name ?? ""}" enquanto você trabalha — siga-o, ajustando o que for preciso, sem recomeçar do zero:\n${notes.map((note) => `- ${note}`).join("\n")}`;
    for (const note of notes) this.addStep(task, msg.main.bots.steps.steered(oneLine(note, 80)));
    if (name === "Stop") return { decision: "block", reason: text };
    return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } };
  }

  async stop(botId: string): Promise<void> {
    await this.loaded;
    const run = this.masterRuns.get(botId);
    if (run) {
      run.stopRequested = true;
      await run.process?.stop();
    }
    const quick = [...(this.quickRuns.get(botId) ?? [])];
    for (const line of quick) line.stopRequested = true;
    await Promise.all(quick.map((line) => line.process?.stop()));
    // Stopped is stopped: nothing it started wakes it again.
    this.events.delete(botId);
    const timer = this.eventTimers.get(botId);
    if (timer) clearTimeout(timer);
    this.eventTimers.delete(botId);
    // A master's tasks stop with it; a child has none of its own.
    await this.cancelMasterTasks(botId);
  }

  private async cancelMasterTasks(masterId: string): Promise<void> {
    const running = [...this.tasks.values()].filter(
      (task) => task.masterId === masterId && task.status === "running" && !task.scheduleId,
    );
    for (const task of running) this.silenced.add(task.id);
    await Promise.all(running.map((task) => this.taskRuns.get(task.id)?.stop()));
  }

  async newConversation(botId: string): Promise<void> {
    await this.loaded;
    const bot = this.findBot(botId);
    if (this.masterRuns.has(bot.id) || (this.quickRuns.get(bot.id)?.size ?? 0) > 0) {
      throw new BotConfigError(msg.main.bots.turnRunning);
    }
    const fresh: BotConversation = {
      botId: bot.id,
      items: [{ id: randomUUID(), kind: "notice", text: msg.main.bots.newConversation, at: this.now() }],
      running: false,
    };
    this.conversations.set(bot.id, fresh);
    if (bot.parentId === null) {
      for (const key of [...this.childSessions.keys()]) {
        if (key.startsWith(`${bot.id}:`)) this.childSessions.delete(key);
      }
      this.sideNotes.delete(bot.id);
      this.events.delete(bot.id);
    }
    this.changedConversation(fresh);
  }

  async setClaudeProfiles(profiles: BotClaudeProfile[]): Promise<void> {
    this.claudeProfiles = profiles
      .filter((profile) => BOT_ID_PATTERN.test(profile.id) && profile.name.trim())
      .slice(0, 64)
      .map((profile) => ({ id: profile.id, name: profile.name.trim().slice(0, 80) }));
  }

  async cancelTask(taskId: string): Promise<void> {
    await this.loaded;
    await this.taskRuns.get(taskId)?.stop();
  }

  // ----------------------------------------------------------- routines

  async saveSchedule(value: unknown): Promise<BotsState> {
    await this.loaded;
    this.putSchedule(normalizeSchedule(value, this.bots, this.schedules, this.now()));
    return this.snapshot();
  }

  private putSchedule(schedule: BotSchedule): BotSchedule {
    const index = this.schedules.findIndex((item) => item.id === schedule.id);
    if (
      index < 0
      && this.schedules.filter((item) => item.botId === schedule.botId).length >= BOT_SCHEDULES_PER_BOT_MAX
    ) {
      throw new BotConfigError(msg.main.bots.schedulesPerBot(BOT_SCHEDULES_PER_BOT_MAX));
    }
    // A run going now keeps its place: the next one follows it.
    if (this.scheduleRuns.has(schedule.id) && index >= 0) {
      schedule.lastRun = this.schedules[index].lastRun;
    }
    this.schedules = index >= 0
      ? this.schedules.map((item) => (item.id === schedule.id ? schedule : item))
      : [...this.schedules, schedule];
    this.changedState();
    // A routine due now (a new interval one) starts without waiting a tick.
    if (this.scheduleTimer) queueMicrotask(() => void this.runDueSchedules());
    return schedule;
  }

  async deleteSchedule(scheduleId: string): Promise<BotsState> {
    await this.loaded;
    const schedule = this.schedules.find((item) => item.id === scheduleId);
    if (!schedule) throw new BotConfigError(msg.main.bots.scheduleNotFound);
    const taskId = this.scheduleRuns.get(scheduleId);
    if (taskId) await this.cancelTask(taskId);
    this.schedules = this.schedules.filter((item) => item.id !== scheduleId);
    this.changedState();
    return this.snapshot();
  }

  async runScheduleNow(scheduleId: string): Promise<BotsState> {
    await this.loaded;
    const schedule = this.schedules.find((item) => item.id === scheduleId);
    if (!schedule) throw new BotConfigError(msg.main.bots.scheduleNotFound);
    if (this.scheduleRuns.has(scheduleId)) throw new BotConfigError(msg.main.bots.scheduleRunning);
    await this.fireSchedule(schedule);
    return this.snapshot();
  }

  /** Starts every enabled routine whose time came (one run each: a routine
   * still running skips its turn). Tests call it with their own clock. */
  async runDueSchedules(): Promise<void> {
    await this.loaded;
    if (this.disposed) return;
    const now = this.now();
    for (const schedule of [...this.schedules]) {
      if (!schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > now) continue;
      if (this.scheduleRuns.has(schedule.id)) continue;
      try {
        await this.fireSchedule(schedule);
      } catch (error) {
        this.log("bots.schedule_failed", { reason: errorMessage(error) });
      }
    }
  }

  private startScheduler(): void {
    if (this.scheduleTimer) return;
    this.scheduleTimer = setInterval(() => void this.runDueSchedules(), SCHEDULE_TICK_MS);
    this.scheduleTimer.unref?.();
    void this.runDueSchedules();
  }

  /** One run of a routine: a task of its bot (a master's own routine runs
   * as its helper), told what the previous run found. */
  private async fireSchedule(schedule: BotSchedule): Promise<void> {
    const bot = this.findBot(schedule.botId);
    const master = bot.parentId === null ? bot : this.findMaster(bot.parentId);
    const now = this.now();
    const previous = schedule.lastRun;
    const runner = bot.parentId === null ? this.helperConfig(master) : bot;
    let task: BotTask;
    try {
      task = await this.startTask(master, runner, this.scheduleTaskText(schedule, previous ?? null), undefined, false, {
        scheduleId: schedule.id,
        ...(bot.parentId === null ? { helper: true } : {}),
      });
    } catch (error) {
      schedule.lastRun = { at: now, finishedAt: now, status: "error", summary: errorMessage(error) };
      schedule.nextRunAt = this.followingRun(schedule, now);
      this.changedState();
      throw error;
    }
    this.scheduleRuns.set(schedule.id, task.id);
    schedule.lastRun = { at: now, status: "running", taskId: task.id };
    schedule.nextRunAt = this.followingRun(schedule, now);
    this.changedState();
  }

  /** When a routine that started `now` runs next; a one-off one is done. */
  private followingRun(schedule: BotSchedule, now: number): number | null {
    if (schedule.cadence.kind === "once") {
      schedule.enabled = false;
      return null;
    }
    return schedule.enabled ? nextRunAt(schedule.cadence, now, now) : null;
  }

  private scheduleTaskText(schedule: BotSchedule, previous: BotSchedule["lastRun"] | null): string {
    const lines = [
      `Esta é uma execução automática da rotina "${schedule.title}" (${this.cadenceText(schedule.cadence)}). Ninguém está acompanhando agora: faça sozinho, sem perguntar nada.`,
      "",
      schedule.prompt,
      "",
      "## Execução anterior",
      previous && previous.status !== "running"
        ? `${new Date(previous.at).toLocaleString("pt-BR")} — ${
            previous.status === "quiet" ? "nada novo" : previous.status === "error" ? "falhou" : "avisou"
          }${previous.summary && previous.status !== "quiet" ? `:\n${truncate(previous.summary, 2_000)}` : ""}`
        : "(esta é a primeira)",
      "",
      "## Como responder",
    ];
    if (schedule.report === "changes") {
      lines.push(
        `- Se não houver nada que mereça a atenção do usuário — nada que bata com as condições acima, ou nada novo desde a execução anterior —, responda exatamente ${BOT_SCHEDULE_QUIET_TOKEN} e mais nada.`,
        "- Se houver, responda com um resumo curto e direto do que importa (itens, links, números), sem repetir o que a execução anterior já avisou.",
      );
    } else {
      lines.push("- Responda com um resumo curto e direto do resultado.");
    }
    return lines.join("\n");
  }

  /** "a cada 15 min, dias úteis 09:00–18:00", for the agents (Portuguese). */
  private cadenceText(cadence: BotScheduleCadence): string {
    const dayNames = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
    const days = (list: number[] | undefined) =>
      !list || list.length === 7
        ? "todo dia"
        : list.length === 5 && [1, 2, 3, 4, 5].every((day) => list.includes(day))
          ? "dias úteis"
          : list.map((day) => dayNames[day]).join(", ");
    if (cadence.kind === "interval") {
      const every = cadence.minutes % 60 === 0 ? `${cadence.minutes / 60} h` : `${cadence.minutes} min`;
      const window = cadence.from && cadence.to ? ` ${cadence.from}–${cadence.to}` : "";
      return `a cada ${every}${cadence.days || window ? `, ${days(cadence.days)}${window}` : ""}`;
    }
    if (cadence.kind === "daily") return `${days(cadence.days)} às ${cadence.time}`;
    return `uma vez, em ${new Date(cadence.at).toLocaleString("pt-BR")}`;
  }

  /**
   * A routine run ended. Nothing new: it stays out of every chat. Something
   * found (or a report): its card and work go into the bot's chat, the
   * master is woken with it, and the renderer may notify. A failure is told
   * once, not on every run of a broken routine.
   */
  private settleScheduleRun(task: BotTask): void {
    const scheduleId = task.scheduleId as string;
    if (this.scheduleRuns.get(scheduleId) === task.id) this.scheduleRuns.delete(scheduleId);
    const held = this.deferred.get(task.id) ?? [];
    this.deferred.delete(task.id);
    const schedule = this.schedules.find((item) => item.id === scheduleId);
    if (!schedule) return;
    const previous = schedule.lastRun?.taskId === task.id ? undefined : schedule.lastRun;
    const answer = (task.result ?? "").trim();
    const quiet = task.status === "done"
      && schedule.report === "changes"
      && task.files.length === 0
      && answer.length <= QUIET_ANSWER_MAX_CHARS
      && answer.toUpperCase().includes(BOT_SCHEDULE_QUIET_TOKEN);
    const failed = task.status !== "done";
    const summary = quiet
      ? msg.main.bots.scheduleQuiet
      : oneLineKeepBreaks(failed ? task.error ?? msg.main.bots.cancelled : answer, SCHEDULE_SUMMARY_MAX_CHARS);
    schedule.lastRun = {
      at: task.startedAt,
      finishedAt: task.finishedAt ?? this.now(),
      status: quiet ? "quiet" : failed ? "error" : "alert",
      summary,
      taskId: task.id,
    };
    if (quiet) {
      // Nothing to look back at: the run leaves no task behind.
      this.tasks.delete(task.id);
      this.changedState();
      return;
    }
    const bot = this.bots.find((item) => item.id === schedule.botId);
    if (bot) {
      const conversation = this.conversation(bot.id);
      this.pushItem(conversation, { id: randomUUID(), kind: "delegation", taskId: task.id, at: task.startedAt });
      // A master's own routine shows as its card; a child's with its work.
      if (!task.helper) for (const item of held) this.pushItem(conversation, item);
      this.changedConversation(conversation);
    }
    this.changedState();
    if (task.status === "cancelled") return;
    const repeatedFailure = failed && previous?.status === "error";
    if (repeatedFailure) return;
    this.emit({
      type: "alert",
      botId: schedule.botId,
      scheduleId: schedule.id,
      title: schedule.title,
      text: oneLine(summary, 240),
      ...(failed ? { error: true } : {}),
    });
    const owner = bot?.parentId === null ? bot : this.bots.find((item) => item.id === bot?.parentId);
    if (owner) {
      const who = bot && bot.id !== owner.id ? ` de ${bot.name}` : "";
      const files = task.files.length > 0 ? `\nArquivos:\n${task.files.map((file) => `- ${file.path}`).join("\n")}` : "";
      this.pushEvent(
        owner.id,
        failed
          ? `A rotina "${schedule.title}"${who} falhou: ${summary}`
          : `A rotina "${schedule.title}"${who} (${this.cadenceText(schedule.cadence)}) ${schedule.report === "changes" ? "encontrou algo" : "terminou"}:\n${truncate(answer, RESULT_FOR_MASTER_MAX_CHARS)}${files}`,
      );
    }
  }

  async getAccounts(): Promise<BotAccountsInfo> {
    const codex: CodexAccountInfo = await readCodexAccount(this.homeDir, this.env);
    return { codex };
  }

  async listModels(engine: "claude" | "codex", accountId: string): Promise<BotModelCatalog> {
    return readModelCatalog(engine, this.claudeConfigDir(accountId), this.homeDir, this.env);
  }

  async readPreview(target: string): Promise<BotFilePreview | null> {
    await this.loaded;
    const file = this.allowedFile(target);
    if (!file) return null;
    const kind = fileKind(file);
    const extension = path.extname(file).slice(1).toLowerCase();
    const mime = MIME[extension];
    if (kind === "other" || !mime) return null;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size > PREVIEW_MAX_BYTES) return null;
    const bytes = await readFile(file).catch(() => null);
    if (!bytes) return null;
    return { dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, kind, bytes: bytes.length };
  }

  async openPath(target: string): Promise<void> {
    await this.loaded;
    const file = this.allowedFile(target);
    // Opening runs whatever the system associates with the file: only
    // images and audio are opened, anything else (a .bat named as output)
    // is only shown in its folder.
    if (!file || fileKind(file) === "other") throw new BotConfigError(msg.main.bots.fileNotAllowed);
    const failure = await this.openPathImpl(file);
    if (typeof failure === "string" && failure) throw new Error(failure);
  }

  async revealPath(target: string): Promise<void> {
    await this.loaded;
    const file = this.allowedFile(target);
    if (!file) throw new BotConfigError(msg.main.bots.fileNotAllowed);
    this.revealPathImpl(file);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.loaded.catch(() => undefined);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = null;
    for (const timer of this.graceTimers) clearTimeout(timer);
    this.graceTimers.clear();
    for (const timer of this.eventTimers.values()) clearTimeout(timer);
    this.eventTimers.clear();
    for (const run of this.masterRuns.values()) {
      run.stopRequested = true;
      await run.process?.stop().catch(() => undefined);
    }
    for (const lines of this.quickRuns.values()) {
      for (const line of lines) {
        line.stopRequested = true;
        await line.process?.stop().catch(() => undefined);
      }
    }
    await Promise.all([...this.taskRuns.values()].map((run) => run.stop().catch(() => undefined)));
    for (const task of this.tasks.values()) {
      if (task.status === "running") {
        task.status = "cancelled";
        task.error = msg.main.bots.interruptedByQuit;
        task.finishedAt = this.now();
      }
    }
    for (const conversation of this.conversations.values()) conversation.running = false;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.writeState().catch(() => undefined);
    await this.mcp.close().catch(() => undefined);
    this.listeners.clear();
  }

  // ------------------------------------------------------------- master

  /**
   * One turn of a bot's own chat. A master runs `claude -p` with the MCP
   * server (its tools delegate and build the team); a child runs on its own
   * engine and model — `claude -p` or `codex exec` — answering the user
   * directly, and what it generates (a Codex image) lands in the chat.
   */
  private async runTurn(bot: BotConfig, text: string, run: MasterRun): Promise<void> {
    const conversation = this.conversation(bot.id);
    const isMaster = bot.parentId === null;
    const cwd = this.botCwd(bot);
    const configPath = isMaster ? await this.writeMcpConfig(bot.id) : null;
    // Claude reads what the user writes mid-turn at its next step; Codex
    // has no hooks, so its messages wait for the turn to end.
    const hooksPath = bot.engine === "claude" ? await this.writeHookSettings(bot.id) : null;
    // Stopped or deleted while the config was being written.
    if (run.stopRequested || !this.bots.some((item) => item.id === bot.id)) {
      if (configPath && !this.bots.some((item) => item.id === bot.id)) {
        await rm(configPath, { force: true }).catch(() => undefined);
      }
      this.pushItem(conversation, { id: randomUUID(), kind: "notice", text: msg.main.bots.stopped, at: this.now() });
      return;
    }
    const startedAt = this.now();

    const attempt = async (resumeId: string | undefined) => {
      let cli: AgentCli;
      let args: string[];
      let stdin = text;
      const env: Record<string, string> = {};
      if (bot.engine === "claude") {
        cli = "claude";
        args = [
          "-p",
          "--output-format", "stream-json",
          "--verbose",
          // Thinking ticks and tools as they start: a turn that thinks for
          // minutes still shows it is alive.
          "--include-partial-messages",
          "--permission-mode", CLAUDE_PERMISSION[bot.permission],
        ];
        if (configPath) {
          args.push(
            "--mcp-config", configPath,
            "--allowedTools", `mcp__${BOTS_MCP_SERVER_NAME}`,
            // The viewer's screenshots, which capture_preview asks it to Read.
            ...(this.preview ? ["--add-dir", this.preview.capturesDir] : []),
            "--append-system-prompt", this.masterSystemPrompt(bot),
          );
          env.MCP_TOOL_TIMEOUT = String(10 * 60_000);
          env.MCP_TIMEOUT = "60000";
        } else {
          args.push("--append-system-prompt", this.directPrompt(bot, cwd));
        }
        args.push("--settings", hooksPath ?? (await this.liveSettingsPath()));
        if (bot.model) args.push("--model", bot.model);
        if (bot.effort) args.push("--effort", bot.effort);
        if (resumeId) args.push("--resume", resumeId);
        env.CLAUDE_CONFIG_DIR = this.claudeConfigDir(bot.accountId);
      } else {
        cli = "codex";
        args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", ...CODEX_PERMISSION[bot.permission]];
        if (bot.model) args.push("--model", bot.model);
        if (bot.effort) args.push("-c", `model_reasoning_effort=${bot.effort}`);
        if (resumeId) args.push("resume", resumeId);
        args.push("-");
        // Codex has no system prompt flag: the bot's brief opens its thread.
        if (!resumeId) stdin = `${this.directPrompt(bot, cwd)}\n\n---\n\n${text}`;
      }
      const parse = bot.engine === "claude" ? createClaudeParser() : parseCodexLine;
      this.setActivity({ botId: bot.id }, msg.main.bots.activity.starting, "other", { phase: "starting" });

      let sawText = false;
      let lastText: { id: string; text: string } | null = null;
      let result: Extract<AgentLineEvent, { kind: "result" }> | null = null;
      let lastError: string | null = null;
      const process = await this.launcher.start({
        cli,
        args,
        stdin,
        cwd,
        env,
        timeoutMs: MASTER_TURN_TIMEOUT_MS,
        onLine: (line) => {
          for (const event of parse(line)) {
            if (event.kind === "session") {
              conversation.agentSessionId = event.sessionId;
            } else if (event.kind === "text") {
              sawText = true;
              lastText = { id: randomUUID(), text: event.text };
              this.pushItem(conversation, { id: lastText.id, kind: "assistant", text: event.text, at: this.now() });
              this.changedConversation(conversation);
            } else if (event.kind === "tool" || event.kind === "step") {
              const step = event.kind === "tool" ? event.step : event.text;
              // Delegations and team changes show up as their own cards/notices.
              if (event.kind === "tool" && event.name.startsWith(`mcp__${BOTS_MCP_SERVER_NAME}__`)) continue;
              if (!step) continue;
              this.pushItem(conversation, { id: randomUUID(), kind: "step", text: step, at: this.now() });
              this.changedConversation(conversation);
            } else if (event.kind === "result") {
              result = event;
              if (event.sessionId) conversation.agentSessionId = event.sessionId;
            } else if (event.kind === "error") {
              lastError = event.message;
            } else if (event.kind === "activity") {
              this.setActivity({ botId: bot.id }, event.text, event.category, event);
            } else if (event.kind === "thought") {
              this.pushItem(conversation, { id: randomUUID(), kind: "thought", text: event.text, at: this.now() });
              this.changedConversation(conversation);
            } else if (event.kind === "output") {
              this.pushItem(conversation, {
                id: randomUUID(),
                kind: "output",
                text: event.text,
                at: this.now(),
                ...(event.label ? { label: event.label } : {}),
                ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
              });
              this.changedConversation(conversation);
            }
          }
        },
      });
      run.process = process;
      if (run.stopRequested) await process.stop();
      const outcome = await process.done;
      run.process = null;
      return {
        outcome,
        sawText,
        lastText: lastText as { id: string; text: string } | null,
        result: result as Extract<AgentLineEvent, { kind: "result" }> | null,
        lastError: lastError as string | null,
      };
    };

    const resumeId = conversation.agentSessionId;
    let { outcome, sawText, lastText, result, lastError } = await attempt(resumeId);

    // The conversation to resume can be gone (another machine, a cleared
    // profile, another account): start a new one instead of failing every
    // message. A lost login is not that: a fresh start would fail the same.
    const failureText = `${result?.text ?? ""}\n${lastError ?? ""}\n${outcome.stderr}`;
    if (
      resumeId
      && !run.stopRequested
      && !sawText
      && !(result && !result.isError)
      && outcome.code !== 0
      && !isAuthFailure(bot.engine, failureText)
    ) {
      conversation.agentSessionId = undefined;
      this.pushItem(conversation, { id: randomUUID(), kind: "notice", text: msg.main.bots.resumeLost, at: this.now() });
      this.changedConversation(conversation);
      ({ outcome, sawText, lastText, result, lastError } = await attempt(undefined));
    }

    if (run.stopRequested || outcome.stopped === "cancelled") {
      this.pushItem(conversation, { id: randomUUID(), kind: "notice", text: msg.main.bots.stopped, at: this.now() });
      return;
    }
    // A master's tasks outlive its turn, failed or not: they run on their
    // own and their results wake it (or wait for its next message).
    if (outcome.stopped === "timeout") {
      this.pushItem(conversation, {
        id: randomUUID(),
        kind: "error",
        text: msg.main.bots.timedOut(Math.round(MASTER_TURN_TIMEOUT_MS / 60_000)),
        at: this.now(),
      });
      return;
    }
    const final = result as Extract<AgentLineEvent, { kind: "result" }> | null;
    const auth = { engine: bot.engine, accountId: bot.accountId };
    const fail = async (message: string, context: string) => {
      this.pushItem(conversation, {
        id: randomUUID(),
        kind: "error",
        text: message,
        at: this.now(),
        ...(isAuthFailure(bot.engine, context) ? { auth } : {}),
      });
    };
    if (final?.isError) {
      const message = final.text || lastMeaningfulLine(outcome.stderr) || msg.main.bots.exitedWith(outcome.code);
      // Claude also prints the failure as its own message: shown once, as the error.
      const echoed = lastText as { id: string; text: string } | null;
      if (echoed && echoed.text.trim() === message.trim()) {
        conversation.items = conversation.items.filter((item) => item.id !== echoed.id);
      }
      await fail(message, message);
      return;
    }
    if (final && !sawText && final.text.trim()) {
      this.pushItem(conversation, { id: randomUUID(), kind: "assistant", text: final.text, at: this.now() });
    } else if (!final && !sawText && (outcome.code !== 0 || lastError !== null)) {
      const message = lastError ?? lastMeaningfulLine(outcome.stderr) ?? msg.main.bots.exitedWith(outcome.code);
      await fail(message, `${message}\n${outcome.stderr}`);
      return;
    }

    if (!isMaster) {
      const answer = (final?.text || (lastText as { id: string; text: string } | null)?.text || "").trim();
      const files = await this.collectFiles(
        { startedAt, outputKey: `chat-${shortId()}` },
        bot,
        cwd,
        answer,
        null,
        bot.engine === "codex" ? conversation.agentSessionId ?? null : null,
      );
      if (files.length > 0) {
        this.pushItem(conversation, { id: randomUUID(), kind: "files", files, at: this.now() });
      }
    }
  }

  /** What a child is told when the user talks to it directly. */
  private directPrompt(bot: BotConfig, cwd: string): string {
    const master = this.bots.find((item) => item.id === bot.parentId);
    return [
      `Você é o bot "${bot.name}" do Head Terminal${master ? `, do time coordenado pelo bot master "${master.name}"` : ""}. Agora o usuário está conversando direto com você.`,
      `Pasta do projeto: ${cwd}`,
      "Você roda sem terminal interativo: ninguém aprova pedidos de permissão no meio do caminho.",
      bot.engine === "codex"
        ? "Se gerar imagens com a ferramenta de imagem, o Head Terminal mostra cada uma no chat; copie para dentro do projeto só se o usuário pedir um caminho."
        : "",
      "Responda em português do Brasil.",
      "",
      "## Suas instruções",
      bot.instructions || "(nenhuma)",
    ].filter((line, index, lines) => line !== "" || lines[index - 1] !== "").join("\n");
  }

  private masterSystemPrompt(master: BotConfig): string {
    return [
      `# Você é o bot master "${master.name}" do Head Terminal`,
      `Você coordena o time de bots deste projeto, na pasta: ${master.cwd ?? ""}`,
      "O usuário fala com você por um chat do Head Terminal. Você roda sem terminal interativo: ninguém aprova pedidos de permissão no meio do caminho, então siga com o que puder fazer.",
      "",
      "## Seu jeito de trabalhar",
      "Você é um coordenador rápido: o usuário pode mandar várias mensagens seguidas, a qualquer momento, e espera resposta na hora — nunca o deixe esperando.",
      "1. Responda primeiro, em texto, em 1–3 frases: o que entendeu e o que vai fazer. Depois aja.",
      "2. Trabalho que leva mais de ~1 minuto (implementar, investigar a fundo, rodar build ou testes, gerar arquivos) NÃO é feito por você: delegue com delegate_task. Se nenhum bot do time cobre o trabalho, omita `bot`: um ajudante (Claude Code na sua conta) faz em segundo plano. Você mesmo faz só o rápido: ler um arquivo, responder uma dúvida, um comando curto.",
      "3. delegate_task nunca espera: a tarefa roda em segundo plano e você termina o seu turno. Quando ela acabar, o Head Terminal te acorda com uma [Atualização automática] trazendo o resultado: confira, conte ao usuário em poucas frases e siga com o próximo passo (delegue o que dependia dele).",
      "4. Divida o pedido em partes e delegue as independentes AO MESMO TEMPO, cada uma ao bot da especialidade certa (todas no mesmo passo). O bot começa SEM o contexto desta conversa: escreva a tarefa completa e autossuficiente (objetivo, arquivos relevantes, restrições, formato e caminho de saída).",
      "5. O usuário pode mudar de ideia no meio do caminho: ajuste na hora. Para corrigir uma tarefa em andamento, use message_task (o bot recebe o recado no próximo passo); se não der, cancel_task e delegue de novo.",
      "6. Mensagens novas do usuário chegam no meio do seu trabalho (como contexto depois de uma ferramenta, ou como aviso quando você tentar terminar): responda a elas na hora, em texto, antes de seguir.",
      "7. Às vezes uma linha rápida sua já respondeu ao usuário enquanto você estava ocupado: você recebe o resumo do que ela disse e fez. Não responda de novo; leve em conta e ajuste o que estiver fazendo.",
      "",
      "## Montar e ajustar o time",
      "- list_bots: o time, as tarefas em andamento e as rotinas (o time pode mudar entre mensagens; na dúvida, chame).",
      "- create_bot / update_bot / delete_bot: crie bots quando o usuário pedir, ou proponha quando um tipo de trabalho se repete. Antes, chame list_bot_options para escolher motor, conta, modelo e raciocínio adequados à função (Codex gera imagens; Claude Code é melhor para código, revisão e texto; raciocínio alto só para o difícil, porque é mais lento e mais caro). Escreva instruções claras: o que o bot faz, como entrega, onde salva.",
      "- Mudanças de instrução que o usuário pedir — para um bot ou para o jeito de o time trabalhar — valem na hora: use update_bot. Depois diga o que mudou.",
      "",
      "## Rotinas (agendamento)",
      "Um bot pode rodar uma tarefa sozinho, num horário: create_schedule / update_schedule / delete_schedule.",
      "- Use quando o usuário pedir algo recorrente ou de monitoramento (\"a cada 15 min veja os PRs abertos\", \"todo dia útil às 9h resuma…\", \"amanhã às 14h…\"). Se nenhum bot cobre a rotina, crie um para ela.",
      "- report=\"changes\" (padrão) para monitores: a execução só avisa quando encontra algo que mereça atenção; report=\"always\" para relatórios.",
      "- Escreva o prompt da rotina completo e autossuficiente, com as condições de alerta explícitas (ex.: \"PRs abertos há mais de 2 dias sem review, ou com CI falhando\") e como checar (ex.: gh pr list).",
      "- Quando uma rotina encontra algo, você recebe uma [Atualização automática]: conte ao usuário e, se ele tiver pedido, aja (ex.: delegue a correção).",
      "",
      "## Regras",
      "- Para arquivos gerados (imagens, áudio), passe output_path relativo à pasta do projeto (ex.: assets/img/logo.png).",
      "- Para ajustar o que um bot acabou de entregar, use continue_previous=true: ele continua a própria conversa e lembra do que fez.",
      "- Confira o resultado antes de dizer que ficou pronto: leia o código alterado; para imagens e áudio, confira se os arquivos existem.",
      "- Responda ao usuário em português do Brasil, curto: o que foi feito, por quem, e os caminhos dos arquivos.",
      "",
      ...(this.preview
        ? [
            "## Visualizador",
            "O Head Terminal tem um visualizador ao lado do chat do usuário. Use open_preview para mostrar um resultado (uma página rodando em http://localhost:..., uma imagem, um modelo 3D, um vídeo) e capture_preview + Read para VER o que uma página renderiza antes de dizer que ficou pronto.",
            "",
          ]
        : []),
      "## Time agora",
      this.rosterText(master.id) || "(nenhum bot filho ainda: use ajudantes — delegate_task sem `bot` — ou proponha ao usuário criar bots)",
      "",
      "## Instruções do usuário para você",
      master.instructions || "(nenhuma)",
    ].join("\n");
  }

  /** The quick line's prompt: the master's own, and the chat as it stands. */
  private quickSystemPrompt(master: BotConfig): string {
    const run = this.masterRuns.get(master.id);
    const doing = run ? this.conversations.get(master.id)?.activity?.text ?? msg.main.bots.activity.starting : null;
    const running = [...this.tasks.values()].filter((task) => task.masterId === master.id && task.status === "running");
    return [
      this.masterSystemPrompt(master),
      "",
      "## Agora: resposta rápida",
      doing
        ? `A sua linha principal está ocupada (agora: ${doing}). Esta é uma linha paralela sua, só para responder ao usuário NA HORA e agir rápido.`
        : "Esta é uma linha paralela sua, só para responder ao usuário NA HORA e agir rápido.",
      "- Responda já, em 1–3 frases.",
      "- Pode delegar (delegate_task, com ou sem bot), mandar recado a tarefas em andamento (message_task), cancelar tarefas e criar, ajustar ou excluir bots e rotinas.",
      "- Não edite arquivos nem rode comandos aqui: trabalho de verdade vai para um bot ou um ajudante.",
      "- A linha principal recebe esta conversa no próximo passo dela. Se o pedido muda o que ela está fazendo, diga ao usuário que ela vai se ajustar.",
      "",
      "## Conversa recente (a mais nova por último)",
      this.chatDigest(master.id) || "(vazia)",
      "",
      "## Tarefas em andamento",
      running.length > 0
        ? running.map((task) => `- [${task.id}] ${task.botName}: ${oneLine(task.task, 160)}${task.activity ? ` (agora: ${task.activity.text})` : ""}`).join("\n")
        : "(nenhuma)",
    ].join("\n");
  }

  /** The master's chat as text, for a quick line that starts without it. */
  private chatDigest(masterId: string): string {
    const items = this.conversations.get(masterId)?.items ?? [];
    const lines: string[] = [];
    for (const item of items.slice(-DIGEST_ITEMS)) {
      if (item.kind === "user") {
        lines.push(`Usuário${item.pending ? " (acabou de chegar)" : ""}: ${truncate(item.text, DIGEST_ITEM_MAX_CHARS)}`);
      } else if (item.kind === "assistant") {
        lines.push(`Você${item.lane === "quick" ? " (linha rápida)" : ""}: ${truncate(item.text, DIGEST_ITEM_MAX_CHARS)}`);
      } else if (item.kind === "delegation") {
        const task = this.tasks.get(item.taskId);
        if (task) lines.push(`[tarefa ${task.id} para ${task.botName} — ${task.status}: ${oneLine(task.task, 200)}]`);
      } else if (item.kind === "notice" || item.kind === "error") {
        lines.push(`(${oneLine(item.text, 200)})`);
      }
    }
    return lines.join("\n");
  }

  // --------------------------------------------------------- quick line

  /** A busy master's message waits a moment for the main line to read it
   * at a step; still unread then, a quick line answers it. */
  private armQuickLine(masterId: string): void {
    const timer = setTimeout(() => {
      this.graceTimers.delete(timer);
      void this.startQuickLine(masterId);
    }, this.quickGraceMs);
    timer.unref?.();
    this.graceTimers.add(timer);
  }

  private async startQuickLine(masterId: string): Promise<void> {
    if (this.disposed || !this.inbox.get(masterId)?.length) return;
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    if (!master) return;
    // The main line is free again: its next turn takes the messages.
    if (!this.masterRuns.has(masterId)) {
      void this.afterTurn(masterId);
      return;
    }
    const lines = this.quickRuns.get(masterId) ?? new Set<QuickRun>();
    // All lines busy: the first one to end picks the messages up.
    if (lines.size >= MAX_QUICK_LINES) return;
    const messages = this.takeInbox(masterId);
    const text = messages.map((item) => item.text).join("\n\n");
    const line: QuickRun = { key: `q${shortId()}-${masterId}`, masterId, process: null, stopRequested: false, actions: [] };
    lines.add(line);
    this.quickRuns.set(masterId, lines);
    this.quickKeys.set(line.key, line);
    this.addSideNote(masterId, `O usuário escreveu ${quoted(text)} — uma linha rápida sua já está respondendo; não responda você a isso.`);
    const conversation = this.conversation(masterId);
    conversation.quickReplies = lines.size;
    this.changedConversation(conversation);
    let reply = "";
    try {
      reply = await this.runQuickLine(master, line, text);
    } catch (error) {
      this.pushItem(conversation, { id: randomUUID(), kind: "error", text: errorMessage(error), at: this.now() });
    } finally {
      lines.delete(line);
      this.quickKeys.delete(line.key);
      if (lines.size === 0) this.quickRuns.delete(masterId);
      await rm(this.mcpConfigPath(line.key), { force: true }).catch(() => undefined);
      if (lines.size > 0) conversation.quickReplies = lines.size;
      else delete conversation.quickReplies;
      if (!line.stopRequested && this.bots.some((bot) => bot.id === masterId)) {
        this.addSideNote(
          masterId,
          `Sua linha rápida respondeu ao usuário: ${quoted(reply || "(nada)")}${
            line.actions.length > 0 ? `\nE fez: ${line.actions.join("; ")}` : ""
          }`,
        );
        this.changedConversation(conversation);
        // What came while every line was busy.
        if (this.inbox.get(masterId)?.length) void this.startQuickLine(masterId);
      }
    }
  }

  /** One quick answer: a fresh `claude -p` with the master's tools and the
   * chat as a digest — not the main line's session, which is mid-turn. It
   * only reads and coordinates: real work goes to a bot or a helper. */
  private async runQuickLine(master: BotConfig, line: QuickRun, text: string): Promise<string> {
    await this.assertReady(master);
    const conversation = this.conversation(master.id);
    const configPath = await this.writeMcpConfig(line.key);
    if (line.stopRequested) return "";
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", CLAUDE_PERMISSION[master.permission],
      "--mcp-config", configPath,
      "--allowedTools", `mcp__${BOTS_MCP_SERVER_NAME}`,
      "--disallowedTools", "Bash,Edit,Write,NotebookEdit,MultiEdit",
      "--append-system-prompt", this.quickSystemPrompt(master),
      "--settings", await this.liveSettingsPath(),
      "--effort", QUICK_EFFORT,
    ];
    if (master.model) args.push("--model", master.model);
    const replies: string[] = [];
    let result: Extract<AgentLineEvent, { kind: "result" }> | null = null;
    let lastError: string | null = null;
    const parse = createClaudeParser();
    const process = await this.launcher.start({
      cli: "claude",
      args,
      stdin: text,
      cwd: this.botCwd(master),
      env: {
        CLAUDE_CONFIG_DIR: this.claudeConfigDir(master.accountId),
        MCP_TOOL_TIMEOUT: String(10 * 60_000),
        MCP_TIMEOUT: "60000",
      },
      timeoutMs: QUICK_TURN_TIMEOUT_MS,
      onLine: (raw) => {
        for (const event of parse(raw)) {
          if (event.kind === "text") {
            replies.push(event.text);
            this.pushItem(conversation, { id: randomUUID(), kind: "assistant", text: event.text, at: this.now(), lane: "quick" });
            this.changedConversation(conversation);
          } else if (event.kind === "result") {
            result = event;
          } else if (event.kind === "error") {
            lastError = event.message;
          }
        }
      },
    });
    line.process = process;
    if (line.stopRequested) await process.stop();
    const outcome = await process.done;
    line.process = null;
    if (line.stopRequested || outcome.stopped === "cancelled") return replies.join("\n");
    const final = result as Extract<AgentLineEvent, { kind: "result" }> | null;
    const error = lastError as string | null;
    if (final?.isError || (!final && replies.length === 0 && (outcome.code !== 0 || error !== null))) {
      const message = (final?.isError ? final.text : null)
        || error
        || lastMeaningfulLine(outcome.stderr)
        || msg.main.bots.exitedWith(outcome.code);
      this.pushItem(conversation, {
        id: randomUUID(),
        kind: "error",
        text: message,
        at: this.now(),
        ...(isAuthFailure("claude", `${message}\n${outcome.stderr}`)
          ? { auth: { engine: "claude" as const, accountId: master.accountId } }
          : {}),
      });
      this.changedConversation(conversation);
      return "";
    }
    if (final && replies.length === 0 && final.text.trim()) {
      replies.push(final.text);
      this.pushItem(conversation, { id: randomUUID(), kind: "assistant", text: final.text, at: this.now(), lane: "quick" });
      this.changedConversation(conversation);
    }
    return replies.join("\n");
  }

  private addSideNote(masterId: string, note: string): void {
    const notes = this.sideNotes.get(masterId) ?? [];
    notes.push(note);
    this.sideNotes.set(masterId, notes.slice(-20));
  }

  private takeSideNotes(masterId: string): string[] {
    const notes = this.sideNotes.get(masterId) ?? [];
    this.sideNotes.delete(masterId);
    return notes;
  }

  private sideNotesText(notes: string[]): string {
    return `Enquanto você trabalhava, uma linha rápida sua cuidou do usuário (não responda de novo ao que ela já respondeu; leve em conta e ajuste o que estiver fazendo):\n${notes.map((note) => `- ${note}`).join("\n")}`;
  }

  /** The message that opens a master's turn, after what its quick lines
   * did since its last step. */
  private withSideNotes(masterId: string, message: string): string {
    const notes = this.takeSideNotes(masterId);
    return notes.length > 0 ? `${this.sideNotesText(notes)}\n\n---\n\n${message}` : message;
  }

  // ------------------------------------------------------------- events

  /** A result (a task that ended, a routine that found something) for the
   * master: read at its next step, or it is woken to read it. */
  private pushEvent(masterId: string, text: string): void {
    if (this.disposed || !this.bots.some((bot) => bot.id === masterId && bot.parentId === null)) return;
    const list = this.events.get(masterId) ?? [];
    list.push(text);
    this.events.set(masterId, list);
    if (!this.masterRuns.has(masterId)) this.scheduleEventTurn(masterId);
  }

  private takeEvents(masterId: string): string[] {
    const list = this.events.get(masterId) ?? [];
    this.events.delete(masterId);
    return list;
  }

  private eventText(events: string[]): string {
    return [
      "[Atualização automática do Head Terminal — não é mensagem do usuário]",
      ...events,
      "Conte ao usuário, em 1–3 frases, o que isso significa para o pedido dele e siga com o próximo passo, se houver.",
    ].join("\n\n");
  }

  /** Results that arrive together wake the master once. */
  private scheduleEventTurn(masterId: string): void {
    if (this.disposed || !this.events.get(masterId)?.length || this.eventTimers.has(masterId)) return;
    const timer = setTimeout(() => {
      this.eventTimers.delete(masterId);
      void this.wakeForEvents(masterId);
    }, this.eventDebounceMs);
    timer.unref?.();
    this.eventTimers.set(masterId, timer);
  }

  private async wakeForEvents(masterId: string): Promise<void> {
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    // Busy: its hooks hand the results over, or the turn's end does.
    if (!master || this.masterRuns.has(masterId) || this.disposed || !this.events.get(masterId)?.length) return;
    const conversation = this.conversation(masterId);
    // Its last turn failed on its login: waking it would only fail again.
    // The results wait for the user's next message (its hooks hand them on).
    const last = conversation.items.at(-1);
    if (last?.kind === "error" && last.auth) return;
    if ((this.autoWakes.get(masterId) ?? 0) >= MAX_AUTO_WAKES) {
      this.events.delete(masterId);
      this.pushItem(conversation, { id: randomUUID(), kind: "notice", text: msg.main.bots.autoWakeLimit(MAX_AUTO_WAKES), at: this.now() });
      this.changedConversation(conversation);
      return;
    }
    try {
      await this.beginTurn(master, this.eventText(this.takeEvents(masterId)), false, "event");
    } catch (error) {
      this.pushItem(conversation, { id: randomUUID(), kind: "error", text: errorMessage(error), at: this.now() });
      this.changedConversation(conversation);
    }
  }

  // ------------------------------------------------------ default master

  /** Every project has a master from the start. */
  private async ensureMasters(): Promise<void> {
    let created = false;
    for (const project of this.projects) {
      if (await this.ensureMaster(project)) created = true;
    }
    if (created) this.changedState();
  }

  /** Makes the project's master when it has none: Claude Code on the
   * default profile (else the first one logged in), the account's model,
   * no instructions of its own — how to coordinate is built in. */
  private async ensureMaster(project: BotProject): Promise<boolean> {
    if (this.bots.some((bot) => bot.parentId === null && bot.cwd === project.path)) return false;
    const accountId = await this.defaultClaudeAccount();
    const master = normalizeBot(
      {
        id: randomUUID(),
        name: DEFAULT_MASTER_NAME,
        parentId: null,
        engine: "claude",
        accountId,
        model: "",
        instructions: "",
        permission: "auto",
        cwd: project.path,
        createdAt: this.now(),
      },
      this.bots,
      this.now(),
    );
    master.cwd = project.path;
    this.bots = [...this.bots, master];
    return true;
  }

  private async defaultClaudeAccount(): Promise<string> {
    const accounts = await this.claudeAccounts();
    return accounts.find((profile) => profile.id === DEFAULT_CLAUDE_PROFILE)?.id
      ?? accounts[0]?.id
      ?? DEFAULT_CLAUDE_PROFILE;
  }

  /** What a helper runs as: the master's own engine, account and model. */
  private helperConfig(master: BotConfig): BotConfig {
    const { cwd: _cwd, ...rest } = master;
    return { ...rest, name: msg.main.bots.helperName, parentId: master.id, instructions: "" };
  }

  private rosterText(masterId: string): string {
    return this.children(masterId)
      .map((bot) => {
        const engine = bot.engine === "codex"
          ? "Codex CLI na conta ChatGPT (gera imagens com a ferramenta nativa)"
          : "Claude Code";
        const model = bot.model ? `, modelo ${bot.model}` : "";
        const about = bot.instructions
          ? oneLine(bot.instructions, ROSTER_INSTRUCTIONS_MAX_CHARS)
          : "(sem especialidade descrita)";
        return `- ${bot.name} — ${engine}${model}: ${about}`;
      })
      .join("\n");
  }

  private async writeMcpConfig(masterId: string): Promise<string> {
    const target = this.mcpConfigPath(masterId);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFileAtomically(target, `${JSON.stringify(await this.mcp.configFor(masterId), null, 2)}\n`);
    return target;
  }

  private hooksPath(key: string): string {
    return path.join(this.userDataPath, STATE_DIR, MCP_DIR, `${key}.hooks.json`);
  }

  /** The --settings file of a Claude run with hooks (a bot's chat turn,
   * `task-<id>` for a task): its hooks and the live thinking. */
  private async writeHookSettings(key: string): Promise<string> {
    const target = this.hooksPath(key);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const settings = { ...(await this.mcp.hookSettingsFor(key)), ...LIVE_SETTINGS };
    await writeFileAtomically(target, `${JSON.stringify(settings, null, 2)}\n`);
    return target;
  }

  /** The --settings file every other Claude run gets: thinking summaries
   * streamed as the bot thinks, for the live view. */
  private liveSettingsPath(): Promise<string> {
    this.liveSettings ??= (async () => {
      const target = path.join(this.userDataPath, STATE_DIR, "claude-live.json");
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFileAtomically(target, `${JSON.stringify(LIVE_SETTINGS, null, 2)}\n`);
      return target;
    })().catch((error: unknown) => {
      this.liveSettings = null;
      throw error;
    });
    return this.liveSettings;
  }

  private mcpConfigPath(masterId: string): string {
    return path.join(this.userDataPath, STATE_DIR, MCP_DIR, `${masterId}.json`);
  }

  // ---------------------------------------------------------------- MCP

  /** An MCP path's master, and the quick line it is when it is one. */
  private resolveMcpKey(key: string): { master: BotConfig; quick?: QuickRun } | null {
    const quick = this.quickKeys.get(key);
    const masterId = quick?.masterId ?? key;
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    return master ? { master, ...(quick ? { quick } : {}) } : null;
  }

  private mcpInstructions(key: string): string | null {
    const master = this.resolveMcpKey(key)?.master;
    if (!master) return null;
    return `Ferramentas para o bot master "${master.name}" coordenar o time de bots do Head Terminal: delegar (sem esperar), mandar recados a tarefas em andamento, montar o time e agendar rotinas.`;
  }

  private mcpTools(key: string): McpTool[] | null {
    const master = this.resolveMcpKey(key)?.master;
    if (!master) return null;
    const masterId = master.id;
    const names = this.children(masterId).map((bot) => bot.name);
    const roster = this.rosterText(masterId);
    const cadenceProperties = {
      every_minutes: {
        type: "integer",
        minimum: BOT_SCHEDULE_MIN_MINUTES,
        maximum: 10_080,
        description: "Rodar a cada N minutos (ex.: 15). Use isto OU at_time OU once_at.",
      },
      at_time: { type: "string", description: "Rodar todo dia neste horário, \"HH:MM\" (ex.: \"09:00\")." },
      once_at: { type: "string", description: "Rodar uma vez, nesta data e hora locais: \"AAAA-MM-DDTHH:MM\"." },
      days: {
        type: "array",
        items: { type: "integer", minimum: 0, maximum: 6 },
        description: "Dias da semana (0=domingo … 6=sábado). Padrão: todos. Dias úteis: [1,2,3,4,5].",
      },
      active_from: { type: "string", description: "Com every_minutes: só a partir deste horário, \"HH:MM\"." },
      active_until: { type: "string", description: "Com every_minutes: só até este horário, \"HH:MM\"." },
    };
    return [
      {
        name: "list_bots",
        description: "Lista o time deste master (nome, motor/conta, modelo, especialidade), as tarefas em andamento e as rotinas agendadas.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "delegate_task",
        description: [
          "Entrega uma tarefa em segundo plano e volta na hora com o id dela: NÃO espera. Quando a tarefa termina, você é acordado com o resultado (uma [Atualização automática]).",
          "O bot não vê esta conversa: a tarefa precisa ser completa e autossuficiente.",
          "Omita `bot` para um ajudante: Claude Code na sua própria conta e modelo, para trabalho que nenhum bot do time cobre.",
          "Delegue várias tarefas independentes no mesmo passo para rodarem em paralelo.",
          roster ? `Time:\n${roster}` : "Este master ainda não tem bots filhos: use ajudantes.",
        ].join("\n"),
        inputSchema: {
          type: "object",
          properties: {
            bot: {
              type: "string",
              description: `Nome do bot (veja list_bots). Omita para um ajudante.${names.length > 0 ? ` Hoje: ${names.join(", ")}.` : ""}`,
            },
            task: { type: "string", description: "A tarefa completa, com objetivo, contexto, restrições e formato de saída." },
            output_path: {
              type: "string",
              description: "Opcional: onde salvar o arquivo principal, relativo à pasta do projeto (ex.: assets/img/logo.png).",
            },
            continue_previous: {
              type: "boolean",
              description: "Continuar a conversa anterior deste bot (para ajustes no que ele acabou de fazer). Padrão false.",
              default: false,
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
      },
      {
        name: "message_task",
        description: "Manda um recado a uma tarefa em andamento (correção, mudança de rumo, informação nova): um bot Claude Code lê no próximo passo e segue ajustando. Bots Codex não recebem recados no meio do trabalho.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string", description: "Id devolvido por delegate_task (ou visto em list_bots)." },
            message: { type: "string", description: "O recado, claro e completo." },
          },
          required: ["task_id", "message"],
          additionalProperties: false,
        },
      },
      {
        name: "cancel_task",
        description: "Cancela uma tarefa em andamento.",
        inputSchema: {
          type: "object",
          properties: { task_id: { type: "string" } },
          required: ["task_id"],
          additionalProperties: false,
        },
      },
      {
        name: "list_bot_options",
        description: "Mostra o que dá para usar ao criar ou ajustar bots: motores, contas logadas, modelos de cada conta e os níveis de raciocínio de cada modelo (com os padrões).",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "create_bot",
        description: [
          "Cria um bot filho neste time. Use quando o usuário pedir, ou quando um trabalho recorrente (ou uma rotina) precisa de um especialista.",
          "Escolha motor, conta, modelo e raciocínio adequados à função (consulte list_bot_options antes):",
          "Codex gera imagens; Claude Code é melhor para código, revisão e texto.",
          "Raciocínio alto só para tarefas difíceis: é mais lento e mais caro.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Nome curto e único no projeto (até 40 caracteres)." },
            engine: { type: "string", enum: ["claude", "codex"] },
            account: { type: "string", description: "Conta Claude (nome ou id de list_bot_options). Padrão: a conta deste master. Ignorado no Codex." },
            model: { type: "string", description: "Id de um modelo da conta (list_bot_options). Vazio: o padrão da conta." },
            effort: { type: "string", description: "Nível de raciocínio que o modelo aceita (list_bot_options). Vazio: o padrão." },
            instructions: { type: "string", description: "Especialidade e regras do bot: o que ele faz, como entrega, onde salva." },
            permission: { type: "string", enum: ["auto", "edits", "full"], description: "Padrão: auto." },
          },
          required: ["name", "engine", "instructions"],
          additionalProperties: false,
        },
      },
      {
        name: "update_bot",
        description: "Ajusta um bot filho deste time (nome, motor, conta, modelo, raciocínio, instruções, permissão), na hora. Só os campos passados mudam; effort vazio volta ao padrão.",
        inputSchema: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Nome atual do bot." },
            name: { type: "string" },
            engine: { type: "string", enum: ["claude", "codex"] },
            account: { type: "string" },
            model: { type: "string" },
            effort: { type: "string" },
            instructions: { type: "string" },
            permission: { type: "string", enum: ["auto", "edits", "full"] },
          },
          required: ["bot"],
          additionalProperties: false,
        },
      },
      {
        name: "delete_bot",
        description: "Exclui um bot filho deste time (e as rotinas dele). Só quando o usuário pedir.",
        inputSchema: {
          type: "object",
          properties: { bot: { type: "string", description: "Nome do bot." } },
          required: ["bot"],
          additionalProperties: false,
        },
      },
      {
        name: "create_schedule",
        description: [
          "Agenda uma rotina: um bot roda uma tarefa sozinho, num horário (monitorar PRs, relatório diário, lembrete…).",
          "report=\"changes\" (padrão): a execução só avisa quando encontra algo que mereça atenção — ideal para monitores; report=\"always\": toda execução avisa.",
          "Passe exatamente um de every_minutes, at_time ou once_at.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Nome do bot que roda a rotina. Omita para rodar com você (um ajudante seu)." },
            title: { type: "string", description: "Nome curto da rotina (até 60 caracteres), ex.: \"Monitorar PRs\"." },
            prompt: {
              type: "string",
              description: "A tarefa de cada execução, completa e autossuficiente: o que checar, como (ex.: gh pr list …) e as condições exatas de alerta.",
            },
            report: { type: "string", enum: ["changes", "always"] },
            ...cadenceProperties,
          },
          required: ["title", "prompt"],
          additionalProperties: false,
        },
      },
      {
        name: "update_schedule",
        description: "Ajusta uma rotina (nome, tarefa, horário, report, ligada/desligada). Só os campos passados mudam; para trocar o horário, passe o novo every_minutes, at_time ou once_at.",
        inputSchema: {
          type: "object",
          properties: {
            schedule: { type: "string", description: "Id ou nome da rotina (veja list_bots)." },
            title: { type: "string" },
            prompt: { type: "string" },
            report: { type: "string", enum: ["changes", "always"] },
            enabled: { type: "boolean" },
            run_now: { type: "boolean", description: "Rodar agora, além do horário." },
            ...cadenceProperties,
          },
          required: ["schedule"],
          additionalProperties: false,
        },
      },
      {
        name: "delete_schedule",
        description: "Apaga uma rotina.",
        inputSchema: {
          type: "object",
          properties: { schedule: { type: "string", description: "Id ou nome da rotina." } },
          required: ["schedule"],
          additionalProperties: false,
        },
      },
      ...(this.preview
        ? [
            {
              name: "open_preview",
              description: "Abre algo no visualizador do Head Terminal, ao lado do chat do usuário: uma página http(s) no navegador embutido (ex.: o servidor de dev em http://localhost:5173) ou um arquivo (imagem, vídeo, áudio, modelo 3D .obj/.glb/.gltf/.fbx/.stl, texto). Use para mostrar ao usuário o que foi feito.",
              inputSchema: {
                type: "object",
                properties: {
                  url: { type: "string", description: "Página http(s) para abrir no navegador embutido." },
                  path: { type: "string", description: "Arquivo para abrir: relativo à pasta do projeto ou absoluto." },
                  title: { type: "string", description: "Título curto da aba (opcional)." },
                },
                additionalProperties: false,
              },
            },
            {
              name: "capture_preview",
              description: "Tira um print do que uma aba de navegador do visualizador está mostrando e devolve o caminho do PNG; depois use a ferramenta Read nesse caminho para ver a imagem. Abra a página antes com open_preview.",
              inputSchema: {
                type: "object",
                properties: {
                  url_contains: { type: "string", description: "Trecho da URL da aba a capturar (padrão: a aba aberta na tela)." },
                  wait_seconds: { type: "number", minimum: 0, maximum: 20, description: "Quanto esperar a página desenhar antes do print (padrão 2)." },
                },
                additionalProperties: false,
              },
            },
          ]
        : []),
    ];
  }

  private async mcpCall(
    key: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult> {
    await this.loaded;
    const resolved = this.resolveMcpKey(key);
    if (!resolved) return { text: "Master desconhecido.", isError: true };
    const { master, quick } = resolved;
    const masterId = master.id;
    // Only a line that is running may start or change things: after Stop
    // (or from a request still in flight when it ended) nothing new begins.
    const run = this.masterRuns.get(masterId);
    const live = quick ? !quick.stopRequested && this.quickKeys.has(quick.key) : Boolean(run && !run.stopRequested);
    const record = (action: string) => {
      if (quick) quick.actions.push(action);
    };
    const field = (name: string): string => (typeof args[name] === "string" ? (args[name] as string).trim() : "");

    if (name === "list_bots") {
      const running = [...this.tasks.values()].filter(
        (task) => task.masterId === masterId && task.status === "running",
      );
      const roster = this.rosterText(masterId) || "(nenhum bot filho)";
      const active = running.length > 0
        ? `\n\nEm andamento:\n${running.map((task) => `- [${task.id}] ${task.botName}${task.scheduleId ? " (rotina)" : ""}: ${oneLine(task.task, 120)}`).join("\n")}`
        : "";
      const routines = this.schedulesText(masterId);
      return { text: `Time de "${master.name}" (pasta ${master.cwd ?? ""}):\n${roster}${active}${routines ? `\n\nRotinas:\n${routines}` : ""}` };
    }

    if (name === "delegate_task") {
      if (!live || signal.aborted) return { text: msg.main.bots.stopped, isError: true };
      const botName = field("bot");
      const taskText = field("task");
      const helperName = msg.main.bots.helperName.toLocaleLowerCase();
      const helper = !botName || botName.toLocaleLowerCase() === helperName;
      const bot = helper
        ? this.helperConfig(master)
        : this.children(masterId).find((child) => child.name.toLocaleLowerCase() === botName.toLocaleLowerCase());
      if (!bot) {
        return {
          text: `Bot "${botName}" não existe neste time. Bots: ${this.children(masterId).map((child) => child.name).join(", ") || "(nenhum)"}. Omita bot para um ajudante.`,
          isError: true,
        };
      }
      if (!taskText) return { text: "A tarefa está vazia.", isError: true };
      const outputRaw = field("output_path");
      if (outputRaw && master.cwd && !resolveOutputPath(master.cwd, outputRaw)) {
        return { text: msg.main.bots.outputPathInvalid, isError: true };
      }
      try {
        const task = await this.startTask(
          master,
          bot,
          taskText.slice(0, TASK_TEXT_MAX_CHARS),
          outputRaw || undefined,
          args.continue_previous === true,
          helper ? { helper: true } : {},
        );
        record(`delegou a ${task.botName} a tarefa ${task.id} (${oneLine(taskText, 120)})`);
        return {
          text: `Tarefa ${task.id} entregue a ${task.botName}, rodando em segundo plano. Você será acordado com o resultado quando ela terminar; para corrigir o rumo, use message_task com task_id "${task.id}".`,
        };
      } catch (error) {
        return { text: errorMessage(error), isError: true };
      }
    }

    if (name === "message_task") {
      const id = field("task_id");
      const message = field("message");
      const task = this.tasks.get(id);
      if (!task || task.masterId !== masterId) return { text: `Tarefa ${id} não encontrada.`, isError: true };
      if (task.status !== "running") return { text: `A tarefa ${id} já terminou (${task.status}).`, isError: true };
      if (!message) return { text: "O recado está vazio.", isError: true };
      if (task.engine === "codex") {
        return {
          text: "Bots Codex não recebem recados no meio do trabalho. Cancele (cancel_task) e delegue de novo com o ajuste, ou espere terminar e use continue_previous=true.",
          isError: true,
        };
      }
      const notes = this.steering.get(id) ?? [];
      notes.push(message.slice(0, TASK_TEXT_MAX_CHARS));
      this.steering.set(id, notes);
      this.mirror(task, { id: randomUUID(), kind: "notice", text: msg.main.bots.steps.steered(oneLine(message, 160)), at: this.now() });
      record(`mandou um recado à tarefa ${id} de ${task.botName}`);
      return { text: `Recado entregue: ${task.botName} lê no próximo passo e segue ajustando.` };
    }

    if (name === "cancel_task") {
      const id = field("task_id");
      const task = this.tasks.get(id);
      if (!task || task.masterId !== masterId) return { text: `Tarefa ${id} não encontrada.`, isError: true };
      this.silenced.add(id);
      await this.cancelTask(id);
      record(`cancelou a tarefa ${id} de ${task.botName}`);
      return { text: `Tarefa ${id} cancelada.` };
    }

    if (name === "list_bot_options") {
      return { text: await this.botOptionsText(master) };
    }

    if (name === "create_bot" || name === "update_bot") {
      if (!live) return { text: msg.main.bots.stopped, isError: true };
      try {
        const text = await this.applyTeamChange(master, name, args);
        record(text);
        return { text };
      } catch (error) {
        return { text: errorMessage(error), isError: true };
      }
    }

    if (name === "delete_bot") {
      if (!live) return { text: msg.main.bots.stopped, isError: true };
      const wanted = field("bot").toLocaleLowerCase();
      const bot = this.children(masterId).find((child) => child.name.toLocaleLowerCase() === wanted);
      if (!bot) return { text: `Bot "${field("bot")}" não existe neste time.`, isError: true };
      await this.removeBot(bot.id);
      const conversation = this.conversation(masterId);
      this.pushItem(conversation, { id: randomUUID(), kind: "notice", text: msg.main.bots.botDeleted(master.name, bot.name), at: this.now() });
      this.changedConversation(conversation);
      record(`excluiu o bot ${bot.name}`);
      return { text: `Bot ${bot.name} excluído.` };
    }

    if (name === "create_schedule" || name === "update_schedule" || name === "delete_schedule") {
      if (!live) return { text: msg.main.bots.stopped, isError: true };
      try {
        const text = await this.applyScheduleChange(master, name, args);
        record(text);
        return { text };
      } catch (error) {
        return { text: errorMessage(error), isError: true };
      }
    }

    if (name === "open_preview" && this.preview) {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim().slice(0, 80) : undefined;
      if (url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return { text: "URL inválida.", isError: true };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { text: "Só páginas http(s) abrem no navegador embutido.", isError: true };
        }
        this.preview.requestOpen({ source: { kind: "url", url: parsed.toString() }, requestedBy: master.name, ...(title ? { title } : {}) });
        return { text: `Abri ${parsed.toString()} no visualizador do usuário.` };
      }
      if (rawPath) {
        const file = path.resolve(master.cwd ?? this.homeDir, rawPath);
        const info = await stat(file).catch(() => null);
        if (!info?.isFile()) return { text: `Arquivo não encontrado: ${file}`, isError: true };
        this.preview.requestOpen({ source: { kind: "file", path: file }, requestedBy: master.name, ...(title ? { title } : {}) });
        return { text: `Abri ${file} no visualizador do usuário.` };
      }
      return { text: "Passe url ou path.", isError: true };
    }

    if (name === "capture_preview" && this.preview) {
      const urlContains = typeof args.url_contains === "string" ? args.url_contains : undefined;
      const wait = typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
        ? Math.min(20, Math.max(0, args.wait_seconds))
        : 2;
      if (!quick) this.setActivity({ botId: masterId }, msg.main.bots.activity.capturing, "other", { phase: "tool" });
      const shot = await this.preview.captureFor(urlContains, wait * 1_000, 15_000);
      if (!shot) {
        return {
          text: "Nenhuma aba de navegador aberta no visualizador. Abra a página com open_preview e tente de novo.",
          isError: true,
        };
      }
      return { text: `Print salvo em ${shot.path} (página "${shot.title}" — ${shot.url}). Use a ferramenta Read nesse arquivo para ver a imagem.` };
    }

    return { text: `Ferramenta desconhecida: ${name}`, isError: true };
  }

  /** The Claude profiles a bot can run on: the renderer's names when it
   * sent them, else the profile folders themselves. Only logged-in-looking
   * ones (the folder exists). */
  private async claudeAccounts(): Promise<BotClaudeProfile[]> {
    let list = [...this.claudeProfiles];
    if (list.length === 0) {
      const names = await readdir(path.join(this.homeDir, ...CLAUDE_PROFILES)).catch(() => [] as string[]);
      list = names.filter((name) => BOT_ID_PATTERN.test(name)).map((name) => ({ id: name, name }));
    }
    const present: BotClaudeProfile[] = [];
    for (const profile of list) {
      const info = await stat(this.claudeConfigDir(profile.id)).catch(() => null);
      if (info?.isDirectory()) present.push(profile);
    }
    return present;
  }

  private effortLabel(effort: string): string {
    return msg.main.bots.efforts[effort] ?? effort;
  }

  /** "Codex · GPT-6.3-Astra · Alto", for notices and tool answers. */
  private setupText(bot: BotConfig, catalog: BotModelCatalog | null): string {
    const engine = bot.engine === "codex" ? "Codex" : "Claude Code";
    const model = bot.model
      ? catalog?.models.find((item) => item.id === bot.model)?.label ?? bot.model
      : msg.main.bots.defaultModel;
    return bot.effort ? `${engine} · ${model} · ${this.effortLabel(bot.effort)}` : `${engine} · ${model}`;
  }

  private async botOptionsText(master: BotConfig): Promise<string> {
    const lines: string[] = ["## Claude Code (código, revisão, texto)", "Contas:"];
    for (const profile of await this.claudeAccounts()) {
      lines.push(`- ${profile.name} (id ${profile.id})${profile.id === master.accountId ? " — a conta deste master, padrão" : ""}`);
    }
    const claude = await readModelCatalog("claude", this.claudeConfigDir(master.accountId), this.homeDir, this.env);
    lines.push(`Modelos (padrão da conta do master: ${claude.defaultModel ?? "?"}):`);
    for (const model of claude.models) {
      lines.push(`- ${model.id} (${model.label}) — raciocínio: ${model.efforts.join(", ")}${model.defaultEffort ? `; padrão ${model.defaultEffort}` : ""}`);
    }
    lines.push("", "## Codex (conta ChatGPT; gera imagens com a ferramenta nativa)");
    const account = await readCodexAccount(this.homeDir, this.env);
    if (!account.available) {
      lines.push("Sem login no Codex: não crie bots Codex agora e avise o usuário.");
      return lines.join("\n");
    }
    lines.push(`Conta: ${account.email ?? "logada"}${account.plan ? ` (${account.plan})` : ""}.`);
    const codex = await readModelCatalog("codex", this.claudeConfigDir(master.accountId), this.homeDir, this.env);
    lines.push(`Modelos (padrão: ${codex.defaultModel ?? "?"}; raciocínio padrão: ${codex.defaultEffort ?? "?"}):`);
    for (const model of codex.models) {
      lines.push(`- ${model.id} (${model.label}) — raciocínio: ${model.efforts.join(", ")}${model.defaultEffort ? `; padrão ${model.defaultEffort}` : ""}`);
    }
    return lines.join("\n");
  }

  /** create_bot / update_bot: the same rules as the editor (saveBot), plus
   * a model and a level the account really offers. */
  private async applyTeamChange(
    master: BotConfig,
    tool: "create_bot" | "update_bot",
    args: Record<string, unknown>,
  ): Promise<string> {
    const field = (key: string): string | undefined =>
      typeof args[key] === "string" ? (args[key] as string).trim() : undefined;
    let base: BotConfig;
    if (tool === "update_bot") {
      const wanted = (field("bot") ?? "").toLocaleLowerCase();
      const found = this.children(master.id).find((bot) => bot.name.toLocaleLowerCase() === wanted);
      if (!found) {
        throw new Error(`Bot "${field("bot") ?? ""}" não existe neste time. Bots: ${this.children(master.id).map((bot) => bot.name).join(", ") || "(nenhum)"}.`);
      }
      base = { ...found };
    } else {
      if (this.children(master.id).length >= MAX_CHILDREN_PER_MASTER) {
        throw new Error(`Este time já tem ${MAX_CHILDREN_PER_MASTER} bots: ajuste um existente em vez de criar outro.`);
      }
      base = {
        id: randomUUID(),
        name: "",
        parentId: master.id,
        engine: "claude",
        accountId: master.accountId,
        model: "",
        instructions: "",
        permission: "auto",
        createdAt: this.now(),
      };
    }

    const engineArg = field("engine");
    if (engineArg !== undefined && engineArg !== "claude" && engineArg !== "codex") {
      throw new Error("engine deve ser claude ou codex.");
    }
    const engine = (engineArg ?? base.engine) as BotConfig["engine"];
    const engineChanged = engine !== base.engine;

    let accountId = engine === "codex" ? CODEX_DEFAULT_ACCOUNT_ID : engineChanged ? master.accountId : base.accountId;
    const accountArg = field("account");
    if (engine === "claude" && accountArg) {
      const accounts = await this.claudeAccounts();
      const match = accounts.find(
        (profile) => profile.id === accountArg || profile.name.toLocaleLowerCase() === accountArg.toLocaleLowerCase(),
      );
      if (!match) {
        throw new Error(`Conta Claude "${accountArg}" não encontrada. Contas: ${accounts.map((profile) => profile.name).join(", ")}.`);
      }
      accountId = match.id;
    }
    if (engine === "codex" && !(await readCodexAccount(this.homeDir, this.env)).available) {
      throw new Error(msg.main.bots.codexNotLoggedIn);
    }

    const catalog = await readModelCatalog(
      engine,
      this.claudeConfigDir(engine === "claude" ? accountId : master.accountId),
      this.homeDir,
      this.env,
    );
    const modelArg = field("model");
    const model = modelArg ?? (engineChanged ? "" : base.model);
    if (model && catalog.models.length > 0 && !catalog.models.some((item) => item.id === model)) {
      throw new Error(`Modelo "${model}" não existe para ${engine}. Modelos: ${catalog.models.map((item) => item.id).join(", ")}.`);
    }
    const effortArg = field("effort");
    const effort = effortArg ?? (engineChanged || modelArg !== undefined ? "" : base.effort ?? "");
    const effective = catalog.models.find((item) => item.id === (model || catalog.defaultModel));
    // The default model unknown: a level at least one of the account's
    // models takes.
    const efforts = effective?.efforts
      ?? (engine === "claude"
        ? [...CLAUDE_EFFORTS]
        : [...new Set(catalog.models.flatMap((item) => item.efforts))]);
    if (effort && efforts.length > 0 && !efforts.includes(effort)) {
      throw new Error(`O modelo ${effective?.id ?? "padrão"} aceita raciocínio: ${efforts.join(", ")}.`);
    }

    const permissionArg = field("permission");
    const candidate: BotConfig = {
      ...base,
      name: field("name") ?? base.name,
      engine,
      accountId,
      model,
      effort,
      instructions: field("instructions") ?? base.instructions,
      permission: permissionArg === "auto" || permissionArg === "edits" || permissionArg === "full"
        ? permissionArg
        : base.permission,
    };
    await this.saveBot(candidate);
    const saved = this.bots.find((bot) => bot.id === candidate.id) ?? candidate;
    const setup = this.setupText(saved, catalog);
    const conversation = this.conversation(master.id);
    this.pushItem(conversation, {
      id: randomUUID(),
      kind: "notice",
      text: tool === "create_bot"
        ? msg.main.bots.botCreated(master.name, saved.name, setup)
        : msg.main.bots.botUpdated(master.name, saved.name, setup),
      at: this.now(),
    });
    this.changedConversation(conversation);
    return tool === "create_bot"
      ? `Bot ${saved.name} criado (${setup}). Já dá para delegar a ele com delegate_task.`
      : `Bot ${saved.name} ajustado (${setup}).`;
  }

  /** The routines of a master's team, for list_bots. */
  private schedulesText(masterId: string): string {
    const team = new Set([masterId, ...this.children(masterId).map((bot) => bot.id)]);
    return this.schedules
      .filter((schedule) => team.has(schedule.botId))
      .map((schedule) => {
        const bot = this.bots.find((item) => item.id === schedule.botId);
        const who = bot && bot.id !== masterId ? bot.name : "você (ajudante)";
        const next = schedule.enabled && schedule.nextRunAt !== null
          ? `próxima ${new Date(schedule.nextRunAt).toLocaleString("pt-BR")}`
          : "desligada";
        const last = schedule.lastRun
          ? `; última: ${schedule.lastRun.status === "quiet" ? "nada novo" : schedule.lastRun.status === "alert" ? "avisou" : schedule.lastRun.status === "running" ? "rodando" : "falhou"}`
          : "";
        return `- [${schedule.id}] "${schedule.title}" — ${who}, ${this.cadenceText(schedule.cadence)}, ${schedule.report === "changes" ? "só novidades" : "sempre avisa"}; ${next}${last}`;
      })
      .join("\n");
  }

  /** The cadence a master gave in its tool's flat fields. Null: none given. */
  private cadenceFromArgs(args: Record<string, unknown>): unknown {
    const days = Array.isArray(args.days) ? args.days : undefined;
    if (args.every_minutes !== undefined) {
      const from = typeof args.active_from === "string" ? args.active_from.trim() : "";
      const to = typeof args.active_until === "string" ? args.active_until.trim() : "";
      return {
        kind: "interval",
        minutes: args.every_minutes,
        ...(days ? { days } : {}),
        ...(from || to ? { from: from || "00:00", to: to || "23:59" } : {}),
      };
    }
    if (typeof args.at_time === "string") {
      return { kind: "daily", time: args.at_time.trim(), days: days ?? [0, 1, 2, 3, 4, 5, 6] };
    }
    if (typeof args.once_at === "string") {
      const at = new Date(args.once_at.trim()).getTime();
      if (!Number.isFinite(at)) throw new BotConfigError(msg.main.bots.scheduleInvalidTime);
      return { kind: "once", at };
    }
    return null;
  }

  /** create_schedule / update_schedule / delete_schedule: the same rules as
   * the user's form (saveSchedule). */
  private async applyScheduleChange(
    master: BotConfig,
    tool: "create_schedule" | "update_schedule" | "delete_schedule",
    args: Record<string, unknown>,
  ): Promise<string> {
    const team = [master, ...this.children(master.id)];
    const teamIds = new Set(team.map((bot) => bot.id));
    const str = (key: string): string | undefined =>
      typeof args[key] === "string" ? (args[key] as string).trim() : undefined;
    if (tool !== "create_schedule") {
      const wanted = (str("schedule") ?? "").toLocaleLowerCase();
      const schedule = this.schedules.find(
        (item) => teamIds.has(item.botId) && (item.id === str("schedule") || item.title.toLocaleLowerCase() === wanted),
      );
      if (!schedule) throw new Error(`Rotina "${str("schedule") ?? ""}" não encontrada. Rotinas:\n${this.schedulesText(master.id) || "(nenhuma)"}`);
      if (tool === "delete_schedule") {
        await this.deleteSchedule(schedule.id);
        return `Rotina "${schedule.title}" apagada.`;
      }
      const cadence = this.cadenceFromArgs(args);
      const saved = this.putSchedule(
        normalizeSchedule(
          {
            ...schedule,
            ...(str("title") !== undefined ? { title: str("title") } : {}),
            ...(str("prompt") !== undefined ? { prompt: str("prompt") } : {}),
            ...(args.report === "changes" || args.report === "always" ? { report: args.report } : {}),
            ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
            ...(cadence ? { cadence } : {}),
          },
          this.bots,
          this.schedules,
          this.now(),
        ),
      );
      if (args.run_now === true && !this.scheduleRuns.has(saved.id)) await this.fireSchedule(saved);
      this.noticeSchedule(master, saved, false);
      return `Rotina "${saved.title}" ajustada (${this.cadenceText(saved.cadence)}; ${saved.enabled ? `próxima ${saved.nextRunAt ? new Date(saved.nextRunAt).toLocaleString("pt-BR") : "—"}` : "desligada"}).`;
    }
    const botName = (str("bot") ?? "").toLocaleLowerCase();
    const bot = !botName || botName === msg.main.bots.helperName.toLocaleLowerCase()
      ? master
      : team.find((item) => item.name.toLocaleLowerCase() === botName);
    if (!bot) throw new Error(`Bot "${str("bot")}" não existe neste time. Bots: ${this.children(master.id).map((item) => item.name).join(", ") || "(nenhum)"}.`);
    const cadence = this.cadenceFromArgs(args);
    if (!cadence) throw new Error("Passe every_minutes, at_time ou once_at.");
    const saved = this.putSchedule(
      normalizeSchedule(
        {
          id: randomUUID(),
          botId: bot.id,
          title: str("title"),
          prompt: str("prompt"),
          report: args.report === "always" ? "always" : "changes",
          cadence,
          enabled: true,
          createdBy: "master",
          createdAt: this.now(),
        },
        this.bots,
        this.schedules,
        this.now(),
      ),
    );
    this.noticeSchedule(master, saved, true);
    return `Rotina "${saved.title}" agendada para ${bot.id === master.id ? "você (ajudante)" : bot.name} (${this.cadenceText(saved.cadence)}; próxima ${saved.nextRunAt ? new Date(saved.nextRunAt).toLocaleString("pt-BR") : "—"}).`;
  }

  /** "Master agendou Monitorar PRs (Revisor)" in the master's chat. */
  private noticeSchedule(master: BotConfig, schedule: BotSchedule, created: boolean): void {
    const bot = this.bots.find((item) => item.id === schedule.botId);
    const conversation = this.conversation(master.id);
    this.pushItem(conversation, {
      id: randomUUID(),
      kind: "notice",
      text: created
        ? msg.main.bots.scheduleCreated(master.name, schedule.title, bot && bot.id !== master.id ? bot.name : null)
        : msg.main.bots.scheduleUpdated(master.name, schedule.title),
      at: this.now(),
    });
    this.changedConversation(conversation);
  }

  private describeTasks(ids: string[]): McpToolResult {
    const parts: string[] = [];
    let anyError = false;
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task) continue;
      const elapsed = (task.finishedAt ?? this.now()) - task.startedAt;
      if (task.status === "running") {
        const now = task.steps.at(-1);
        const doing = task.activity?.file ? `${task.activity.text} (${task.activity.file})` : task.activity?.text ?? now;
        parts.push(`[${task.id}] ${task.botName} — ainda trabalhando (há ${seconds(elapsed)})${doing ? `; agora: ${doing}` : ""}. Você será acordado com o resultado quando ela terminar; para corrigir o rumo antes, use message_task.`);
        continue;
      }
      const header = task.status === "done"
        ? `[${task.id}] ${task.botName} — concluída em ${seconds(elapsed)}`
        : task.status === "cancelled"
          ? `[${task.id}] ${task.botName} — cancelada`
          : `[${task.id}] ${task.botName} — falhou: ${task.error ?? "erro desconhecido"}${
            task.authRequired
              ? "\nA conta deste bot está sem login. O Head Terminal abriu um terminal nessa conta para o usuário fazer login: avise o usuário e não tente de novo neste turno."
              : ""
          }`;
      if (task.status === "error") anyError = true;
      const lines = [header];
      if (task.result?.trim()) lines.push(`Resposta do bot:\n${truncate(task.result.trim(), RESULT_FOR_MASTER_MAX_CHARS)}`);
      if (task.files.length > 0) {
        lines.push(`Arquivos:\n${task.files.map((file) => `- ${file.path}`).join("\n")}`);
      }
      parts.push(lines.join("\n"));
    }
    return { text: parts.join("\n\n") || "Nenhuma tarefa.", ...(anyError && ids.length === 1 ? { isError: true } : {}) };
  }

  // -------------------------------------------------------------- tasks

  private async startTask(
    master: BotConfig,
    bot: BotConfig,
    taskText: string,
    outputPath: string | undefined,
    continuePrevious: boolean,
    origin: TaskOrigin = {},
  ): Promise<BotTask> {
    const running = [...this.tasks.values()].filter(
      (task) => task.masterId === master.id && task.status === "running",
    ).length;
    if (running >= MAX_RUNNING_TASKS_PER_MASTER) {
      throw new Error(msg.main.bots.tooManyTasks(MAX_RUNNING_TASKS_PER_MASTER));
    }

    const task: BotTask = {
      id: shortId(),
      masterId: master.id,
      botId: bot.id,
      botName: bot.name,
      engine: bot.engine,
      task: taskText,
      ...(outputPath ? { outputPath } : {}),
      status: "running",
      startedAt: this.now(),
      steps: [],
      files: [],
      ...(origin.scheduleId ? { scheduleId: origin.scheduleId } : {}),
      ...(origin.helper ? { helper: true } : {}),
    };
    this.tasks.set(task.id, task);
    this.pruneTasks();
    if (origin.scheduleId) {
      // A routine run shows in the chats only if it turns out to matter.
      this.deferred.set(task.id, []);
    } else {
      const conversation = this.conversation(master.id);
      this.pushItem(conversation, { id: randomUUID(), kind: "delegation", taskId: task.id, at: task.startedAt });
      this.changedConversation(conversation);
      // The same task opens in the bot's own chat, where its work shows live.
      this.mirror(task, { id: randomUUID(), kind: "delegation", taskId: task.id, at: task.startedAt });
    }
    this.changedTask(task);

    let stopRequested = false;
    let process: RunningAgentProcess | null = null;
    const done = this.runTask(master, bot, task, continuePrevious, (started) => {
      process = started;
      if (stopRequested) void started.stop();
    }, () => stopRequested)
      .catch((error: unknown) => {
        if (task.status === "running") {
          task.status = "error";
          task.error = errorMessage(error);
        }
      })
      .finally(() => {
        if (task.status === "running") task.status = "done";
        task.finishedAt ??= this.now();
        this.taskRuns.delete(task.id);
        this.steering.delete(task.id);
        void rm(this.hooksPath(`task-${task.id}`), { force: true }).catch(() => undefined);
        this.clearActivity({ task });
        if (task.files.length > 0) {
          this.mirror(task, { id: randomUUID(), kind: "files", files: task.files.map((file) => ({ ...file })), at: this.now(), taskId: task.id });
        }
        if (task.status === "error" && task.error) {
          this.mirror(task, {
            id: randomUUID(),
            kind: "error",
            text: task.error,
            at: this.now(),
            taskId: task.id,
            ...(task.authRequired ? { auth: task.authRequired } : {}),
          });
        }
        this.changedTask(task);
        this.taskSettled(task);
      });
    this.taskRuns.set(task.id, {
      done,
      stop: async () => {
        stopRequested = true;
        await (process as RunningAgentProcess | null)?.stop();
      },
    });
    return task;
  }

  /** A task ended: a routine's run is weighed; anything else wakes its
   * master with the result — unless the master itself stopped it. */
  private taskSettled(task: BotTask): void {
    const silenced = this.silenced.delete(task.id);
    if (task.scheduleId) {
      this.settleScheduleRun(task);
      return;
    }
    if (silenced || task.status === "cancelled" || this.disposed) return;
    this.pushEvent(task.masterId, this.describeTasks([task.id]).text);
  }

  private async runTask(
    master: BotConfig,
    bot: BotConfig,
    task: BotTask,
    continuePrevious: boolean,
    onStarted: (process: RunningAgentProcess) => void,
    stopRequested: () => boolean,
  ): Promise<void> {
    await this.assertReady(bot);
    if (stopRequested()) {
      task.status = "cancelled";
      task.error = msg.main.bots.cancelled;
      return;
    }
    const cwd = master.cwd ?? this.homeDir;
    const outputAbs = task.outputPath ? resolveOutputPath(cwd, task.outputPath) : null;
    const sessionKey = `${master.id}:${bot.id}`;
    const resumeId = continuePrevious ? this.childSessions.get(sessionKey) : undefined;
    const prompt = this.childPrompt(master, bot, task, cwd, outputAbs);

    let cli: AgentCli;
    let args: string[];
    const env: Record<string, string> = {};
    if (bot.engine === "claude") {
      cli = "claude";
      args = [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode", CLAUDE_PERMISSION[bot.permission],
      ];
      if (bot.model) args.push("--model", bot.model);
      if (bot.effort) args.push("--effort", bot.effort);
      if (resumeId) args.push("--resume", resumeId);
      // Its own hooks: what the master tells it mid-way arrives at its next step.
      args.push("--settings", await this.writeHookSettings(`task-${task.id}`));
      env.CLAUDE_CONFIG_DIR = this.claudeConfigDir(bot.accountId);
    } else {
      cli = "codex";
      args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", ...CODEX_PERMISSION[bot.permission]];
      if (bot.model) args.push("--model", bot.model);
      // A bare word is read as a string when it is not TOML, and passes a
      // .cmd shim untouched.
      if (bot.effort) args.push("-c", `model_reasoning_effort=${bot.effort}`);
      if (resumeId) args.push("resume", resumeId);
      args.push("-");
    }

    let sessionId: string | null = null;
    let lastText = "";
    let result: Extract<AgentLineEvent, { kind: "result" }> | null = null;
    let lastError: string | null = null;
    const parse = bot.engine === "claude" ? createClaudeParser() : parseCodexLine;
    this.setActivity({ task }, msg.main.bots.activity.starting, "other", { phase: "starting" });
    const process = await this.launcher.start({
      cli,
      args,
      stdin: prompt,
      cwd,
      env,
      timeoutMs: TASK_TIMEOUT_MS,
      onLine: (line) => {
        for (const event of parse(line)) {
          if (event.kind === "session") {
            sessionId = event.sessionId;
            this.childSessions.set(sessionKey, event.sessionId);
          } else if (event.kind === "text") {
            lastText = event.text;
            this.mirror(task, { id: randomUUID(), kind: "assistant", text: event.text, at: this.now(), taskId: task.id });
          } else if (event.kind === "tool" && event.step) {
            this.addStep(task, event.step);
            this.mirror(task, { id: randomUUID(), kind: "step", text: event.step, at: this.now(), taskId: task.id });
          } else if (event.kind === "step") {
            this.addStep(task, event.text);
            this.mirror(task, { id: randomUUID(), kind: "step", text: event.text, at: this.now(), taskId: task.id });
          } else if (event.kind === "result") {
            result = event;
            if (event.costUsd !== null) task.costUsd = event.costUsd;
          } else if (event.kind === "error") {
            lastError = event.message;
          } else if (event.kind === "activity") {
            this.setActivity({ task }, event.text, event.category, event);
          } else if (event.kind === "thought") {
            this.mirror(task, { id: randomUUID(), kind: "thought", text: event.text, at: this.now(), taskId: task.id });
          } else if (event.kind === "output") {
            this.mirror(task, {
              id: randomUUID(),
              kind: "output",
              text: event.text,
              at: this.now(),
              taskId: task.id,
              ...(event.label ? { label: event.label } : {}),
              ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
            });
          }
        }
      },
    });
    onStarted(process);
    const outcome = await process.done;

    if (outcome.stopped === "cancelled" || stopRequested()) {
      task.status = "cancelled";
      task.error = msg.main.bots.cancelled;
      return;
    }
    if (outcome.stopped === "timeout") {
      task.status = "error";
      task.error = msg.main.bots.timedOut(Math.round(TASK_TIMEOUT_MS / 60_000));
      return;
    }

    const final = result as Extract<AgentLineEvent, { kind: "result" }> | null;
    const text = (final?.text || lastText).trim();
    task.result = text || undefined;
    task.files = await this.collectFiles(
      { startedAt: task.startedAt, outputKey: task.id, step: (step) => this.addStep(task, step) },
      bot,
      cwd,
      text,
      outputAbs,
      sessionId,
    );

    const failed = final?.isError === true || (!text && (outcome.code !== 0 || lastError !== null));
    if (failed) {
      task.status = "error";
      task.error = (final?.isError ? final.text : null)
        || lastError
        || lastMeaningfulLine(outcome.stderr)
        || msg.main.bots.exitedWith(outcome.code);
      if (isAuthFailure(bot.engine, `${task.error}\n${outcome.stderr}`)) {
        task.authRequired = { engine: bot.engine, accountId: bot.accountId };
      }
      return;
    }
    if (!text && task.files.length === 0) {
      task.status = "error";
      task.error = msg.main.bots.emptyReply;
      return;
    }
    task.status = "done";
  }

  private childPrompt(
    master: BotConfig,
    bot: BotConfig,
    task: BotTask,
    cwd: string,
    outputAbs: string | null,
  ): string {
    const lines: string[] = [];
    if (bot.instructions) lines.push(bot.instructions, "", "---", "");
    lines.push(
      `Você é o bot "${bot.name}" de um time coordenado pelo bot master "${master.name}". Você roda sem interface: ninguém vai responder perguntas, então decida sozinho e vá até o fim.`,
      `Pasta do projeto: ${cwd}`,
      "",
      "## Tarefa",
      task.task,
    );
    if (outputAbs) {
      lines.push("", "## Saída", `Salve o resultado principal em: ${outputAbs} (crie as pastas que faltarem).`);
    }
    if (bot.engine === "codex") {
      lines.push(
        "",
        outputAbs
          ? "Se gerar imagens com a ferramenta de imagem, copie a imagem final para o caminho pedido acima: a ferramenta salva fora do projeto."
          : "Se gerar imagens com a ferramenta de imagem, não copie para dentro do projeto: o Head Terminal guarda a imagem e entrega o caminho ao master.",
      );
    }
    if (bot.engine === "claude") {
      lines.push("", "O master pode te mandar recados no meio do trabalho (chegam como contexto depois de uma ferramenta): siga-os, ajustando o que for preciso.");
    }
    lines.push("", "Ao terminar, responda com um resumo curto do que fez e o caminho completo de cada arquivo que criou ou alterou.");
    return lines.join("\n");
  }

  /**
   * The media a task produced: the files its answer names (and the output
   * path it was given) that were written during the task. Codex saves the
   * images it generates under `~/.codex/generated_images/<thread>`; when the
   * bot did not copy any into the project, they are copied here so the
   * master can use them.
   */
  private async collectFiles(
    origin: { startedAt: number; outputKey: string; step?: (text: string) => void },
    bot: BotConfig,
    cwd: string,
    text: string,
    outputAbs: string | null,
    sessionId: string | null,
  ): Promise<BotFileOutput[]> {
    const since = origin.startedAt - MTIME_SLACK_MS;
    const candidates = new Set(mentionedFiles(text, cwd, MEDIA_EXT));
    if (outputAbs) candidates.add(outputAbs);
    const kept: string[] = [];
    for (const candidate of candidates) {
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= since) kept.push(path.normalize(candidate));
    }

    if (bot.engine === "codex" && sessionId && !kept.some((file) => IMAGE_EXT.test(file))) {
      const generated = await this.generatedImages(sessionId, since);
      for (const [index, image] of generated.entries()) {
        // The last image is the final one: it takes the path the master
        // asked for; any earlier draft goes next to the bot's other outputs.
        const intoProject = Boolean(outputAbs && IMAGE_EXT.test(outputAbs) && index === generated.length - 1);
        const target = intoProject && outputAbs
          ? outputAbs
          : path.join(this.userDataPath, STATE_DIR, OUTPUT_DIR, origin.outputKey, `${slugify(bot.name)}-${path.basename(image)}`);
        try {
          await mkdir(path.dirname(target), { recursive: true });
          if (intoProject && !(await isInsideRealFolder(cwd, path.dirname(target)))) {
            throw new Error(msg.main.bots.outputPathInvalid);
          }
          await copyFile(image, target);
          kept.push(target);
          origin.step?.(msg.main.bots.steps.copiedImage(intoProject ? path.relative(cwd, target) : target));
        } catch (error) {
          this.log("bots.copy_image_failed", { reason: errorMessage(error) });
          kept.push(image);
        }
      }
    }

    return [...new Set(kept)].map((file) => ({ path: file, kind: fileKind(file) }));
  }

  private async generatedImages(threadId: string, since: number): Promise<string[]> {
    if (!AGENT_SESSION_ID.test(threadId)) return [];
    const dir = codexGeneratedImagesDir(this.homeDir, threadId, this.env);
    const names = await readdir(dir).catch(() => [] as string[]);
    const found: Array<{ file: string; mtime: number }> = [];
    for (const name of names) {
      if (!IMAGE_EXT.test(name)) continue;
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= since) found.push({ file, mtime: info.mtimeMs });
    }
    return found.sort((left, right) => left.mtime - right.mtime).map((entry) => entry.file);
  }

  /**
   * The live "what is it doing" line of a chat turn or a task. Sent as a
   * small `activity` event, at most about once a second for updates of the
   * same activity (thinking ticks), at once when it changes kind.
   */
  private setActivity(
    target: { botId: string } | { task: BotTask },
    text: string,
    category: ActivityCategory,
    extra: Pick<BotActivity, "phase" | "detail" | "file" | "tokens"> = {},
  ): void {
    if (!text) return;
    const holder: { activity?: BotActivity } | undefined =
      "task" in target ? target.task : this.conversations.get(target.botId);
    if (!holder) return;
    const key = "task" in target ? `task:${target.task.id}` : `bot:${target.botId}`;
    const now = this.now();
    const previous = holder.activity;
    const meta = this.activityMeta.get(key);
    const samePhase = Boolean(previous && (extra.phase ? previous.phase === extra.phase : meta?.category === category));
    const activity: BotActivity = {
      text,
      since: samePhase && previous ? previous.since : now,
      ...(extra.phase ? { phase: extra.phase } : {}),
      ...(extra.detail ? { detail: extra.detail } : {}),
      ...(extra.file ? { file: extra.file } : {}),
      ...(extra.tokens !== undefined ? { tokens: extra.tokens } : {}),
    };
    if (
      previous
      && previous.text === activity.text
      && previous.phase === activity.phase
      && previous.detail === activity.detail
      && previous.file === activity.file
      && previous.tokens === activity.tokens
    ) {
      return;
    }
    holder.activity = activity;
    const sentAt = meta?.sentAt ?? 0;
    this.activityMeta.set(key, { category, sentAt, timer: meta?.timer });
    // Streaming (thinking, a file being typed): one event per window at
    // most, and the latest always goes out when the window ends.
    if (samePhase && now - sentAt < ACTIVITY_STREAM_MS) {
      if (!meta?.timer) {
        const timer = setTimeout(() => this.flushActivity(target, key), ACTIVITY_STREAM_MS - (now - sentAt));
        timer.unref?.();
        this.activityMeta.set(key, { category, sentAt, timer });
      }
      return;
    }
    this.sendActivity(target, key, activity, category);
  }

  private flushActivity(target: { botId: string } | { task: BotTask }, key: string): void {
    const meta = this.activityMeta.get(key);
    if (!meta) return;
    meta.timer = undefined;
    const holder: { activity?: BotActivity } | undefined =
      "task" in target ? target.task : this.conversations.get(target.botId);
    if (holder?.activity) this.sendActivity(target, key, holder.activity, meta.category);
  }

  private sendActivity(
    target: { botId: string } | { task: BotTask },
    key: string,
    activity: BotActivity,
    category: ActivityCategory,
  ): void {
    const meta = this.activityMeta.get(key);
    if (meta?.timer) clearTimeout(meta.timer);
    this.activityMeta.set(key, { category, sentAt: this.now() });
    this.emit({
      type: "activity",
      ...("task" in target ? { taskId: target.task.id } : { botId: target.botId }),
      activity: { ...activity },
    });
  }

  private clearActivity(target: { botId: string } | { task: BotTask }): void {
    const holder: { activity?: BotActivity } | undefined =
      "task" in target ? target.task : this.conversations.get(target.botId);
    const key = "task" in target ? `task:${target.task.id}` : `bot:${target.botId}`;
    const meta = this.activityMeta.get(key);
    if (meta?.timer) clearTimeout(meta.timer);
    this.activityMeta.delete(key);
    if (!holder?.activity) return;
    delete holder.activity;
    this.emit({
      type: "activity",
      ...("task" in target ? { taskId: target.task.id } : { botId: target.botId }),
      activity: null,
    });
  }

  /** A line of a task's work, in the chat of the bot doing it (held back
   * while a routine run may still turn out to be nothing new). A helper
   * has no chat of its own: its card in the master's chat is its view. */
  private mirror(task: BotTask, item: BotChatItem): void {
    const held = this.deferred.get(task.id);
    if (held) {
      const previous = held.at(-1);
      if (item.kind === "assistant" && previous?.kind === "assistant" && previous.text === item.text) return;
      held.push(item);
      if (held.length > BOT_CONVERSATION_MAX_ITEMS) held.splice(0, held.length - BOT_CONVERSATION_MAX_ITEMS);
      return;
    }
    if (task.helper || !this.bots.some((bot) => bot.id === task.botId)) return;
    const conversation = this.conversation(task.botId);
    // A Claude reply also arrives again as the final result: shown once.
    if (item.kind === "assistant") {
      const previous = conversation.items.at(-1);
      if (previous?.kind === "assistant" && previous.taskId === task.id && previous.text === item.text) return;
    }
    this.pushItem(conversation, item);
    this.changedConversation(conversation);
  }

  private addStep(task: BotTask, step: string): void {
    if (task.steps.at(-1) === step) return;
    task.steps.push(step);
    if (task.steps.length > BOT_TASK_MAX_STEPS) task.steps.splice(0, task.steps.length - BOT_TASK_MAX_STEPS);
    this.changedTask(task);
  }

  private pruneTasks(): void {
    if (this.tasks.size <= MAX_TASKS_KEPT) return;
    const finished = [...this.tasks.values()]
      .filter((task) => task.status !== "running")
      .sort((left, right) => left.startedAt - right.startedAt);
    for (const task of finished.slice(0, this.tasks.size - MAX_TASKS_KEPT)) this.tasks.delete(task.id);
  }

  // ------------------------------------------------------------ helpers

  /** The project for a folder, opened (and checked to exist) if new. */
  private async openProject(folder: string): Promise<BotProject> {
    const known = this.findProject(folder);
    if (known) return known;
    const normalized = normalizeFolder(folder);
    if (!normalized) throw new BotConfigError(msg.main.bots.masterNeedsFolder);
    const info = await stat(normalized).catch(() => null);
    if (!info?.isDirectory()) throw new BotConfigError(msg.main.bots.folderNotFound(normalized));
    const project: BotProject = {
      path: normalized,
      name: path.basename(normalized) || normalized,
      addedAt: this.now(),
    };
    this.projects = [project, ...this.projects];
    return project;
  }

  private findProject(folder: string): BotProject | undefined {
    const normalized = normalizeFolder(folder);
    if (!normalized) return undefined;
    const key = folderKey(normalized);
    return this.projects.find((project) => folderKey(project.path) === key);
  }

  private snapshot(): BotsState {
    return {
      projects: this.projects.map((project) => ({ ...project })),
      bots: this.bots.map((bot) => ({ ...bot })),
      conversations: Object.fromEntries(
        [...this.conversations.entries()].map(([id, conversation]) => [id, this.cloneConversation(conversation)]),
      ),
      tasks: Object.fromEntries([...this.tasks.entries()].map(([id, task]) => [id, this.cloneTask(task)])),
      schedules: this.schedules.map((schedule) => this.cloneSchedule(schedule)),
    };
  }

  private cloneSchedule(schedule: BotSchedule): BotSchedule {
    return {
      ...schedule,
      cadence: { ...schedule.cadence, ...("days" in schedule.cadence && schedule.cadence.days ? { days: [...schedule.cadence.days] } : {}) } as BotScheduleCadence,
      ...(schedule.lastRun ? { lastRun: { ...schedule.lastRun } } : {}),
    };
  }

  private cloneConversation(conversation: BotConversation): BotConversation {
    return { ...conversation, items: conversation.items.map((item) => ({ ...item })) };
  }

  private cloneTask(task: BotTask): BotTask {
    return { ...task, steps: [...task.steps], files: task.files.map((file) => ({ ...file })) };
  }

  private findBot(botId: string): BotConfig {
    const bot = this.bots.find((item) => item.id === botId);
    if (!bot) throw new BotConfigError(msg.main.bots.botNotFound);
    return bot;
  }

  private findMaster(masterId: string): BotConfig {
    const bot = this.findBot(masterId);
    if (bot.parentId !== null) throw new BotConfigError(msg.main.bots.notAMaster);
    return bot;
  }

  /** Where a bot works: its master's project folder. */
  private botCwd(bot: BotConfig): string {
    const master = bot.parentId === null ? bot : this.bots.find((item) => item.id === bot.parentId);
    return master?.cwd ?? this.homeDir;
  }

  private children(masterId: string): BotConfig[] {
    return this.bots.filter((bot) => bot.parentId === masterId);
  }

  private conversation(masterId: string): BotConversation {
    let conversation = this.conversations.get(masterId);
    if (!conversation) {
      conversation = { botId: masterId, items: [], running: false };
      this.conversations.set(masterId, conversation);
    }
    return conversation;
  }

  private pushItem(conversation: BotConversation, item: BotChatItem): void {
    conversation.items.push(item);
    if (conversation.items.length > BOT_CONVERSATION_MAX_ITEMS) {
      conversation.items.splice(0, conversation.items.length - BOT_CONVERSATION_MAX_ITEMS);
    }
  }

  /** The Claude profile folder the terminals log in with; never ~/.claude. */
  private claudeConfigDir(accountId: string): string {
    if (!BOT_ID_PATTERN.test(accountId)) throw new BotConfigError(msg.main.bots.invalidAccount);
    return path.join(this.homeDir, ...CLAUDE_PROFILES, accountId);
  }

  /** The bot's account is signed in, and its folder is there. */
  private async assertReady(bot: BotConfig): Promise<void> {
    if (bot.engine === "claude") {
      const info = await stat(this.claudeConfigDir(bot.accountId)).catch(() => null);
      if (!info?.isDirectory()) throw new BotConfigError(msg.main.bots.claudeProfileMissing(bot.name));
    } else {
      const account = await readCodexAccount(this.homeDir, this.env);
      if (!account.available) throw new BotConfigError(msg.main.bots.codexNotLoggedIn);
    }
    const cwd = this.botCwd(bot);
    const info = await stat(cwd).catch(() => null);
    if (!info?.isDirectory()) throw new BotConfigError(msg.main.bots.folderNotFound(cwd));
  }

  /** Only files some task produced can be previewed, opened or revealed. */
  private allowedFile(target: string): string | null {
    if (typeof target !== "string" || !target) return null;
    const normalized = path.normalize(target);
    for (const task of this.tasks.values()) {
      if (task.files.some((file) => path.normalize(file.path) === normalized)) return normalized;
    }
    for (const conversation of this.conversations.values()) {
      for (const item of conversation.items) {
        if (item.kind === "files" && item.files.some((file) => path.normalize(file.path) === normalized)) {
          return normalized;
        }
      }
    }
    return null;
  }

  private emit(event: BotsEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log("bots.listener_failed", { reason: errorMessage(error) });
      }
    }
  }

  private changedState(): void {
    this.emit({ type: "state", state: this.snapshot() });
    this.scheduleSave();
  }

  private changedConversation(conversation: BotConversation): void {
    this.emit({ type: "conversation", conversation: this.cloneConversation(conversation) });
    this.scheduleSave();
  }

  private changedTask(task: BotTask): void {
    this.emit({ type: "task", task: this.cloneTask(task) });
    this.scheduleSave();
  }

  // -------------------------------------------------------- persistence

  private statePath(): string {
    return path.join(this.userDataPath, STATE_DIR, STATE_FILE);
  }

  private async load(): Promise<void> {
    let parsed: Partial<PersistedBots> | null = null;
    try {
      parsed = JSON.parse(await readFile(this.statePath(), "utf8")) as Partial<PersistedBots>;
    } catch {
      // First run, or a damaged file: start empty.
    }
    if (!parsed || parsed.version !== STATE_VERSION) return;
    this.bots = sanitizeLoadedBots(parsed.bots);
    for (const value of Array.isArray(parsed.projects) ? parsed.projects : []) {
      const folder = typeof value?.path === "string" ? normalizeFolder(value.path) : null;
      if (!folder || this.projects.some((project) => folderKey(project.path) === folderKey(folder))) continue;
      this.projects.push({
        path: folder,
        name: path.basename(folder) || folder,
        addedAt: typeof value.addedAt === "number" ? value.addedAt : 0,
      });
    }
    // Masters saved before projects existed (or with another spelling of
    // the folder) bring their project along.
    for (const master of this.bots.filter((bot) => bot.parentId === null && bot.cwd)) {
      const folder = normalizeFolder(master.cwd as string) ?? (master.cwd as string);
      let project = this.projects.find((item) => folderKey(item.path) === folderKey(folder));
      if (!project) {
        project = { path: folder, name: path.basename(folder) || folder, addedAt: master.createdAt };
        this.projects.push(project);
      }
      master.cwd = project.path;
    }
    this.projects.sort((left, right) => right.addedAt - left.addedAt);
    const known = new Set(this.bots.map((bot) => bot.id));

    // Keyed by bot id; files saved before every bot had a chat called the
    // same field `masterId`.
    for (const [id, value] of Object.entries(parsed.conversations ?? {})) {
      if (!known.has(id) || !value || !Array.isArray(value.items)) continue;
      this.conversations.set(id, {
        botId: id,
        // A saved turn is over: no `running`, no live activity.
        items: value.items.filter(isChatItem).slice(-BOT_CONVERSATION_MAX_ITEMS),
        ...(typeof value.agentSessionId === "string" && AGENT_SESSION_ID.test(value.agentSessionId)
          ? { agentSessionId: value.agentSessionId }
          : {}),
        running: false,
      });
    }
    for (const value of Object.values(parsed.tasks ?? {})) {
      if (!isTask(value)) continue;
      const { activity: _stale, ...saved } = value;
      const task: BotTask = {
        ...saved,
        steps: value.steps.filter((step): step is string => typeof step === "string"),
        files: value.files.filter(
          (file): file is BotFileOutput => Boolean(file) && typeof file.path === "string",
        ),
      };
      // A task that was running when the app closed was killed with it.
      if (task.status === "running") {
        task.status = "cancelled";
        task.error = msg.main.bots.interruptedByQuit;
        task.finishedAt ??= task.startedAt;
      }
      this.tasks.set(task.id, task);
    }
    this.pruneTasks();
    for (const [key, value] of Object.entries(parsed.childSessions ?? {})) {
      if (typeof value === "string" && AGENT_SESSION_ID.test(value)) this.childSessions.set(key, value);
    }
    this.schedules = sanitizeLoadedSchedules(parsed.schedules, this.bots, this.now());
  }

  private scheduleSave(): void {
    if (this.disposed) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    // Busy tasks emit a step every few hundred ms; the debounce alone would
    // never fire while they run.
    this.firstPendingSave ??= this.now();
    const wait = this.now() - this.firstPendingSave >= SAVE_MAX_WAIT_MS ? 0 : SAVE_DEBOUNCE_MS;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.firstPendingSave = null;
      void this.writeState().catch((error: unknown) => {
        this.log("bots.save_failed", { reason: errorMessage(error) });
      });
    }, wait);
    this.saveTimer.unref?.();
  }

  private writeState(): Promise<void> {
    const payload: PersistedBots = {
      version: STATE_VERSION,
      projects: this.projects,
      bots: this.bots,
      conversations: Object.fromEntries(this.conversations),
      tasks: Object.fromEntries(this.tasks),
      childSessions: Object.fromEntries(this.childSessions),
      schedules: this.schedules,
    };
    const contents = `${JSON.stringify(payload)}\n`;
    this.saving = this.saving
      .catch(() => undefined)
      .then(async () => {
        await mkdir(path.dirname(this.statePath()), { recursive: true, mode: 0o700 });
        await writeFileAtomically(this.statePath(), contents);
      });
    return this.saving;
  }
}
