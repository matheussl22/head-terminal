import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { msg } from "../../../src/i18n";
import {
  BOT_CONVERSATION_MAX_ITEMS,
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
  resolveOutputPath,
  sanitizeLoadedBots,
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
 * The bots layer, main side. Owns the team (BotConfig), each master's chat,
 * and every delegation (BotTask); runs them all as headless agent CLIs on
 * accounts the user is already signed in to; persists to
 * `<userData>/bots/bots.v1.json`; and tells the renderer every change.
 *
 * A master turn is one `claude -p` (resumed turn after turn) whose
 * `--mcp-config` points at BotsMcpServer: its `delegate_task` tool lands
 * here and starts a child — `claude -p` on another profile, or `codex exec`
 * on the ChatGPT login, which can generate images. What is told to the
 * agents is behaviour and stays in Portuguese, like the voice brainstorm's.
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
/** How long a wait asked for right after a mid-turn message waits for the
 * master's answer text to arrive first. */
const OWED_REPLY_GRACE_MS = 400;
/** Claude streams a summary of its thinking as it thinks (in English). */
const LIVE_SETTINGS = { showThinkingSummaries: true } as const;
const MASTER_TURN_TIMEOUT_MS = 3 * 60 * 60_000;
const TASK_TIMEOUT_MS = 60 * 60_000;
/** How long `delegate_task` holds the master when it waits. */
const DELEGATE_WAIT_MS = 20 * 60_000;
/** A master checking in every few minutes sees the team's progress (the
 * last step of each task) without holding the turn for the whole job. */
const WAIT_DEFAULT_SECONDS = 300;
const WAIT_MAX_SECONDS = 1_800;
/** What a tool result carries of a bot's answer. */
const RESULT_FOR_MASTER_MAX_CHARS = 8_000;
const TASK_TEXT_MAX_CHARS = 20_000;
const PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
const ROSTER_INSTRUCTIONS_MAX_CHARS = 280;
/** A file older than the task by more than this was not made by it. */
const MTIME_SLACK_MS = 2_000;
/** Where Claude keeps the profiles the terminals log in with. */
const CLAUDE_PROFILES = [".head-terminal", "claude-profiles"];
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
}

interface TaskRun {
  done: Promise<void>;
  stop(): Promise<void>;
}

