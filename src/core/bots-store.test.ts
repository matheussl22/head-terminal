import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BotConfig,
  BotConversation,
  BotsApi,
  BotsEvent,
  BotsState,
  BotTask,
} from "../types/bots";
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  applyBotsEvent,
  botActivity,
  botsErrorMessage,
  botTone,
  countWorkingBots,
  findProjectByPath,
  isBotWorking,
  isProjectWorking,
  projectOfBot,
  reconcileSelection,
  resetBotsStoreForTests,
  resolveActiveProject,
  selectBotTasks,
  selectChildren,
  selectProjectMasters,
  selectProjectTeam,
  setBotsAlertListener,
  settleView,
  useBotsStore,
} from "./bots-store";
import { setCachedPlatformInfoForTests } from "./platform-info";

const GAME = "C:\\games\\chest";
const SITE = "C:\\work\\site";

function bot(id: string, parentId: string | null, extra: Partial<BotConfig> = {}): BotConfig {
  return {
    id,
    name: id,
    parentId,
    engine: "claude",
    accountId: "default",
    model: "",
    instructions: "",
    permission: "auto",
    createdAt: 0,
    ...(parentId === null ? { cwd: GAME } : {}),
    ...extra,
  };
}

function task(id: string, botId: string, extra: Partial<BotTask> = {}): BotTask {
  return {
    id,
    masterId: "m1",
    botId,
    botName: botId,
    engine: "claude",
    task: "do it",
    status: "done",
    startedAt: 0,
    steps: [],
    files: [],
    ...extra,
  };
}

function conversation(botId: string, extra: Partial<BotConversation> = {}): BotConversation {
  return { botId, items: [], running: false, ...extra };
}

/** Two projects: the game (Diretor m1 with c1, c2; and m3) and the site
 * (m2 with c3). */
function stateWith(extra: Partial<BotsState> = {}): BotsState {
  return {
    projects: [
      { path: GAME, name: "chest", addedAt: 2 },
      { path: SITE, name: "site", addedAt: 1 },
    ],
    bots: [
      bot("m1", null),
      bot("c1", "m1"),
      bot("c2", "m1"),
      bot("m2", null, { cwd: SITE }),
      bot("c3", "m2"),
      bot("m3", null),
    ],
    conversations: {},
    tasks: {},
    schedules: [],
    ...extra,
  };
}

const ids = (bots: BotConfig[]) => bots.map((item) => item.id);

