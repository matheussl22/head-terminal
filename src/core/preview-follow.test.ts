import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotConfig, BotsState, BotTask } from "../types/bots";
import { useBotsStore } from "./bots-store";
import { startPreviewFollow } from "./preview-follow";
import { openPreview, resetPreviewStoreForTests, usePreviewStore } from "./preview-store";
import { useViewModeStore } from "./view-mode";

const GAME = "C:\\games\\chest";
const SITE = "C:\\work\\site";

function bot(id: string, name: string, parentId: string | null, cwd?: string): BotConfig {
  return {
    id,
    name,
    parentId,
    engine: parentId ? "codex" : "claude",
    accountId: "default",
    model: "",
    instructions: "",
    permission: "auto",
    cwd,
    createdAt: 1,
  } as BotConfig;
}

const TEAM: BotsState = {
  projects: [
    { path: GAME, name: "chest", addedAt: 2 },
    { path: SITE, name: "site", addedAt: 1 },
  ],
  bots: [
    bot("m1", "Diretor", null, GAME),
    bot("c1", "Texturas", "m1"),
    bot("c2", "Modelagem", "m1"),
    bot("m2", "Editor do site", null, SITE),
    bot("c3", "Fotos", "m2"),
  ],
  conversations: {
    c1: {
      botId: "c1",
      running: false,
      items: [{ id: "old", kind: "files", files: [{ path: "C:\\g\\old.png", kind: "image" }], at: 1 }],
    },
  },
  tasks: {},
  schedules: [],
};

function task(id: string, botId: string, masterId: string, files: string[], extra: Partial<BotTask> = {}): BotTask {
  return {
    id,
    masterId,
    botId,
    botName: TEAM.bots.find((candidate) => candidate.id === botId)!.name,
    engine: "codex",
    task: "faça",
    status: "done",
    startedAt: 10,
    finishedAt: 20,
    steps: [],
    files: files.map((path) => ({ path, kind: "other" as const })),
    ...extra,
  };
}

/** The state with one more `files` item in a bot's chat. */
function withChatFiles(state: BotsState, botId: string, itemId: string, paths: string[], at = 50): BotsState {
  const conversation = state.conversations[botId] ?? { botId, running: true, items: [] };
  return {
    ...state,
    conversations: {
      ...state.conversations,
      [botId]: {
        ...conversation,
        items: [
          ...conversation.items,
          { id: itemId, kind: "files", files: paths.map((path) => ({ path, kind: "image" as const })), at },
        ],
      },
    },
  };
}

function withTask(state: BotsState, added: BotTask): BotsState {
  return { ...state, tasks: { ...state.tasks, [added.id]: added } };
}

