/**
 * Bots: the orchestration layer next to the terminals. A master bot (a
 * Claude Code conversation run headless in the project folder) talks with
 * the user and delegates work to its child bots — another Claude account, or
 * the Codex CLI on the user's ChatGPT login (which also generates images).
 * Every bot runs through the agent CLIs on an account the user is already
 * signed in to in the terminals: no API key, nothing here logs in.
 *
 * Shared by main (electron/services/bots/) and the renderer
 * (src/components/bots/, src/core/bots-store.ts). Main owns the state and
 * persists it; the renderer mirrors it through `window.headTerminal.bots`.
 */

/** What runs the bot: the Claude Code CLI or the Codex CLI, headless. A
 * master is always `claude`. */
export type BotEngine = "claude" | "codex";

/**
 * How freely a Claude or Codex bot may act, headless, with nobody to ask:
 * - `auto`: Claude's `--permission-mode auto` (a classifier approves the safe
 *   steps) / Codex `--approve-for-me`. The default.
 * - `edits`: edits files in the project, nothing else (Claude `acceptEdits`,
 *   Codex `--sandbox workspace-write`).
 * - `full`: no checks at all (Claude `bypassPermissions`, Codex
 *   `--dangerously-bypass-approvals-and-sandbox`).
 */
export type BotPermission = "auto" | "edits" | "full";

/** The account id of the only Codex login there is today: `~/.codex`, the
 * same one the Codex terminals use. */
export const CODEX_DEFAULT_ACCOUNT_ID = "default";

export const BOT_NAME_MAX_LENGTH = 40;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 8_000;
export const BOT_MODEL_MAX_LENGTH = 128;
/** What the user types to a master in one message. */
export const BOT_MESSAGE_MAX_LENGTH = 20_000;
/** The name a project's master gets when the project is opened. */
export const DEFAULT_MASTER_NAME = "Master";
/** `[A-Za-z0-9]` start, then letters, digits, `.`, `_`, `-`, `[`, `]`: what
 * model ids look like (`opus`, `claude-fable-5-2`, `opus[1m]`, `gpt-6.3-astra`). */
export const BOT_MODEL_PATTERN = /^[A-Za-z0-9][\w.\-[\]]*$/u;
/** Claude Code's `--effort` levels, lowest first. */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** What a reasoning level looks like; Codex's list depends on the model
 * (`low` … `ultra`, `persistent`). */
export const BOT_EFFORT_PATTERN = /^[a-z]{2,16}$/u;

/** Ids main generates (UUIDs); also the Claude profile ids. */
export const BOT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;

export interface BotConfig {
  id: string;
  /** 1–40 chars, unique among all bots (case-insensitive): the master
   * addresses its children by name. */
  name: string;
  /** null: a master. Otherwise the id of the master this bot works for. */
  parentId: string | null;
  engine: BotEngine;
  /**
   * claude: a Claude profile id (`default` or the profile's UUID, see
   * src/core/claude-accounts.ts). codex: CODEX_DEFAULT_ACCOUNT_ID.
   */
  accountId: string;
  /** Empty: the account's default model (its Claude/Codex config). */
  model: string;
  /** Reasoning level: Claude's `--effort` (one of CLAUDE_EFFORTS), Codex's
   * `model_reasoning_effort` (one the model lists). Empty or absent: the
   * account's default. */
  effort?: string;
  /**
   * What the bot is for. A child's instructions are prepended to every task
   * it gets, and the master reads them to choose whom to delegate to. A
   * master's are added to its own system prompt.
   */
  instructions: string;
  permission: BotPermission;
  /** Masters only: the project folder the team works in. Children run there. */
  cwd?: string;
  createdAt: number;
}

export type BotTaskStatus = "running" | "done" | "error" | "cancelled";

/** A run failed because the account's login is gone or expired (Claude's
 * "Failed to authenticate", Codex's 401): the fix is logging in again in a
 * terminal on that account, which the renderer opens. */
export interface BotAuthRequired {
  engine: BotEngine;
  accountId: string;
}

export type BotFileKind = "image" | "audio" | "other";

export interface BotFileOutput {
  /** Absolute path on this machine. */
  path: string;
  kind: BotFileKind;
}

