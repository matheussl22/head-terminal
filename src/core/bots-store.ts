import { create } from "zustand";

import type {
  BotAccountsInfo,
  BotActivity,
  BotConfig,
  BotEngine,
  BotModelCatalog,
  BotProject,
  BotSchedule,
  BotsApi,
  BotsEvent,
  BotsState,
  BotTask,
} from "../types/bots";
import { logEvent } from "./logger";
import { samePath } from "./path-utils";

/**
 * The renderer's mirror of the bots state main owns. Main sends the whole
 * state on every structural change and smaller events while a turn runs (one
 * conversation, one task); every action that changes something also resolves
 * with the new state. Main is the source of truth; the renderer only keeps
 * what is about the screen: the project on it (remembered across runs), the
 * bot whose chat and settings are open, and the unsent text.
 *
 * A project is a folder. Its team is every master whose `cwd` is that folder
 * — main stores both spelled the same, so `===` is enough — plus their
 * children. Every bot has its own chat with the user: a master's delegates,
 * a child's is a direct conversation on its own engine and model.
 */

export const ACTIVE_PROJECT_STORAGE_KEY = "head-terminal.bots.project";

/** Model catalogs are per engine and account: each Claude profile has its
 * own default model. */
export function modelCatalogKey(engine: BotEngine, accountId: string): string {
  return `${engine}:${accountId}`;
}

/** Applies one event from main. Without a base state there is nothing to
 * patch: the full state that `init` fetches brings the change along. */
export function applyBotsEvent(state: BotsState | null, event: BotsEvent): BotsState | null {
  switch (event.type) {
    case "state":
      return event.state;
    case "conversation":
      if (!state) {
        return state;
      }
      return {
        ...state,
        conversations: {
          ...state.conversations,
          [event.conversation.botId]: event.conversation,
        },
      };
    case "task":
      if (!state) {
        return state;
      }
      return { ...state, tasks: { ...state.tasks, [event.task.id]: event.task } };
    case "activity":
      return applyActivity(state, event.botId, event.taskId, event.activity);
    case "alert":
      // Told as a notification (see the store), nothing to patch.
      return state;
    default:
      return state;
  }
}

function withActivity<T extends { activity?: BotActivity }>(
  target: T,
  activity: BotActivity | null,
): T {
  const next = { ...target };
  if (activity) {
    next.activity = activity;
  } else {
    delete next.activity;
  }
  return next;
}

/**
 * The live line of a chat turn or a task ("pensando… 950 tokens"), about
 * once a second while a bot thinks. Only that field changes — the items
 * keep their identity, so nothing heavier re-renders — and a chat or task
 * this window doesn't know yet is left to the full state that brings it.
 */
function applyActivity(
  state: BotsState | null,
  botId: string | undefined,
  taskId: string | undefined,
  activity: BotActivity | null,
): BotsState | null {
  if (!state) {
    return state;
  }
  let next = state;
  const task = taskId ? state.tasks[taskId] : undefined;
  if (taskId && task) {
    next = { ...next, tasks: { ...next.tasks, [taskId]: withActivity(task, activity) } };
  }
  const conversation = botId ? state.conversations[botId] : undefined;
  if (botId && conversation) {
    next = {
      ...next,
      conversations: { ...next.conversations, [botId]: withActivity(conversation, activity) },
    };
  }
  return next;
}

export function isMasterBot(bot: BotConfig): boolean {
  return bot.parentId === null;
}

export function findBot(state: BotsState | null, botId: string | null): BotConfig | undefined {
  return botId && state ? state.bots.find((bot) => bot.id === botId) : undefined;
}

/** The project on screen: the one the user picked while it still exists,
 * else the most recent one. */
export function resolveActiveProject(
  state: BotsState | null,
  preferred: string | null,
): string | null {
  if (!state) {
    return preferred;
  }
  if (preferred && state.projects.some((project) => project.path === preferred)) {
    return preferred;
  }
  return state.projects[0]?.path ?? null;
}

/** The project main keeps for a folder picked in the dialog, however it was
 * spelled there (case, trailing or mixed separators). */