interface MasterRun {
  process: RunningAgentProcess | null;
  stopRequested: boolean;
  /** Messages handed over mid-turn that the master has not answered in
   * text yet: it is held to answer before it goes back to waiting. */
  owesReply?: string[];
}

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
  /** A master's waits (wait_for_tasks, delegate_task) that end early when
   * the user writes, so the message is read at once. */
  private readonly inboxWaiters = new Map<string, Set<() => void>>();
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
    this.mcp = options.mcp ?? new BotsMcpServer({
      log: this.log,
      handler: {
        instructions: (masterId) => this.mcpInstructions(masterId),
        tools: (masterId) => this.mcpTools(masterId),
        callTool: (masterId, name, args, signal) => this.mcpCall(masterId, name, args, signal),
        hook: (masterId, event) => this.hookAnswer(masterId, event),
      },
    });
    this.loaded = this.load();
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
    await this.openProject(folder);
    this.changedState();
    return this.snapshot();
  }

  async removeProject(folder: string): Promise<BotsState> {
    await this.loaded;
    const project = this.findProject(folder);
    if (project) {
      for (const master of this.bots.filter((bot) => bot.parentId === null && bot.cwd === project.path)) {
        await this.deleteBot(master.id);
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

  async deleteBot(botId: string): Promise<BotsState> {
    await this.loaded;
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
      await rm(this.mcpConfigPath(bot.id), { force: true }).catch(() => undefined);
    }
    await Promise.all(
      [...this.tasks.values()]
        .filter((task) => removed.has(task.botId) && task.status === "running")
        .map((task) => this.cancelTask(task.id)),
    );
    this.bots = this.bots.filter((item) => !removed.has(item.id));
    this.changedState();
    return this.snapshot();
  }

  async send(botId: string, text: string): Promise<void> {
    await this.loaded;
    const target = this.findBot(botId);
    const message = text.trim();
    if (!message) throw new BotConfigError(msg.main.bots.messageEmpty);
    if (message.length > BOT_MESSAGE_MAX_LENGTH) {
      throw new BotConfigError(msg.main.bots.messageTooLong(BOT_MESSAGE_MAX_LENGTH));
    }
    const conversation = this.conversation(target.id);
    if (conversation.running || this.masterRuns.has(target.id)) {
      // Working: the message waits in the bot's inbox. A master gets it at
      // its next step (the turn's hooks); anything left is the next turn.
      const item: BotChatItem = { id: randomUUID(), kind: "user", text: message, at: this.now(), pending: true };
      this.pushItem(conversation, item);
      const queued = this.inbox.get(target.id) ?? [];
      queued.push({ itemId: item.id, text: message });
      this.inbox.set(target.id, queued);
      this.changedConversation(conversation);
      for (const wake of this.inboxWaiters.get(target.id) ?? []) wake();
      return;
    }
    await this.beginTurn(target, message, true);
  }

  /** Starts one turn of a bot's chat; the turn after it runs whatever
   * arrived too late to be handed over mid-turn. */
  private async beginTurn(target: BotConfig, message: string, showUserItem: boolean): Promise<void> {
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
    conversation.running = true;
    this.changedConversation(conversation);

    void this.runTurn(target, message, run)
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
        void this.drainInbox(target.id);
      });
  }

  /** Messages still waiting once a turn ended become the next turn. */
  private async drainInbox(botId: string): Promise<void> {
    const bot = this.bots.find((item) => item.id === botId);
    if (!bot || this.masterRuns.has(botId) || this.disposed) return;
    const messages = this.takeInbox(botId);
    if (messages.length === 0) return;
    try {
      await this.beginTurn(bot, messages.map((item) => item.text).join("\n\n"), false);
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
   * The hooks of a master's turn (see BotsMcpServer.hookSettingsFor): after
   * each step (PostToolUse) the user's queued messages ride along as context;
   * at the end (Stop) they keep the turn going instead of being left for the
   * next one.
   */
  private hookAnswer(masterId: string, event: Record<string, unknown>): Record<string, unknown> {
    const run = this.masterRuns.get(masterId);
    const name = event.hook_event_name;
    if (!run || run.stopRequested || (name !== "PostToolUse" && name !== "Stop")) return {};
    if (!(this.inbox.get(masterId)?.length)) return {};
    const taken = this.takeInbox(masterId);
    run.owesReply = [...(run.owesReply ?? []), ...taken.map((item) => item.text)];
    const list = taken.map((item) => `- ${item.text}`).join("\n");
    if (name === "Stop") {
      return {
        decision: "block",
        reason: `O usuário mandou mensagens novas enquanto você trabalhava. Responda a ele agora em texto e atenda ao pedido antes de terminar (o que já está rodando continua rodando):\n${list}`,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: `Mensagens novas do usuário, enviadas enquanto você trabalhava. Responda a ele AGORA em texto, em 1–2 frases (o que está acontecendo e o próximo passo), antes de usar qualquer outra ferramenta; depois siga, sem abandonar o que já está rodando:\n${list}`,
      },
    };
  }

  async stop(botId: string): Promise<void> {
    await this.loaded;
    const run = this.masterRuns.get(botId);
    if (run) {
      run.stopRequested = true;
      await run.process?.stop();
    }
    // A master's tasks stop with it; a child has none of its own.
    await this.cancelMasterTasks(botId);
  }

  private async cancelMasterTasks(masterId: string): Promise<void> {
    await Promise.all(
      [...this.tasks.values()]
        .filter((task) => task.masterId === masterId && task.status === "running")
        .map((task) => this.taskRuns.get(task.id)?.stop()),
    );
  }

  async newConversation(botId: string): Promise<void> {
    await this.loaded;
    const bot = this.findBot(botId);
    if (this.masterRuns.has(bot.id)) throw new BotConfigError(msg.main.bots.turnRunning);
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
    for (const run of this.masterRuns.values()) {
      run.stopRequested = true;
      await run.process?.stop().catch(() => undefined);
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
    const hooksPath = isMaster ? await this.writeHookSettings(bot.id) : null;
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
            ...(hooksPath ? ["--settings", hooksPath] : []),
            // The viewer's screenshots, which capture_preview asks it to Read.
            ...(this.preview ? ["--add-dir", this.preview.capturesDir] : []),
            "--append-system-prompt", this.masterSystemPrompt(bot),
          );
          // A delegation holds its tool call while the child works.
          env.MCP_TOOL_TIMEOUT = String(2 * 60 * 60_000);
          env.MCP_TIMEOUT = "60000";
        } else {
          args.push("--append-system-prompt", this.directPrompt(bot, cwd));
          args.push("--settings", await this.liveSettingsPath());
        }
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
              if (isMaster) delete run.owesReply;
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
    if (outcome.stopped === "timeout") {
      if (isMaster) await this.cancelMasterTasks(bot.id);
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
      // Nobody is left to wait for what a master delegated.
      if (isMaster) await this.cancelMasterTasks(bot.id);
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
      `Você coordena um time de bots que trabalham na pasta do projeto: ${master.cwd ?? ""}`,
      "O usuário fala com você por um chat do Head Terminal. Você roda sem terminal interativo: ninguém aprova pedidos de permissão no meio do caminho, então siga com o que puder fazer.",
      "",
      "## Como delegar",
      `Use as ferramentas do servidor MCP ${BOTS_MCP_SERVER_NAME}:`,
      "- list_bots: o time atual e a especialidade de cada bot (o time pode mudar entre mensagens; na dúvida, chame).",
      "- delegate_task: entrega uma tarefa a um bot. O bot começa SEM o contexto desta conversa: escreva a tarefa completa e autossuficiente (objetivo, arquivos relevantes, restrições, formato e caminho de saída).",
      "- wait_for_tasks: espera tarefas disparadas com wait=false.",
      "- cancel_task: cancela uma tarefa em andamento.",
      "",
      "Como trabalhar um pedido:",
      "1. Divida o pedido em partes e veja quais bots do time cobrem cada parte (pela especialidade de cada um). Um pedido como \"crie um personagem 3D\" envolve várias partes (modelagem, textura, código, áudio…): use TODOS os bots que cobrem alguma delas, não só um.",
      "2. Delegue as partes independentes AO MESMO TEMPO: um delegate_task com wait=false para cada bot, todos no mesmo passo, e depois wait_for_tasks. Só espere uma parte antes da outra quando uma depende do resultado da outra.",
      "3. O que nenhum bot cobre, faça você mesmo (de preferência enquanto os bots trabalham).",
      "4. Acompanhe por wait_for_tasks: ele mostra o último passo de cada tarefa. Fique na visão geral; não refaça o trabalho dos bots. Se algo falhar, redistribua ou corrija.",
      "5. Mensagens novas do usuário podem chegar a qualquer momento enquanto você trabalha (como contexto depois de uma ferramenta, ou como aviso quando você tentar terminar). PRIMEIRO responda a ele em texto, na hora, em 1–2 frases (o que está acontecendo agora e o próximo passo); só depois use ferramentas, ajuste, delegue mais ou crie bots, sem abandonar o que já está rodando.",
      "6. O usuário acompanha você pelo chat: quando wait_for_tasks voltar com tarefas ainda rodando, escreva uma linha curta de status (quem está fazendo o quê, e o que já ficou pronto) antes de esperar de novo. Nunca passe minutos em silêncio.",
      "",
      "Regras:",
      "- Delegue a quem tem a especialidade. Faça você mesmo coordenação, o que nenhum bot cobre e coisas rápidas.",
      "- Para arquivos gerados (imagens, áudio), passe output_path relativo à pasta do projeto (ex.: assets/textures/madeira.png).",
      "- Para ajustar o que um bot acabou de entregar, use continue_previous=true: ele continua a própria conversa e lembra do que fez.",
      "- Confira o resultado antes de responder: leia o código alterado; para imagens e áudio, confira se os arquivos informados existem.",
      "- Responda ao usuário em português do Brasil, curto: o que foi feito, por quem, e os caminhos dos arquivos.",
      "",
      ...(this.preview
        ? [
            "## Visualizador",
            "O Head Terminal tem um visualizador ao lado do chat do usuário. Use open_preview para mostrar o resultado (a página do jogo rodando em http://localhost:..., uma textura, um modelo 3D, um vídeo) e capture_preview + Read para VER o que uma página renderiza (ex.: conferir uma cena 3D) antes de dizer que ficou pronto.",
            "",
          ]
        : []),
      "## Montar o time",
      "Quando o usuário pedir para criar ou ajustar bots, chame list_bot_options e depois create_bot / update_bot. Escolha para cada bot o motor, a conta, o modelo e o raciocínio adequados à função (Codex para imagens; Claude Code para código, revisão e texto; raciocínio alto só para o que for difícil) e escreva instruções claras. Não crie bots sem o usuário pedir. Depois, diga ao usuário quais bots criou e com que configuração.",
      "",
      "## Time",
      this.rosterText(master.id) || "(nenhum bot filho ainda: faça o trabalho você mesmo e sugira ao usuário criar bots)",
      "",
      "## Instruções do usuário para você",
      master.instructions || "(nenhuma)",
    ].join("\n");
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

  private async writeHookSettings(masterId: string): Promise<string> {
    const target = path.join(this.userDataPath, STATE_DIR, MCP_DIR, `${masterId}.hooks.json`);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    // One --settings file for the master: its hooks and the live thinking.
    const settings = { ...(await this.mcp.hookSettingsFor(masterId)), ...LIVE_SETTINGS };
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

  private mcpInstructions(masterId: string): string | null {
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    if (!master) return null;
    return `Ferramentas para o bot master "${master.name}" coordenar o time de bots do Head Terminal. Use list_bots para ver o time e delegate_task para entregar trabalho.`;
  }

  private mcpTools(masterId: string): McpTool[] | null {
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    if (!master) return null;
    const names = this.children(masterId).map((bot) => bot.name);
    const roster = this.rosterText(masterId);
    return [
      {
        name: "list_bots",
        description: "Lista o time de bots deste master: nome, motor/conta, modelo e especialidade, e as tarefas em andamento.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "delegate_task",
        description: [
          "Entrega uma tarefa a um bot do time. Por padrão espera o resultado (resposta do bot e arquivos gerados).",
          "O bot não vê esta conversa: a tarefa precisa ser completa e autossuficiente.",
          "Use wait=false para disparar várias tarefas em paralelo e depois wait_for_tasks.",
          roster ? `Time:\n${roster}` : "Este master ainda não tem bots filhos.",
        ].join("\n"),
        inputSchema: {
          type: "object",
          properties: {
            bot: {
              type: "string",
              description: `Nome do bot (veja list_bots).${names.length > 0 ? ` Hoje: ${names.join(", ")}.` : ""}`,
            },
            task: { type: "string", description: "A tarefa completa, com objetivo, contexto, restrições e formato de saída." },
            output_path: {
              type: "string",
              description: "Opcional: onde salvar o arquivo principal, relativo à pasta do projeto (ex.: assets/textures/madeira.png).",
            },
            wait: { type: "boolean", description: "Esperar o resultado (padrão true). false devolve o id da tarefa na hora.", default: true },
            continue_previous: {
              type: "boolean",
              description: "Continuar a conversa anterior deste bot (para ajustes no que ele acabou de fazer). Padrão false.",
              default: false,
            },
          },
          required: ["bot", "task"],
          additionalProperties: false,
        },
      },
      {
        name: "wait_for_tasks",
        description: "Espera tarefas terminarem e devolve o resultado de cada uma. Sem task_ids, espera todas as tarefas em andamento deste master.",
        inputSchema: {
          type: "object",
          properties: {
            task_ids: { type: "array", items: { type: "string" }, description: "Ids devolvidos por delegate_task." },
            timeout_seconds: {
              type: "integer",
              minimum: 10,
              maximum: WAIT_MAX_SECONDS,
              description: `Quanto esperar no máximo (padrão ${WAIT_DEFAULT_SECONDS}).`,
            },
          },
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
          "Cria um bot filho neste time. Use quando o usuário pedir para criar bots.",
          "Escolha motor, conta, modelo e raciocínio adequados à função (consulte list_bot_options antes):",
          "Codex gera imagens (texturas, sprites); Claude Code é melhor para código, revisão e texto.",
          "Raciocínio alto só para tarefas difíceis: é mais lento e mais caro.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Nome curto e único (até 40 caracteres)." },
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
        description: "Ajusta um bot filho deste time (nome, motor, conta, modelo, raciocínio, instruções, permissão). Só os campos passados mudam; effort vazio volta ao padrão.",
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
      ...(this.preview
        ? [
            {
              name: "open_preview",
              description: "Abre algo no visualizador do Head Terminal, ao lado do chat do usuário: uma página http(s) no navegador embutido (ex.: o servidor de dev do jogo em http://localhost:5173) ou um arquivo (imagem, vídeo, áudio, modelo 3D .obj/.glb/.gltf/.fbx/.stl, texto). Use para mostrar ao usuário o que foi feito.",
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
              description: "Tira um print do que uma aba de navegador do visualizador está mostrando (ex.: a cena 3D renderizada) e devolve o caminho do PNG; depois use a ferramenta Read nesse caminho para ver a imagem. Abra a página antes com open_preview.",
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
    ];
  }

  private async mcpCall(
    masterId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult> {
    await this.loaded;
    const master = this.bots.find((bot) => bot.id === masterId && bot.parentId === null);
    if (!master) return { text: "Master desconhecido.", isError: true };

    if (name === "list_bots") {
      const running = [...this.tasks.values()].filter(
        (task) => task.masterId === masterId && task.status === "running",
      );
      const roster = this.rosterText(masterId) || "(nenhum bot filho)";
      const active = running.length > 0
        ? `\n\nEm andamento:\n${running.map((task) => `- [${task.id}] ${task.botName}: ${oneLine(task.task, 120)}`).join("\n")}`
        : "";
      return { text: `Time de "${master.name}" (pasta ${master.cwd ?? ""}):\n${roster}${active}` };
    }

    if (name === "delegate_task") {
      // Only the turn that is running may start work: after Stop (or from a
      // request still in flight when the turn ended) nothing new begins.
      const run = this.masterRuns.get(masterId);
      if (!run || run.stopRequested || signal.aborted) {
        return { text: msg.main.bots.stopped, isError: true };
      }
      const botName = typeof args.bot === "string" ? args.bot.trim() : "";
      const taskText = typeof args.task === "string" ? args.task.trim() : "";
      const bot = this.children(masterId).find(
        (child) => child.name.toLocaleLowerCase() === botName.toLocaleLowerCase(),
      );
      if (!bot) {
        return {
          text: `Bot "${botName}" não existe neste time. Bots: ${this.children(masterId).map((child) => child.name).join(", ") || "(nenhum)"}.`,
          isError: true,
        };
      }
      if (!taskText) return { text: "A tarefa está vazia.", isError: true };
      const outputRaw = typeof args.output_path === "string" ? args.output_path.trim() : "";
      if (outputRaw && master.cwd && !resolveOutputPath(master.cwd, outputRaw)) {
        return { text: msg.main.bots.outputPathInvalid, isError: true };
      }
      const task = await this.startTask(master, bot, taskText.slice(0, TASK_TEXT_MAX_CHARS), outputRaw || undefined, args.continue_previous === true);
      if (args.wait === false) {
        return { text: `Tarefa ${task.id} entregue a ${bot.name}. Chame wait_for_tasks com task_ids ["${task.id}"] para pegar o resultado.` };
      }
      this.setActivity({ botId: masterId }, msg.main.bots.activity.watching(bot.name), "other", { phase: "waiting" });
      const reason = await this.waitFor([task.id], DELEGATE_WAIT_MS, signal, masterId);
      return this.withMessageNote(reason, this.describeTasks([task.id]));
    }

    if (name === "wait_for_tasks") {
      // A question asked mid-turn gets its answer in the chat before the
      // master goes quiet again: once per message, so it can never loop.
      const owed = await this.owedReply(masterId);
      if (owed) {
        return {
          text: `Antes de esperar: o usuário escreveu ${owed.map((text) => `"${text.slice(0, 200)}"`).join(", ")} e ainda não teve resposta no chat. Escreva agora a resposta a ele em texto (1–2 frases: o que está acontecendo e o próximo passo) e depois chame wait_for_tasks de novo. As tarefas seguem rodando.\n\n${this.describeTasks(this.runningTaskIds(masterId)).text}`,
        };
      }
      const requested = Array.isArray(args.task_ids)
        ? args.task_ids.filter((id): id is string => typeof id === "string")
        : [];
      const ids = requested.length > 0
        ? requested.filter((id) => this.tasks.get(id)?.masterId === masterId)
        : [...this.tasks.values()]
            .filter((task) => task.masterId === masterId && task.status === "running")
            .map((task) => task.id);
      if (ids.length === 0) return { text: "Nenhuma tarefa em andamento (ou ids desconhecidos)." };
      const timeout = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds)
        ? Math.min(WAIT_MAX_SECONDS, Math.max(10, Math.round(args.timeout_seconds)))
        : WAIT_DEFAULT_SECONDS;
      const watched = [...new Set(ids.map((id) => this.tasks.get(id)?.botName).filter(Boolean))].join(", ");
      if (watched) this.setActivity({ botId: masterId }, msg.main.bots.activity.watching(watched), "other", { phase: "waiting" });
      const reason = await this.waitFor(ids, timeout * 1_000, signal, masterId);
      return this.withMessageNote(reason, this.describeTasks(ids));
    }

    if (name === "list_bot_options") {
      return { text: await this.botOptionsText(master) };
    }

    if (name === "create_bot" || name === "update_bot") {
      try {
        return { text: await this.applyTeamChange(master, name, args) };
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
      this.setActivity({ botId: masterId }, msg.main.bots.activity.capturing, "other", { phase: "tool" });
      const shot = await this.preview.captureFor(urlContains, wait * 1_000, 15_000);
      if (!shot) {
        return {
          text: "Nenhuma aba de navegador aberta no visualizador. Abra a página com open_preview e tente de novo.",
          isError: true,
        };
      }
      return { text: `Print salvo em ${shot.path} (página "${shot.title}" — ${shot.url}). Use a ferramenta Read nesse arquivo para ver a imagem.` };
    }

    if (name === "cancel_task") {
      const id = typeof args.task_id === "string" ? args.task_id : "";
      const task = this.tasks.get(id);
      if (!task || task.masterId !== masterId) return { text: `Tarefa ${id} não encontrada.`, isError: true };
      await this.cancelTask(id);
      return { text: `Tarefa ${id} cancelada.` };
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

  /** Waits for the tasks to end, the time to run out, the turn to go, or
   * — so the master reads it at once — the user to write. */
  private async waitFor(
    ids: string[],
    timeoutMs: number,
    signal: AbortSignal,
    masterId: string,
  ): Promise<"done" | "timeout" | "message" | "aborted"> {
    const pending = ids.map((id) => this.taskRuns.get(id)?.done).filter(Boolean) as Promise<void>[];
    if (pending.length === 0) return "done";
    if (signal.aborted) return "aborted";
    if (this.inbox.get(masterId)?.length) return "message";
    return new Promise((resolve) => {
      let waiters = this.inboxWaiters.get(masterId);
      if (!waiters) {
        waiters = new Set();
        this.inboxWaiters.set(masterId, waiters);
      }
      const settle = (reason: "done" | "timeout" | "message" | "aborted") => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        waiters?.delete(onMessage);
        resolve(reason);
      };
      const onAbort = () => settle("aborted");
      const onMessage = () => settle("message");
      const timer = setTimeout(() => settle("timeout"), timeoutMs);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(onMessage);
      void Promise.all(pending).then(() => settle("done"));
    });
  }

  /** What the master owes an answer to, if anything — taken, so the next
   * wait goes through. The text of its answer may still be on its way down
   * the pipe when the wait is asked for: a moment's grace. */
  private async owedReply(masterId: string): Promise<string[] | null> {
    const run = this.masterRuns.get(masterId);
    if (!run?.owesReply?.length) return null;
    await new Promise((resolve) => setTimeout(resolve, OWED_REPLY_GRACE_MS));
    const owed = run.owesReply;
    delete run.owesReply;
    return owed?.length ? owed : null;
  }

  private runningTaskIds(masterId: string): string[] {
    return [...this.tasks.values()]
      .filter((task) => task.masterId === masterId && task.status === "running")
      .map((task) => task.id);
  }

  private withMessageNote(reason: string, result: McpToolResult): McpToolResult {
    return reason === "message"
      ? { ...result, text: `A espera foi interrompida: chegou mensagem nova do usuário (ela vem logo depois deste resultado). As tarefas seguem rodando.\n\n${result.text}` }
      : result;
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
        parts.push(`[${task.id}] ${task.botName} — ainda trabalhando (há ${seconds(elapsed)})${doing ? `; agora: ${doing}` : ""}. Chame wait_for_tasks com task_ids ["${task.id}"] para continuar acompanhando.`);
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
    };
    this.tasks.set(task.id, task);
    this.pruneTasks();
    const conversation = this.conversation(master.id);
    this.pushItem(conversation, { id: randomUUID(), kind: "delegation", taskId: task.id, at: task.startedAt });
    this.changedConversation(conversation);
    // The same task opens in the bot's own chat, where its work shows live.
    this.mirror(task, { id: randomUUID(), kind: "delegation", taskId: task.id, at: task.startedAt });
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
      args.push("--settings", await this.liveSettingsPath());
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

  /** A line of a task's work, in the chat of the bot doing it. */
  private mirror(task: BotTask, item: BotChatItem): void {
    if (!this.bots.some((bot) => bot.id === task.botId)) return;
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