describe("applyBotsEvent", () => {
  it("replaces everything on a state event", () => {
    const next = stateWith({ bots: [] });
    expect(applyBotsEvent(stateWith(), { type: "state", state: next })).toBe(next);
    expect(applyBotsEvent(null, { type: "state", state: next })).toBe(next);
  });

  it("replaces one conversation and keeps the others", () => {
    const other = conversation("m2");
    const base = stateWith({ conversations: { m1: conversation("m1"), m2: other } });
    const incoming = conversation("m1", { running: true });

    const next = applyBotsEvent(base, { type: "conversation", conversation: incoming });

    expect(next?.conversations.m1).toBe(incoming);
    expect(next?.conversations.m2).toBe(other);
    expect(next?.bots).toBe(base.bots);
    expect(next?.projects).toBe(base.projects);
    expect(base.conversations.m1.running).toBe(false);
  });

  it("replaces one task by id and adds new ones", () => {
    const base = stateWith({ tasks: { t1: task("t1", "c1", { status: "running" }) } });
    const done = task("t1", "c1", { status: "done" });
    const fresh = task("t2", "c2", { status: "running" });

    const afterDone = applyBotsEvent(base, { type: "task", task: done });
    const afterFresh = applyBotsEvent(afterDone, { type: "task", task: fresh });

    expect(afterFresh?.tasks).toEqual({ t1: done, t2: fresh });
    expect(base.tasks.t1.status).toBe("running");
  });

  it("updates only the live activity of the chat or task it names", () => {
    const thinking = { text: "pensando… 950 tokens", since: 100 };
    const base = stateWith({
      conversations: {
        m1: conversation("m1", { running: true, items: [{ id: "u", kind: "user", text: "oi", at: 1 }] }),
        m2: conversation("m2"),
      },
      tasks: { t1: task("t1", "c1", { status: "running" }), t2: task("t2", "c2") },
    });

    const onChat = applyBotsEvent(base, { type: "activity", botId: "m1", activity: thinking });
    expect(onChat?.conversations.m1.activity).toEqual(thinking);
    // The items keep their identity: the chat does not redraw them.
    expect(onChat?.conversations.m1.items).toBe(base.conversations.m1.items);
    expect(onChat?.conversations.m2).toBe(base.conversations.m2);
    expect(onChat?.tasks).toBe(base.tasks);

    const onTask = applyBotsEvent(base, { type: "activity", taskId: "t1", activity: thinking });
    expect(onTask?.tasks.t1).toEqual({ ...base.tasks.t1, activity: thinking });
    expect(onTask?.tasks.t2).toBe(base.tasks.t2);
    expect(onTask?.conversations).toBe(base.conversations);

    const cleared = applyBotsEvent(onTask, { type: "activity", taskId: "t1", activity: null });
    expect(cleared?.tasks.t1 && "activity" in cleared.tasks.t1).toBe(false);
  });

  it("carries the live fields as sent, each event replacing the last", () => {
    const base = stateWith({
      conversations: { m1: conversation("m1", { running: true }) },
      tasks: { t1: task("t1", "c1", { status: "running" }) },
    });
    const thinking = {
      text: "pensando… 950 tokens",
      since: 100,
      phase: "thinking" as const,
      tokens: 950,
      detail: "I'm working out a polygon budget",
    };
    const writing = {
      text: "escrevendo heroi.py",
      since: 200,
      phase: "writing" as const,
      file: "heroi.py",
      detail: "def main():",
    };

    const first = applyBotsEvent(base, { type: "activity", taskId: "t1", activity: thinking });
    expect(first?.tasks.t1.activity).toEqual(thinking);
    const next = applyBotsEvent(first, { type: "activity", taskId: "t1", activity: writing });
    // Replaced, not merged: no tokens left over from the thinking.
    expect(next?.tasks.t1.activity).toEqual(writing);
    const onChat = applyBotsEvent(base, { type: "activity", botId: "m1", activity: writing });
    expect(onChat?.conversations.m1.activity).toEqual(writing);
  });

  it("ignores an activity for a chat or task it doesn't know yet", () => {
    const base = stateWith();
    const activity = { text: "gerando imagem", since: 1 };
    expect(applyBotsEvent(base, { type: "activity", botId: "nobody", activity })).toBe(base);
    expect(applyBotsEvent(base, { type: "activity", taskId: "nothing", activity })).toBe(base);
    expect(applyBotsEvent(null, { type: "activity", botId: "m1", activity })).toBeNull();
  });

  it("drops partial events until the first full state arrives", () => {
    expect(applyBotsEvent(null, { type: "task", task: task("t1", "c1") })).toBeNull();
    expect(
      applyBotsEvent(null, { type: "conversation", conversation: conversation("m1") }),
    ).toBeNull();
  });
});

describe("projects", () => {
  afterEach(() => {
    setCachedPlatformInfoForTests(null);
  });

  it("keeps the project the user picked while it exists, else the most recent", () => {
    const state = stateWith();
    expect(resolveActiveProject(state, SITE)).toBe(SITE);
    expect(resolveActiveProject(state, "C:\\gone")).toBe(GAME);
    expect(resolveActiveProject(state, null)).toBe(GAME);
    expect(resolveActiveProject(stateWith({ projects: [] }), SITE)).toBeNull();
    // Before the first state, the remembered one stands.
    expect(resolveActiveProject(null, SITE)).toBe(SITE);
  });

  it("finds the project main kept for a folder, however the dialog spelled it", () => {
    setCachedPlatformInfoForTests({ platform: "win32", arch: "x64", homeDir: "C:\\Users\\x" });
    const state = stateWith();
    expect(findProjectByPath(state, GAME)?.name).toBe("chest");
    expect(findProjectByPath(state, "c:/games/CHEST/")?.name).toBe("chest");
    expect(findProjectByPath(state, "C:\\elsewhere")).toBeUndefined();
  });

  it("makes a project's team of its masters (by folder) and their children", () => {
    const state = stateWith();
    expect(ids(selectProjectMasters(state, GAME))).toEqual(["m1", "m3"]);
    expect(ids(selectProjectMasters(state, SITE))).toEqual(["m2"]);
    expect(ids(selectProjectTeam(state, GAME))).toEqual(["m1", "c1", "c2", "m3"]);
    expect(ids(selectProjectTeam(state, SITE))).toEqual(["m2", "c3"]);
    expect(selectProjectMasters(state, null)).toEqual([]);
    expect(ids(selectChildren(state, "m1"))).toEqual(["c1", "c2"]);
  });

  it("tells which project a bot works in", () => {
    const state = stateWith();
    const [m1, c1, , , c3] = state.bots;
    expect(projectOfBot(state, m1)).toBe(GAME);
    expect(projectOfBot(state, c1)).toBe(GAME);
    expect(projectOfBot(state, c3)).toBe(SITE);
  });

  it("marks a project working when any bot of its team is", () => {
    const state = stateWith({ tasks: { a: task("a", "c3", { status: "running" }) } });
    expect(isProjectWorking(state, SITE)).toBe(true);
    expect(isProjectWorking(state, GAME)).toBe(false);

    const masterTurn = stateWith({ conversations: { m3: conversation("m3", { running: true }) } });
    expect(isProjectWorking(masterTurn, GAME)).toBe(true);
  });
});