export function findProjectByPath(
  state: BotsState | null,
  path: string,
): BotProject | undefined {
  const slashes = (value: string) => value.replace(/\\/gu, "/");
  return state?.projects.find(
    (project) => project.path === path || samePath(slashes(project.path), slashes(path)),
  );
}

/** The project's masters, in main's order. */
export function selectProjectMasters(
  state: BotsState | null,
  projectPath: string | null,
): BotConfig[] {
  if (!state || !projectPath) {
    return [];
  }
  return state.bots.filter((bot) => isMasterBot(bot) && bot.cwd === projectPath);
}

export function selectChildren(state: BotsState | null, masterId: string): BotConfig[] {
  return state ? state.bots.filter((bot) => bot.parentId === masterId) : [];
}

/** The whole team of a project: its masters and their children. */
export function selectProjectTeam(
  state: BotsState | null,
  projectPath: string | null,
): BotConfig[] {
  return selectProjectMasters(state, projectPath).flatMap((master) => [
    master,
    ...selectChildren(state, master.id),
  ]);
}

/** The folder a bot works in: its own as a master, its master's otherwise. */
export function projectOfBot(state: BotsState | null, bot: BotConfig): string | null {
  if (isMasterBot(bot)) {
    return bot.cwd ?? null;
  }
  return findBot(state, bot.parentId)?.cwd ?? null;
}

/** A bot's tasks, newest first. */
export function selectBotTasks(state: BotsState | null, botId: string): BotTask[] {
  if (!state) {
    return [];
  }
  return Object.values(state.tasks)
    .filter((task) => task.botId === botId)
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** A bot works while a turn of its own chat runs, or (a child) while a task
 * its master gave it does. */
export function isBotWorking(state: BotsState | null, bot: BotConfig): boolean {
  if (!state) {
    return false;
  }
  const conversation = state.conversations[bot.id];
  if (conversation?.running || (conversation?.quickReplies ?? 0) > 0) {
    return true;
  }
  return Object.values(state.tasks).some(
    (task) => task.botId === bot.id && task.status === "running",
  );
}

/** What the bot is doing right now, in a line: its chat's turn, else a task
 * of it that is running. Null while idle or before main says. */
export function botActivity(state: BotsState | null, bot: BotConfig): BotActivity | null {
  if (!state) {
    return null;
  }
  const conversation = state.conversations[bot.id];
  if (conversation?.running && conversation.activity) {
    return conversation.activity;
  }
  const task = Object.values(state.tasks).find(
    (candidate) => candidate.botId === bot.id && candidate.status === "running" && candidate.activity,
  );
  return task?.activity ?? null;
}

/** Some bot of the project's team is working: the dot in the project list. */
export function isProjectWorking(state: BotsState | null, projectPath: string): boolean {
  return selectProjectTeam(state, projectPath).some((bot) => isBotWorking(state, bot));
}

export type BotTone = "working" | "error" | "idle";

/**
 * What the bot's dot says: in error when the latest thing it did failed —
 * its chat's last turn (a crash, a CLI that would not start) or, whichever
 * came later, the latest task its master gave it.
 */
export function botTone(state: BotsState | null, bot: BotConfig): BotTone {
  if (isBotWorking(state, bot)) {
    return "working";
  }
  if (!state) {
    return "idle";
  }
  const items = state.conversations[bot.id]?.items ?? [];
  const lastItem = items[items.length - 1];
  const [latestTask] = selectBotTasks(state, bot.id);
  const taskAt = latestTask ? (latestTask.finishedAt ?? latestTask.startedAt) : -Infinity;
  const itemAt = lastItem ? lastItem.at : -Infinity;
  if (!lastItem && !latestTask) {
    return "idle";
  }
  const failed = itemAt >= taskAt ? lastItem?.kind === "error" : latestTask?.status === "error";
  return failed ? "error" : "idle";
}

/** How many bots are working right now, in every project: the badge on the
 * view switch. */
export function countWorkingBots(state: BotsState | null): number {
  if (!state) {
    return 0;
  }
  const working = new Set<string>();
  for (const conversation of Object.values(state.conversations)) {
    if (conversation.running || (conversation.quickReplies ?? 0) > 0) {
      working.add(conversation.botId);
    }
  }
  for (const task of Object.values(state.tasks)) {
    if (task.status === "running") {
      working.add(task.botId);
    }
  }
  // A bot deleted mid-run would otherwise keep the badge up until main's
  // next state drops its task.
  const known = new Set(state.bots.map((bot) => bot.id));
  let count = 0;
  for (const id of working) {
    if (known.has(id)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Keeps the selected bot — whose chat is in the middle and whose settings
 * are on the right — inside the project on screen and among bots that
 * exist. A deleted child hands over to its master (read from the state
 * before the deletion), anything else to the project's first master.
 */
export function reconcileSelection(
  state: BotsState | null,
  selectedBotId: string | null,
  projectPath: string | null,
  previousState: BotsState | null = null,
): string | null {
  if (!state) {
    return selectedBotId;
  }
  const team = selectProjectTeam(state, projectPath);
  if (selectedBotId && team.some((bot) => bot.id === selectedBotId)) {
    return selectedBotId;
  }
  const gone = findBot(previousState, selectedBotId);
  if (gone?.parentId && team.some((bot) => bot.id === gone.parentId)) {
    return gone.parentId;
  }
  return selectProjectMasters(state, projectPath)[0]?.id ?? null;
}

/** A bot's routines, oldest first. */
export function selectBotSchedules(state: BotsState | null, botId: string): BotSchedule[] {
  return state?.schedules?.filter((schedule) => schedule.botId === botId) ?? [];
}

/** What the right panel is creating: a master of the project on screen
 * (parentId null) or a child of that master. */
export interface BotDraft {
  parentId: string | null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // Electron wraps what main throws: "Error invoking remote method
    // 'bots:save-bot': Error: O nome já existe". The user wants the end.
    const match = /^Error invoking remote method '[^']+': (?:\w*Error: )?([\s\S]*)$/u.exec(
      error.message,
    );
    return (match ? match[1] : error.message).trim() || String(error);
  }
  return String(error);
}

export { errorMessage as botsErrorMessage };

// localStorage is absent in node test runs and may throw on a read-only
// profile; the project then falls back to the most recent one.
function loadActiveProject(): string | null {
  try {
    return typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveActiveProject(path: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, path);
    }
  } catch {
    // Not remembering the project is harmless.
  }
}