/** One delegation: a master handing one task to one child bot. */
export interface BotTask {
  id: string;
  masterId: string;
  botId: string;
  /** The bot's name when the task started (the bot may be renamed later). */
  botName: string;
  engine: BotEngine;
  /** What the master asked, verbatim. */
  task: string;
  /** Relative to the project folder, when the master named where to save. */
  outputPath?: string;
  status: BotTaskStatus;
  startedAt: number;
  finishedAt?: number;
  /** Progress lines, newest last, at most BOT_TASK_MAX_STEPS. */
  steps: string[];
  /** The bot's final answer. */
  result?: string;
  error?: string;
  /** What the bot is doing for this task right now; only while running. */
  activity?: BotActivity;
  /** Set when the task failed for want of a login. */
  authRequired?: BotAuthRequired;
  files: BotFileOutput[];
  costUsd?: number | null;
  /** A run of this routine (BotSchedule.id), not something the master asked. */
  scheduleId?: string;
  /** A helper the master started for work no bot of the team covers: it
   * runs on the master's own account and model, and `botId` is the
   * master's. */
  helper?: boolean;
}

export const BOT_TASK_MAX_STEPS = 40;

/**
 * What a working bot is doing right now, live: "pensando… 950 tokens",
 * "escrevendo cubo.obj", "rodando npm test", "acompanhando Modelagem".
 * The agent CLIs can think for minutes between two visible steps; this is
 * what keeps the screen honest meanwhile. Absent when idle.
 */
export interface BotActivity {
  /** One short line, already in the UI's language. */
  text: string;
  /** When this activity began (the UI shows the time since). */
  since: number;
  /** What kind of work it is, for the live view to draw it. */
  phase?: BotActivityPhase;
  /**
   * The live content of the phase, streamed as it grows (at most ~1 500
   * characters, the newest end):
   * - thinking: the summary of what the bot is thinking right now (Claude
   *   streams it as it thinks; it comes in English);
   * - writing: the end of the file being written, as it is typed;
   * - running: the command.
   */
  detail?: string;
  /** writing: the file's name. */
  file?: string;
  /** thinking: tokens thought so far in this stretch. */
  tokens?: number;
}

export type BotActivityPhase =
  | "starting"
  | "thinking"
  | "answering"
  | "writing"
  | "running"
  | "tool"
  | "image"
  | "waiting";

/**
 * One line of a bot's chat. In a child's chat, the work its master handed it
 * shows up too, live: a `delegation` item opens each task, and the bot's own
 * words, steps, files and failure while it works carry that `taskId` — so
 * clicking a bot shows what it is doing, while its master's chat only keeps
 * the compact card.
 */
export type BotChatItem =
  /** `pending`: sent while the bot was working, not handed to it yet. It is
   * delivered at the bot's next step (a master reads it mid-turn) or right
   * after the turn; then `pending` goes. */
  | { id: string; kind: "user"; text: string; at: number; pending?: boolean }
  /** `lane: "quick"`: a master's quick answer, written while its main line
   * was busy (see BotConversation.quickReplies). */
  | { id: string; kind: "assistant"; text: string; at: number; taskId?: string; lane?: "quick" }
  /** A tool the bot itself used ("Lendo main.ts"); shown dimmed. */
  | { id: string; kind: "step"; text: string; at: number; taskId?: string }
  /** Files a turn or a task produced (a texture Codex generated): shown like
   * a task's files. */
  | { id: string; kind: "files"; files: BotFileOutput[]; at: number; taskId?: string }
  /** The master delegated: the card reads the task from `BotsState.tasks`. */
  | { id: string; kind: "delegation"; taskId: string; at: number }
  /** What the bot thought, summarized, once that stretch of thinking ended
   * (Claude, with thinking summaries on; in English). */
  | { id: string; kind: "thought"; text: string; at: number; taskId?: string }
  /** The end of a command's output (a build, a test, a script): what a
   * terminal would have shown. */
  | {
      id: string;
      kind: "output";
      text: string;
      at: number;
      taskId?: string;
      /** The command, shortened. */
      label?: string;
      exitCode?: number | null;
    }
  /** `auth`: the bot's own account needs a login. */
  | { id: string; kind: "error"; text: string; at: number; auth?: BotAuthRequired; taskId?: string }
  /** App notices: "Nova conversa", "Interrompido". */
  | { id: string; kind: "notice"; text: string; at: number };

/**
 * The user's own chat with one bot. Every bot has one: a master's delegates
 * (its turns can start tasks), a child's is a direct conversation with that
 * bot on its own engine and model (Texturas answers as Codex, not as the
 * master), separate from the tasks the master hands it.
 */