describe("bot selectors", () => {
  it("lists a bot's tasks newest first", () => {
    const state = stateWith({
      tasks: {
        a: task("a", "c1", { startedAt: 10 }),
        b: task("b", "c2", { startedAt: 30 }),
        c: task("c", "c1", { startedAt: 20 }),
      },
    });
    expect(selectBotTasks(state, "c1").map((item) => item.id)).toEqual(["c", "a"]);
  });

  it("says a bot works while its chat runs a turn, or a task of it runs", () => {
    const state = stateWith({
      conversations: {
        m1: conversation("m1", { running: true }),
        m2: conversation("m2"),
        c2: conversation("c2", { running: true }),
      },
      tasks: { a: task("a", "c1", { status: "running" }), b: task("b", "c3") },
    });
    const [m1, c1, c2, m2, c3] = state.bots;
    expect(isBotWorking(state, m1)).toBe(true);
    expect(isBotWorking(state, m2)).toBe(false);
    expect(isBotWorking(state, c1)).toBe(true);
    // Texturas answering in its own chat is working too.
    expect(isBotWorking(state, c2)).toBe(true);
    expect(isBotWorking(state, c3)).toBe(false);
  });

  it("colors a bot by the latest thing it did: its chat's last turn or its latest task", () => {
    const error = (at: number) => ({ id: `e${at}`, kind: "error" as const, text: "boom", at });
    const answer = (at: number) => ({ id: `a${at}`, kind: "assistant" as const, text: "ok", at });
    const state = stateWith({
      conversations: {
        m1: conversation("m1", { items: [error(1)] }),
        // The chat failed after the task went fine.
        c1: conversation("c1", { items: [error(50)] }),
        // The chat went fine after the task failed.
        c2: conversation("c2", { items: [answer(50)] }),
      },
      tasks: {
        ok: task("ok", "c1", { status: "done", startedAt: 1, finishedAt: 10 }),
        failed: task("failed", "c2", { status: "error", startedAt: 1, finishedAt: 10 }),
        newer: task("newer", "c3", { status: "error", startedAt: 5 }),
      },
    });
    const [m1, c1, c2, m2, c3] = state.bots;
    expect(botTone(state, m1)).toBe("error");
    expect(botTone(state, c1)).toBe("error");
    expect(botTone(state, c2)).toBe("idle");
    expect(botTone(state, c3)).toBe("error");
    expect(botTone(state, m2)).toBe("idle");
  });

  it("says what a bot is doing: its chat's turn, else a running task of it", () => {
    const state = stateWith({
      conversations: {
        m1: conversation("m1", { running: true, activity: { text: "acompanhando Texturas", since: 1 } }),
        c2: conversation("c2", { running: false, activity: { text: "velha", since: 1 } }),
      },
      tasks: {
        t1: task("t1", "c1", { status: "running", activity: { text: "gerando imagem", since: 2 } }),
        t2: task("t2", "c2", { status: "done" }),
      },
    });
    const [m1, c1, c2, m2] = state.bots;
    expect(botActivity(state, m1)?.text).toBe("acompanhando Texturas");
    expect(botActivity(state, c1)?.text).toBe("gerando imagem");
    expect(botActivity(state, c2)).toBeNull();
    expect(botActivity(state, m2)).toBeNull();
  });

  it("counts each working bot once, in every project, and none that no longer exists", () => {
    const state = stateWith({
      conversations: { m1: conversation("m1", { running: true }) },
      tasks: {
        a: task("a", "c1", { status: "running" }),
        b: task("b", "c1", { status: "running" }),
        c: task("c", "c3", { status: "running" }),
        d: task("d", "gone", { status: "running" }),
        e: task("e", "c2", { status: "done" }),
      },
    });
    expect(countWorkingBots(state)).toBe(3);
    expect(countWorkingBots(null)).toBe(0);
  });

  it("counts a master writing a quick answer as working", () => {
    const state = stateWith({ conversations: { m1: conversation("m1", { quickReplies: 1 }) } });
    expect(isBotWorking(state, state.bots[0])).toBe(true);
    expect(countWorkingBots(state)).toBe(1);
  });
});