/** `window.headTerminal.bots`, or a throw the callers turn into a message. */
export function botsApi(): BotsApi {
  const api = (globalThis as { headTerminal?: { bots?: BotsApi } }).headTerminal?.bots;
  if (!api) {
    throw new Error("bots API unavailable");
  }
  return api;
}

interface BotsStore {
  state: BotsState | null;
  accounts: BotAccountsInfo | null;
  loadError: string | null;
  loading: boolean;
  /** The last model list read for each engine/account (modelCatalogKey). */
  modelCatalogs: Record<string, BotModelCatalog>;
  /** Reads the account's models again (its config may have changed) and
   * keeps them. Throws main's message. */
  loadModelCatalog: (engine: BotEngine, accountId: string) => Promise<BotModelCatalog>;
  /** The project folder on screen. */
  activeProjectPath: string | null;
  /** The bot whose chat is in the middle and whose settings are on the
   * right. */
  selectedBotId: string | null;
  /** The bot last shown in each project, so coming back to a project shows
   * the chat that was open there. */
  lastBotByProject: Record<string, string>;
  draft: BotDraft | null;
  /** Unsent composer text by bot: survives switching bots. */
  drafts: Record<string, string>;
  init: () => void;
  reload: () => Promise<void>;
  refreshAccounts: () => Promise<void>;
  selectProject: (path: string) => void;
  /** Opens a folder as a project and puts it on screen. Throws main's
   * message (a folder that does not exist). */
  addProject: (path: string) => Promise<void>;
  /** Forgets a project and deletes its team (never the folder). */
  removeProject: (path: string) => Promise<void>;
  selectBot: (botId: string) => void;
  /** Puts a bot on screen from anywhere (a notification): its project,
   * then its chat. */
  revealBot: (botId: string) => void;
  startDraft: (parentId: string | null) => void;
  cancelDraft: () => void;
  setComposerDraft: (botId: string, text: string) => void;
  /** Throws the user-facing message main sent. */
  saveBot: (bot: BotConfig) => Promise<BotsState>;
  deleteBot: (botId: string) => Promise<void>;
  send: (botId: string, text: string) => Promise<void>;
  stop: (botId: string) => Promise<void>;
  newConversation: (botId: string) => Promise<void>;
  cancelTask: (taskId: string) => Promise<void>;
  /** Throws the user-facing message main sent. */
  saveSchedule: (schedule: BotSchedule) => Promise<void>;
  deleteSchedule: (scheduleId: string) => Promise<void>;
  runScheduleNow: (scheduleId: string) => Promise<void>;
}