export interface BotConversation {
  botId: string;
  /** Oldest first, at most BOT_CONVERSATION_MAX_ITEMS. */
  items: BotChatItem[];
  /** The CLI conversation (Claude session / Codex thread) the next message
   * resumes. */
  agentSessionId?: string;
  /** A turn is running right now. */
  running: boolean;
  /** What the bot is doing in that turn right now; only while running. */
  activity?: BotActivity;
  /**
   * Masters only: quick answers being written right now. A message sent
   * while the master's main line is busy is answered at once by a quick
   * line of its own — which can also delegate, build the team and schedule —
   * instead of waiting its turn.
   */
  quickReplies?: number;
}

/** A Claude profile as the renderer knows it (the names live there). */
export interface BotClaudeProfile {
  id: string;
  name: string;
}

export const BOT_CONVERSATION_MAX_ITEMS = 400;

/**
 * A project folder opened in the Bots view. Its team is every master whose
 * `cwd` is exactly this `path` (main stores both spelled the same), plus
 * their children. The team is kept in the app's own data, never inside the
 * folder, so the project's git is left alone.
 */
export interface BotProject {
  /** Absolute, normalized folder path. */
  path: string;
  /** The folder's name, for the project switcher. */
  name: string;
  addedAt: number;
}

export interface BotsState {
  /** Most recently added first. */
  projects: BotProject[];
  bots: BotConfig[];
  /** By bot id: any bot, master or child. */
  conversations: Record<string, BotConversation>;
  /** By task id; the most recent ones only. */
  tasks: Record<string, BotTask>;
  /** Every bot's routines, oldest first. */
  schedules: BotSchedule[];
}

// ------------------------------------------------------------- routines

/**
 * When a routine runs, in the machine's local time:
 * - `interval`: every `minutes`; optionally only on `days` (0 = Sunday) and
 *   between `from` and `to` ("HH:MM", `from` before `to`);
 * - `daily`: at `time` ("HH:MM") on `days`;
 * - `once`: at `at` (ms since the epoch), then it turns itself off.
 */
export type BotScheduleCadence =
  | { kind: "interval"; minutes: number; days?: number[]; from?: string; to?: string }
  | { kind: "daily"; time: string; days: number[] }
  | { kind: "once"; at: number };

/**
 * What a run says to the user:
 * - `changes`: only when it found something that needs attention (a
 *   monitor). A run with nothing new stays out of the chats.
 * - `always`: every run reports (a daily summary).
 */
export type BotScheduleReport = "changes" | "always";

export type BotScheduleRunStatus = "running" | "quiet" | "alert" | "error";

export interface BotScheduleRun {
  at: number;
  finishedAt?: number;
  /** `quiet`: nothing new; `alert`: it reported something. */
  status: BotScheduleRunStatus;
  /** The run's answer (or failure), shortened. */
  summary?: string;
  taskId?: string;
}

/** A routine: a task a bot runs on its own, on a schedule. */
export interface BotSchedule {
  id: string;
  botId: string;
  /** 1–60 chars: how the routine shows ("Monitorar PRs"). */
  title: string;
  /** What to do on every run, as a task the bot gets. */
  prompt: string;
  cadence: BotScheduleCadence;
  report: BotScheduleReport;
  enabled: boolean;
  createdAt: number;
  /** The master made it (through its tools), not the user's form. */
  createdBy?: "user" | "master";
  /** When it runs next; null while off (or a `once` already run). Main
   * computes it: what the renderer sends is ignored. */
  nextRunAt: number | null;
  lastRun?: BotScheduleRun;
}

export const BOT_SCHEDULE_TITLE_MAX_LENGTH = 60;
export const BOT_SCHEDULE_PROMPT_MAX_LENGTH = 8_000;
/** Interval routines: from every 5 minutes to once a week. */
export const BOT_SCHEDULE_MIN_MINUTES = 5;
export const BOT_SCHEDULE_MAX_MINUTES = 7 * 24 * 60;
/** How many routines one bot may have. */
export const BOT_SCHEDULES_PER_BOT_MAX = 12;
/** What a routine run answers when there is nothing to report. */
export const BOT_SCHEDULE_QUIET_TOKEN = "NADA_NOVO";

/** One model an engine offers, for the model picker. */
export interface BotModelOption {
  /** What goes into BotConfig.model. */
  id: string;
  label: string;
  /** Reasoning levels this model takes, lowest first. */
  efforts: string[];
  /** The level the CLI uses for it when none is set, when known. */
  defaultEffort?: string;
}