describe("reconcileSelection", () => {
  it("keeps any bot of the project's team, master or child", () => {
    expect(reconcileSelection(stateWith(), "c2", GAME)).toBe("c2");
    expect(reconcileSelection(stateWith(), "m3", GAME)).toBe("m3");
  });

  it("keeps the selection inside the project on screen", () => {
    // m2 and c3 are the site's: on the game, the game's first master shows.
    expect(reconcileSelection(stateWith(), "c3", GAME)).toBe("m1");
    expect(reconcileSelection(stateWith(), "c1", SITE)).toBe("m2");
  });

  it("hands a deleted child over to its master, anything else to the first master", () => {
    const before = stateWith();
    const after = stateWith({ bots: before.bots.filter((bot) => bot.id !== "c2") });
    expect(reconcileSelection(after, "c2", GAME, before)).toBe("m1");
    expect(reconcileSelection(after, "gone", GAME, before)).toBe("m1");
  });

  it("selects nothing in a project without a team, and leaves a null state alone", () => {
    const state = stateWith({ bots: [bot("m2", null, { cwd: SITE })] });
    expect(reconcileSelection(state, "m2", GAME)).toBeNull();
    expect(reconcileSelection(null, "x", GAME)).toBe("x");
  });
});

describe("settleView", () => {
  const base = {
    state: null,
    activeProjectPath: GAME,
    selectedBotId: null,
    lastBotByProject: {},
    draft: null,
  };

  it("brings back the bot last shown in a project when switching to it", () => {
    const state = stateWith();
    const onGame = settleView({ ...base, selectedBotId: "c2" }, state, GAME);
    expect(onGame).toMatchObject({ selectedBotId: "c2" });

    const onSite = settleView(onGame, state, SITE);
    expect(onSite).toMatchObject({ activeProjectPath: SITE, selectedBotId: "m2" });

    const back = settleView(onSite, state, GAME);
    expect(back).toMatchObject({ activeProjectPath: GAME, selectedBotId: "c2" });
  });

  it("drops a draft when the project changes or its master is gone", () => {
    const state = stateWith();
    const drafting = { ...base, state, draft: { parentId: "m1" } };
    expect(settleView(drafting, state, GAME).draft).toEqual({ parentId: "m1" });
    expect(settleView(drafting, state, SITE).draft).toBeNull();

    const withoutM1 = stateWith({ bots: stateWith().bots.filter((item) => item.id !== "m1") });
    expect(settleView(drafting, withoutM1, GAME).draft).toBeNull();

    const newMaster = { ...base, state, draft: { parentId: null } };
    expect(settleView(newMaster, state, GAME).draft).toEqual({ parentId: null });
    expect(settleView(newMaster, stateWith({ projects: [] }), GAME).draft).toBeNull();
  });
});

describe("botsErrorMessage", () => {
  it("keeps main's message without Electron's prefix", () => {
    expect(
      botsErrorMessage(
        new Error("Error invoking remote method 'bots:save-bot': Error: Já existe um bot chamado Diretor."),
      ),
    ).toBe("Já existe um bot chamado Diretor.");
    expect(botsErrorMessage(new Error("plain"))).toBe("plain");
    expect(botsErrorMessage("text")).toBe("text");
  });
});