/** Shows what a routine found as a notification; the Bots view decides
 * whether the user is already looking (set by BotsView). */
let alertListener: ((event: Extract<BotsEvent, { type: "alert" }>) => void) | null = null;

export function setBotsAlertListener(
  listener: ((event: Extract<BotsEvent, { type: "alert" }>) => void) | null,
): void {
  alertListener = listener;
}

let unsubscribeEvents: (() => void) | null = null;

/** Wraps an API call so a rejection carries main's message, not Electron's
 * "Error invoking remote method…" prefix. */
async function call<T>(run: (api: BotsApi) => Promise<T>): Promise<T> {
  try {
    return await run(botsApi());
  } catch (error) {
    throw new Error(errorMessage(error));
  }
}

type StoreSlice = Pick<
  BotsStore,
  "state" | "activeProjectPath" | "selectedBotId" | "lastBotByProject" | "draft"
>;

/**
 * Everything that follows from a new state or a new project: the project
 * that is really on screen, the bot selected in its team, the bot
 * remembered for it, and whether the draft still has a place there.
 */
export function settleView(
  current: StoreSlice,
  state: BotsState | null,
  preferredProject: string | null,
): StoreSlice {
  const activeProjectPath = resolveActiveProject(state, preferredProject);
  const projectChanged = activeProjectPath !== current.activeProjectPath;
  const remembered = activeProjectPath ? current.lastBotByProject[activeProjectPath] : undefined;
  const selectedBotId = reconcileSelection(
    state,
    projectChanged ? (remembered ?? null) : current.selectedBotId,
    activeProjectPath,
    current.state,
  );
  const masters = selectProjectMasters(state, activeProjectPath);
  const draft = !current.draft || projectChanged
    ? null
    : current.draft.parentId === null
      ? activeProjectPath
        ? current.draft
        : null
      : masters.some((master) => master.id === current.draft?.parentId)
        ? current.draft
        : null;
  return {
    state,
    activeProjectPath,
    selectedBotId,
    lastBotByProject:
      activeProjectPath && selectedBotId
        ? { ...current.lastBotByProject, [activeProjectPath]: selectedBotId }
        : current.lastBotByProject,
    draft,
  };
}