/** The models of one engine on one account. */
export interface BotModelCatalog {
  /** The model the CLI runs when the bot names none, when known (Claude:
   * the profile's settings.json; Codex: config.toml). */
  defaultModel: string | null;
  /** The reasoning level the CLI uses when none is set, when known. */
  defaultEffort: string | null;
  models: BotModelOption[];
}

/** What main knows about the accounts it does not keep itself. Claude
 * profiles are listed by the renderer (src/core/claude-accounts.ts). */
export interface BotAccountsInfo {
  codex: {
    /** `~/.codex/auth.json` holds a login. */
    available: boolean;
    /** The login's e-mail, when the token says. */
    email: string | null;
    /** ChatGPT plan (`plus`, `pro`…), when the token says. */
    plan: string | null;
  };
}

/** Main → renderer. */
export type BotsEvent =
  | { type: "state"; state: BotsState }
  | { type: "conversation"; conversation: BotConversation }
  | { type: "task"; task: BotTask }
  /** Just the live activity of a chat turn (`botId`) or a task (`taskId`):
   * frequent and small, so it does not resend the chat. Null: idle. */
  | { type: "activity"; botId?: string; taskId?: string; activity: BotActivity | null }
  /** A routine found something (or failed): worth a notification when the
   * user is not looking at the bots. */
  | { type: "alert"; botId: string; scheduleId: string; title: string; text: string; error?: boolean };

/** A file the renderer can show inline: images and audio up to 25 MB. */
export interface BotFilePreview {
  dataUrl: string;
  kind: BotFileKind;
  bytes: number;
}

/** `window.headTerminal.bots`. Every call that changes state resolves with
 * the new state; the same state also arrives as a `state` event. */
export interface BotsApi {
  getState(): Promise<BotsState>;
  /** Opens a project folder (it must exist) with its master ready; a no-op
   * for one already known, whatever its spelling. */
  addProject(path: string): Promise<BotsState>;
  /** Forgets a project and deletes its team and their conversations. The
   * folder itself is never touched. */
  removeProject(path: string): Promise<BotsState>;
  /** Creates (unknown id) or updates a bot. A master's `cwd` is its project:
   * saving one in a folder not opened yet opens it. Throws a user-facing message
   * when the config is invalid (empty/duplicate name, a master without
   * folder, a child without master…). */
  saveBot(bot: BotConfig): Promise<BotsState>;
  /** Deleting a master deletes its children and its conversation. A
   * project's only master cannot be deleted (remove the project instead). */
  deleteBot(botId: string): Promise<BotsState>;
  /** A message to any bot. Idle, it starts a turn. Working, it is handed
   * over without waiting for the end (the item shows `pending` meanwhile):
   * a master reads it at its next step or, if that does not come within a
   * moment, answers it at once on a quick line of its own; a Claude child
   * reads it at its next step; a Codex child right after its current turn.
   * Never rejects for being busy. */
  send(botId: string, text: string): Promise<void>;
  /** Stops the bot's turn (for a master, also every task it started). */
  stop(botId: string): Promise<void>;
  /** Forgets the bot's chat (the next message starts a new one). */
  newConversation(botId: string): Promise<void>;
  /** The Claude profiles and their names, so a master creating bots can
   * name accounts the way the user does. Sent at start and on any change. */
  setClaudeProfiles(profiles: BotClaudeProfile[]): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  /** Creates (unknown id) or updates a routine of a bot. Main checks it and
   * computes when it runs next; throws a user-facing message. */
  saveSchedule(schedule: BotSchedule): Promise<BotsState>;
  deleteSchedule(scheduleId: string): Promise<BotsState>;
  /** Runs a routine now, whatever its schedule (not while it runs). */
  runScheduleNow(scheduleId: string): Promise<BotsState>;
  getAccounts(): Promise<BotAccountsInfo>;
  /** The models and reasoning levels a bot on this engine and account can
   * pick. Codex's come from its own model list (`~/.codex/models_cache.json`). */
  listModels(engine: BotEngine, accountId: string): Promise<BotModelCatalog>;
  /** Null when the file is gone, too big, or not an image/audio. Only files
   * some task produced can be read. */
  readPreview(path: string): Promise<BotFilePreview | null>;
  /** Opens a file some task produced with the system's default app. */
  openPath(path: string): Promise<void>;
  /** Shows a file some task produced in the system's file manager. */
  revealPath(path: string): Promise<void>;
  onEvent(callback: (event: BotsEvent) => void): () => void;
}