describe("startPreviewFollow", () => {
  let stop: () => void;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    resetPreviewStoreForTests();
    useViewModeStore.setState({ mode: "bots" });
    useBotsStore.setState({ state: TEAM, activeProjectPath: GAME, selectedBotId: "c1" });
    stop = startPreviewFollow();
  });

  afterEach(() => {
    stop();
    useBotsStore.setState(useBotsStore.getInitialState(), true);
    vi.unstubAllGlobals();
  });

  const preview = () => usePreviewStore.getState();
  const push = (state: BotsState) => useBotsStore.setState({ state });
  const current = () => useBotsStore.getState().state!;

  it("is on unless turned off, and never shows what was already there", () => {
    expect(preview().follow).toBe(true);
    // The same state again, or a change without files: nothing to show.
    push({ ...current() });
    expect(preview().tabs).toEqual([]);
    expect(preview().open).toBe(false);
  });

  it("shows a new file of the bot whose chat is open, in front", () => {
    push(withChatFiles(current(), "c1", "f1", ["C:\\g\\wood.png"]));

    expect(preview().open).toBe(true);
    expect(preview().tabs).toEqual([
      expect.objectContaining({
        source: { kind: "file", path: "C:\\g\\wood.png" },
        title: "wood.png",
        followBot: "Texturas",
        producedBy: undefined,
      }),
    ]);
    expect(preview().activeTabId).toBe(preview().tabs[0].id);
  });

  it("with a master open, follows every bot of its team — and only its team", () => {
    useBotsStore.setState({ selectedBotId: "m1" });

    push(withTask(current(), task("t1", "c2", "m1", ["C:\\g\\chest.glb"])));
    expect(preview().tabs).toEqual([
      expect.objectContaining({
        source: { kind: "file", path: "C:\\g\\chest.glb" },
        followBot: "Diretor",
        producedBy: "Modelagem",
      }),
    ]);

    // Another master's team works meanwhile: not this one's news.
    push(withTask(current(), task("t9", "c3", "m2", ["C:\\site\\photo.jpg"])));
    expect(preview().tabs[0].source).toEqual({ kind: "file", path: "C:\\g\\chest.glb" });

    // The master's own files too.
    push(withChatFiles(current(), "m1", "f1", ["C:\\g\\plan.md"]));
    expect(preview().tabs[0]).toEqual(
      expect.objectContaining({ source: { kind: "file", path: "C:\\g\\plan.md" }, producedBy: undefined }),
    );
  });

  it("waits for a task to finish before showing its files", () => {
    useBotsStore.setState({ selectedBotId: "m1" });
    push(withTask(current(), task("t1", "c1", "m1", ["C:\\g\\lid.png"], { status: "running", finishedAt: undefined })));
    expect(preview().tabs).toEqual([]);

    push(withTask(current(), task("t1", "c1", "m1", ["C:\\g\\lid.png"], { status: "done", finishedAt: 30 })));
    expect(preview().tabs).toEqual([
      expect.objectContaining({ source: { kind: "file", path: "C:\\g\\lid.png" } }),
    ]);
  });

  it("keeps one follow tab, changing its file, beside the user's own tabs", () => {
    const own = openPreview({ kind: "url", url: "http://localhost:5173/" })!;

    push(withChatFiles(current(), "c1", "f1", ["C:\\g\\a.png"], 50));
    const followId = preview().activeTabId;
    expect(followId).not.toBe(own);

    // Several at once: the newest wins.
    push(withChatFiles(withChatFiles(current(), "c1", "f2", ["C:\\g\\b.png"], 60), "c1", "f3", ["C:\\g\\c.png"], 70));
    expect(preview().tabs).toHaveLength(2);
    expect(preview().activeTabId).toBe(followId);
    expect(preview().tabs[1]).toEqual(
      expect.objectContaining({ id: followId, source: { kind: "file", path: "C:\\g\\c.png" }, revision: 1 }),
    );

    // Opening the followed file on purpose pins it in a tab of its own.
    const pinned = openPreview({ kind: "file", path: "C:\\g\\c.png" }, { pinnedFromBot: true });
    expect(pinned).not.toBe(followId);
    expect(preview().tabs).toHaveLength(3);
  });

  it("opens nothing when turned off, or with the terminals in front", () => {
    preview().setFollow(false);
    push(withChatFiles(current(), "c1", "f1", ["C:\\g\\a.png"]));
    expect(preview().tabs).toEqual([]);

    preview().setFollow(true);
    useViewModeStore.setState({ mode: "terminals" });
    push(withChatFiles(current(), "c1", "f2", ["C:\\g\\b.png"]));
    expect(preview().tabs).toEqual([]);
    expect(preview().open).toBe(false);

    // Back in the Bots view: what came meanwhile stays out; the next one
    // shows.
    useViewModeStore.setState({ mode: "bots" });
    push(withChatFiles(current(), "c1", "f3", ["C:\\g\\c.png"]));
    expect(preview().tabs.map((tab) => tab.source)).toEqual([{ kind: "file", path: "C:\\g\\c.png" }]);
  });

  it("leaves the open chat's bot alone when another bot makes something", () => {
    push(withChatFiles(current(), "c2", "f1", ["C:\\g\\mesh.obj"]));
    expect(preview().tabs).toEqual([]);
  });
});