export const useBotsStore = create<BotsStore>((set, get) => {
  const apply = (state: BotsState | null, preferredProject?: string | null) => {
    const current = get();
    const next = settleView(
      current,
      state,
      preferredProject === undefined ? current.activeProjectPath : preferredProject,
    );
    if (state && next.activeProjectPath && next.activeProjectPath !== loadActiveProject()) {
      saveActiveProject(next.activeProjectPath);
    }
    set(next);
  };

  return {
    state: null,
    accounts: null,
    loadError: null,
    loading: false,
    modelCatalogs: {},
    activeProjectPath: loadActiveProject(),
    lastBotByProject: {},
    selectedBotId: null,
    draft: null,
    drafts: {},

    init: () => {
      if (!unsubscribeEvents) {
        try {
          unsubscribeEvents = botsApi().onEvent((event) => {
            if (event.type === "alert") {
              alertListener?.(event);
              return;
            }
            const current = get().state;
            const next = applyBotsEvent(current, event);
            // An activity for a chat or task not here yet changes nothing.
            if (next === current) {
              return;
            }
            apply(next);
            if (event.type === "state") {
              set({ loadError: null });
            }
          });
        } catch (error) {
          set({ loadError: errorMessage(error) });
          return;
        }
        void get().reload();
      }
    },

    reload: async () => {
      set({ loading: true });
      try {
        const state = await call((api) => api.getState());
        apply(state);
        set({ loadError: null });
      } catch (error) {
        logEvent("warn", "bots.load_failed", { message: errorMessage(error) });
        set({ loadError: errorMessage(error) });
      } finally {
        set({ loading: false });
      }
      void get().refreshAccounts();
    },

    refreshAccounts: async () => {
      try {
        const accounts = await call((api) => api.getAccounts());
        set({ accounts });
      } catch (error) {
        // The Codex option then reads "checking"; the rest still works.
        logEvent("warn", "bots.accounts_failed", { message: errorMessage(error) });
      }
    },

    loadModelCatalog: async (engine, accountId) => {
      const catalog = await call((api) => api.listModels(engine, accountId));
      set((current) => ({
        modelCatalogs: { ...current.modelCatalogs, [modelCatalogKey(engine, accountId)]: catalog },
      }));
      return catalog;
    },

    selectProject: (path) => {
      apply(get().state, path);
    },

    addProject: async (path) => {
      const state = await call((api) => api.addProject(path));
      // Main may spell the folder its own way, and a folder already open is
      // a no-op: find the project it kept for this one.
      const project = findProjectByPath(state, path) ?? state.projects[0];
      apply(state, project?.path ?? null);
    },

    removeProject: async (path) => {
      const state = await call((api) => api.removeProject(path));
      apply(state);
    },

    selectBot: (botId) => {
      const current = get();
      set(
        settleView(
          { ...current, selectedBotId: botId, draft: null },
          current.state,
          current.activeProjectPath,
        ),
      );
    },

    revealBot: (botId) => {
      const bot = findBot(get().state, botId);
      if (!bot) {
        return;
      }
      const project = projectOfBot(get().state, bot);
      if (project) {
        get().selectProject(project);
      }
      get().selectBot(botId);
    },

    startDraft: (parentId) => {
      const current = get();
      // "+ Bot" on a group also brings that master's chat to the middle.
      set(
        settleView(
          {
            ...current,
            selectedBotId: parentId ?? current.selectedBotId,
            draft: { parentId },
          },
          current.state,
          current.activeProjectPath,
        ),
      );
    },

    cancelDraft: () => set({ draft: null }),

    setComposerDraft: (botId, text) =>
      set((current) => ({ drafts: { ...current.drafts, [botId]: text } })),

    saveBot: async (bot) => {
      const state = await call((api) => api.saveBot(bot));
      apply(state);
      return state;
    },

    deleteBot: async (botId) => {
      const state = await call((api) => api.deleteBot(botId));
      apply(state);
    },

    send: (botId, text) => call((api) => api.send(botId, text)),
    stop: (botId) => call((api) => api.stop(botId)),
    newConversation: (botId) => call((api) => api.newConversation(botId)),
    cancelTask: (taskId) => call((api) => api.cancelTask(taskId)),
    saveSchedule: async (schedule) => {
      apply(await call((api) => api.saveSchedule(schedule)));
    },
    deleteSchedule: async (scheduleId) => {
      apply(await call((api) => api.deleteSchedule(scheduleId)));
    },
    runScheduleNow: async (scheduleId) => {
      apply(await call((api) => api.runScheduleNow(scheduleId)));
    },
  };
});

/** Tests only: forget the event subscription between cases. */
export function resetBotsStoreForTests(): void {
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  useBotsStore.setState(
    { ...useBotsStore.getInitialState(), activeProjectPath: loadActiveProject() },
    true,
  );
}