describe("useBotsStore", () => {
  let listener: ((event: BotsEvent) => void) | null;
  let api: { [K in keyof BotsApi]: ReturnType<typeof vi.fn> };
  const storage = new Map<string, string>();

  beforeEach(() => {
    listener = null;
    storage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    api = {
      getState: vi.fn(async () => stateWith()),
      addProject: vi.fn(),
      removeProject: vi.fn(),
      saveBot: vi.fn(),
      deleteBot: vi.fn(),
      send: vi.fn(async () => undefined),
      stop: vi.fn(),
      newConversation: vi.fn(),
      cancelTask: vi.fn(),
      saveSchedule: vi.fn(),
      deleteSchedule: vi.fn(),
      runScheduleNow: vi.fn(),
      getAccounts: vi.fn(async () => ({
        codex: { available: true, email: "me@x.com", plan: "plus" },
      })),
      listModels: vi.fn(),
      setClaudeProfiles: vi.fn(async () => undefined),
      readPreview: vi.fn(),
      openPath: vi.fn(),
      revealPath: vi.fn(),
      onEvent: vi.fn((callback: (event: BotsEvent) => void) => {
        listener = callback;
        return () => {
          listener = null;
        };
      }),
    };
    vi.stubGlobal("headTerminal", { bots: api });
    resetBotsStoreForTests();
  });

  afterEach(() => {
    resetBotsStoreForTests();
    vi.unstubAllGlobals();
  });

  async function loaded() {
    useBotsStore.getState().init();
    await vi.waitFor(() => expect(useBotsStore.getState().state).not.toBeNull());
    return useBotsStore.getState();
  }

  it("subscribes once, loads the state and the accounts, and opens the latest project", async () => {
    useBotsStore.getState().init();
    useBotsStore.getState().init();
    await vi.waitFor(() => expect(useBotsStore.getState().accounts).not.toBeNull());

    expect(api.onEvent).toHaveBeenCalledTimes(1);
    expect(api.getState).toHaveBeenCalledTimes(1);
    expect(useBotsStore.getState()).toMatchObject({
      activeProjectPath: GAME,
      selectedBotId: "m1",
    });
    expect(storage.get(ACTIVE_PROJECT_STORAGE_KEY)).toBe(GAME);
  });

  it("reopens the project remembered from the last run", async () => {
    storage.set(ACTIVE_PROJECT_STORAGE_KEY, SITE);
    resetBotsStoreForTests();
    const store = await loaded();
    expect(store).toMatchObject({ activeProjectPath: SITE, selectedBotId: "m2" });
  });

  it("switches project, remembering it and showing that project's master", async () => {
    await loaded();
    useBotsStore.getState().selectBot("c2");

    useBotsStore.getState().selectProject(SITE);

    expect(useBotsStore.getState()).toMatchObject({
      activeProjectPath: SITE,
      selectedBotId: "m2",
    });
    expect(storage.get(ACTIVE_PROJECT_STORAGE_KEY)).toBe(SITE);
  });

  it("opens a folder as a project and puts it on screen", async () => {
    await loaded();
    const opened = stateWith({
      projects: [{ path: "C:\\new", name: "new", addedAt: 3 }, ...stateWith().projects],
    });
    api.addProject.mockResolvedValue(opened);

    await useBotsStore.getState().addProject("C:\\new");

    expect(api.addProject).toHaveBeenCalledWith("C:\\new");
    expect(useBotsStore.getState()).toMatchObject({
      activeProjectPath: "C:\\new",
      selectedBotId: null,
    });
  });

  it("selects a folder that was already open instead of the newest project", async () => {
    await loaded();
    useBotsStore.getState().selectProject(GAME);
    api.addProject.mockResolvedValue(stateWith());

    await useBotsStore.getState().addProject(SITE);

    expect(useBotsStore.getState().activeProjectPath).toBe(SITE);
  });

  it("falls back to the latest project when the one on screen is removed", async () => {
    await loaded();
    useBotsStore.getState().selectProject(SITE);
    api.removeProject.mockResolvedValue(
      stateWith({
        projects: [stateWith().projects[0]],
        bots: stateWith().bots.filter((item) => !["m2", "c3"].includes(item.id)),
      }),
    );

    await useBotsStore.getState().removeProject(SITE);

    expect(api.removeProject).toHaveBeenCalledWith(SITE);
    expect(useBotsStore.getState()).toMatchObject({
      activeProjectPath: GAME,
      selectedBotId: "m1",
    });
  });

  it("keeps the app usable when main is not answering yet", async () => {
    api.getState.mockRejectedValue(
      new Error("Error invoking remote method 'bots:get-state': Error: No handler registered for 'bots:get-state'"),
    );
    useBotsStore.getState().init();
    await vi.waitFor(() => expect(useBotsStore.getState().loadError).not.toBeNull());

    expect(useBotsStore.getState().loadError).toBe("No handler registered for 'bots:get-state'");
    expect(useBotsStore.getState().state).toBeNull();
  });

  it("rejects with main's message and keeps the old state when a save fails", async () => {
    const store = await loaded();
    api.saveBot.mockRejectedValue(
      new Error("Error invoking remote method 'bots:save-bot': Error: Nome em uso."),
    );

    await expect(store.saveBot(bot("x", null))).rejects.toThrow("Nome em uso.");
    expect(useBotsStore.getState().state).toBe(store.state);
  });

  it("keeps each account's model list apart", async () => {
    const claude = { defaultModel: "opus", defaultEffort: null, models: [] };
    const work = { defaultModel: "sonnet", defaultEffort: "high", models: [] };
    api.listModels.mockImplementation(async (_engine: string, accountId: string) =>
      accountId === "work" ? work : claude,
    );

    await useBotsStore.getState().loadModelCatalog("claude", "default");
    await useBotsStore.getState().loadModelCatalog("claude", "work");

    expect(api.listModels).toHaveBeenCalledWith("claude", "work");
    expect(useBotsStore.getState().modelCatalogs).toEqual({
      "claude:default": claude,
      "claude:work": work,
    });
  });

  it("opens any bot's own chat, and keeps it while a new bot is drafted", async () => {
    await loaded();
    useBotsStore.getState().selectBot("c2");
    expect(useBotsStore.getState().selectedBotId).toBe("c2");

    useBotsStore.getState().startDraft(null);
    expect(useBotsStore.getState()).toMatchObject({
      selectedBotId: "c2",
      draft: { parentId: null },
    });

    useBotsStore.getState().selectBot("c3");
    // Not in the project on screen: the project's first master instead.
    expect(useBotsStore.getState()).toMatchObject({ selectedBotId: "m1", draft: null });
  });

  it("applies a bot's own chat by bot id", async () => {
    await loaded();
    listener?.({ type: "conversation", conversation: conversation("c1", { running: true }) });
    expect(useBotsStore.getState().state?.conversations.c1.running).toBe(true);
  });

  it("drops a draft whose master was deleted", async () => {
    await loaded();
    useBotsStore.getState().startDraft("m3");
    expect(useBotsStore.getState()).toMatchObject({
      selectedBotId: "m3",
      draft: { parentId: "m3" },
    });

    listener?.({
      type: "state",
      state: stateWith({ bots: [bot("m1", null)] }),
    });

    expect(useBotsStore.getState().draft).toBeNull();
    expect(useBotsStore.getState().selectedBotId).toBe("m1");
  });

  it("tells a routine's alert to the listener, without touching the state", async () => {
    const alerts: unknown[] = [];
    setBotsAlertListener((event) => alerts.push(event));
    await loaded();
    const before = useBotsStore.getState().state;
    listener?.({ type: "alert", botId: "c1", scheduleId: "s1", title: "PRs", text: "PR #12 com CI falhando" });
    expect(alerts).toEqual([
      { type: "alert", botId: "c1", scheduleId: "s1", title: "PRs", text: "PR #12 com CI falhando" },
    ]);
    expect(useBotsStore.getState().state).toBe(before);
    setBotsAlertListener(null);
  });

  it("saves, runs and deletes routines through main, applying what it answers", async () => {
    await loaded();
    const routine = {
      id: "s1",
      botId: "c1",
      title: "PRs",
      prompt: "veja",
      cadence: { kind: "interval" as const, minutes: 30 },
      report: "changes" as const,
      enabled: true,
      createdAt: 1,
      nextRunAt: null,
    };
    api.saveSchedule.mockResolvedValue(stateWith({ schedules: [routine] }));
    await useBotsStore.getState().saveSchedule(routine);
    expect(api.saveSchedule).toHaveBeenCalledWith(routine);
    expect(useBotsStore.getState().state?.schedules).toEqual([routine]);

    api.runScheduleNow.mockResolvedValue(stateWith({ schedules: [routine] }));
    await useBotsStore.getState().runScheduleNow("s1");
    expect(api.runScheduleNow).toHaveBeenCalledWith("s1");

    api.deleteSchedule.mockResolvedValue(stateWith());
    await useBotsStore.getState().deleteSchedule("s1");
    expect(useBotsStore.getState().state?.schedules).toEqual([]);

    api.saveSchedule.mockRejectedValue(
      new Error("Error invoking remote method 'bots:save-schedule': Error: Dê um nome à rotina."),
    );
    await expect(useBotsStore.getState().saveSchedule(routine)).rejects.toThrow("Dê um nome à rotina.");
  });

  it("puts a bot on screen from a notification: its project, then its chat", async () => {
    await loaded();
    useBotsStore.getState().selectProject(GAME);
    useBotsStore.getState().revealBot("c3");
    expect(useBotsStore.getState()).toMatchObject({ activeProjectPath: SITE, selectedBotId: "c3" });
  });
});
