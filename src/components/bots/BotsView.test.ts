// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetBotsStoreForTests, useBotsStore } from "../../core/bots-store";
import { resetPreviewStoreForTests, usePreviewStore } from "../../core/preview-store";
import { BOTS_COMPOSER_VOICE_ID, toggleComposerVoice } from "../../core/bots-voice";
import { useConfirmDialogStore } from "../../core/confirm-dialog";
import type { AgentUsage, UsageTarget } from "../../../electron/types/api";
import { useSessionStore } from "../../core/session-manager";
import { useViewModeStore } from "../../core/view-mode";
import {
  cancelVoiceRecording,
  startVoiceRecording,
  stopAndTranscribeVoice,
} from "../../core/voice-bridge";
import {
  CLAUDE_EFFORTS,
  type BotConfig,
  type BotModelCatalog,
  type BotSchedule,
  type BotsEvent,
  type BotsState,
} from "../../types/bots";
import { ViewSwitch } from "../layout/ViewSwitch";
import { BotsView, PANEL_OPEN_STORAGE_KEY } from "./BotsView";

// The microphone is the terminals' own route; here it only answers.
vi.mock("../../core/voice-bridge", () => ({
  recordsInRenderer: () => true,
  startVoiceRecording: vi.fn(async () => undefined),
  stopAndTranscribeVoice: vi.fn(async () => ""),
  cancelVoiceRecording: vi.fn(async () => undefined),
}));
vi.mock("../../core/voice-input", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../core/voice-input")>()),
  isVoiceInputSupported: () => true,
  beep: () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CODEX_CATALOG: BotModelCatalog = {
  defaultModel: "gpt-6.3-astra",
  defaultEffort: "medium",
  models: [
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      defaultEffort: "high",
    },
    { id: "gpt-6-mini", label: "GPT-6 mini", efforts: ["minimal", "low", "medium"] },
  ],
};

const CLAUDE_CATALOG: BotModelCatalog = {
  defaultModel: "opus",
  defaultEffort: null,
  models: ["opus", "sonnet", "haiku", "fable"].map((id) => ({
    id,
    label: id,
    efforts: [...CLAUDE_EFFORTS],
  })),
};

const GAME = "C:\\games\\chest";
const SITE = "C:\\work\\site";

const EMPTY: BotsState = { projects: [], bots: [], conversations: {}, tasks: {}, schedules: [] };

const OPENED: BotsState = {
  ...EMPTY,
  projects: [{ path: GAME, name: "chest", addedAt: 1 }],
};

const TEAM: BotsState = {
  schedules: [],
  projects: [
    { path: GAME, name: "chest", addedAt: 2 },
    { path: SITE, name: "site", addedAt: 1 },
  ],
  bots: [
    {
      id: "m1",
      name: "Diretor",
      parentId: null,
      engine: "claude",
      accountId: "default",
      model: "",
      instructions: "coordena",
      permission: "auto",
      cwd: GAME,
      createdAt: 1,
    },
    {
      id: "c1",
      name: "Texturas",
      parentId: "m1",
      engine: "codex",
      accountId: "default",
      model: "",
      instructions: "texturas",
      permission: "full",
      createdAt: 2,
    },
    {
      id: "m2",
      name: "Editor do site",
      parentId: null,
      engine: "claude",
      accountId: "default",
      model: "",
      instructions: "",
      permission: "auto",
      cwd: SITE,
      createdAt: 3,
    },
  ],
  conversations: {
    m1: {
      botId: "m1",
      running: true,
      items: [
        { id: "u", kind: "user", text: "faça o baú", at: 1 },
        { id: "s1", kind: "step", text: "Lendo a.ts", at: 2 },
        { id: "s2", kind: "step", text: "Lendo b.ts", at: 3 },
        { id: "d", kind: "delegation", taskId: "t1", at: 4 },
        { id: "d2", kind: "delegation", taskId: "pruned", at: 4 },
        { id: "a", kind: "assistant", text: "# Pronto\n- **ok**\nhttps://example.com", at: 5 },
      ],
    },
  },
  tasks: {
    t1: {
      id: "t1",
      masterId: "m1",
      botId: "c1",
      botName: "Texturas",
      engine: "codex",
      task: "textura de madeira",
      status: "running",
      startedAt: Date.now() - 5000,
      steps: ["a", "b", "c", "d"],
      files: [
        { path: "C:\\g\\chest.png", kind: "image" },
        { path: "C:\\g\\open.wav", kind: "audio" },
      ],
    },
  },
};

describe("BotsView", () => {
  let host: HTMLDivElement;
  let root: Root;
  /** Every subscriber gets each event, as the preload's fan-out does (the
   * store and the login watcher both listen). */
  let listeners: Set<(event: BotsEvent) => void>;
  const emit = (event: BotsEvent) => listeners.forEach((listener) => listener(event));
  let api: Record<string, ReturnType<typeof vi.fn>>;
  let selectDirectory: ReturnType<typeof vi.fn>;
  let usageGet: ReturnType<typeof vi.fn>;
  let storage: Map<string, string>;

  beforeEach(() => {
    listeners = new Set();
    storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    api = {
      getState: vi.fn(async () => EMPTY),
      addProject: vi.fn(async () => OPENED),
      removeProject: vi.fn(async () => OPENED),
      saveBot: vi.fn(async () => TEAM),
      deleteBot: vi.fn(),
      send: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      newConversation: vi.fn(),
      cancelTask: vi.fn(async () => undefined),
      saveSchedule: vi.fn(async () => TEAM),
      deleteSchedule: vi.fn(async () => TEAM),
      runScheduleNow: vi.fn(async () => TEAM),
      getAccounts: vi.fn(async () => ({ codex: { available: false, email: null, plan: null } })),
      setClaudeProfiles: vi.fn(async () => undefined),
      listModels: vi.fn(async (engine: string) =>
        engine === "codex" ? CODEX_CATALOG : CLAUDE_CATALOG,
      ),
      readPreview: vi.fn(async () => null),
      openPath: vi.fn(async () => undefined),
      revealPath: vi.fn(async () => undefined),
      onEvent: vi.fn((callback: (event: BotsEvent) => void) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      }),
    };
    selectDirectory = vi.fn(async () => GAME);
    usageGet = vi.fn(async (): Promise<AgentUsage | null> => null);
    const headTerminal = {
      bots: api,
      system: { selectDirectory },
      usage: { get: usageGet },
      diagnostics: { appendEvent: () => undefined, appendCheckpoint: () => undefined },
    };
    (window as unknown as { headTerminal: unknown }).headTerminal = headTerminal;
    vi.stubGlobal("headTerminal", headTerminal);
    resetBotsStoreForTests();
    resetPreviewStoreForTests();
    useViewModeStore.setState({ mode: "bots" });
    vi.mocked(startVoiceRecording).mockReset().mockResolvedValue(undefined);
    vi.mocked(stopAndTranscribeVoice).mockReset().mockResolvedValue("");
    vi.mocked(cancelVoiceRecording).mockReset().mockResolvedValue(undefined);
    // The caret and focus land on the next frame: run it right away.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetBotsStoreForTests();
    useConfirmDialogStore.setState({ request: null, resolve: null });
    useSessionStore.getState().setVoiceRecordingPaneId(null);
    useSessionStore.getState().setVoiceTranscribingPaneId(null);
    delete (window as unknown as { headTerminal?: unknown }).headTerminal;
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function findButton(text: string): HTMLButtonElement | undefined {
    return Array.from(host.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === text,
    );
  }

  function button(text: string): HTMLButtonElement {
    const found = findButton(text);
    if (!found) {
      throw new Error(`no button "${text}"`);
    }
    return found;
  }

  async function click(element: HTMLElement) {
    await act(async () => {
      element.click();
    });
    await settle();
  }

  async function render(state?: BotsState) {
    if (state) {
      api.getState.mockResolvedValue(state);
    }
    await act(async () => {
      root.render(
        createElement("div", null, createElement(ViewSwitch), createElement(BotsView, { active: true })),
      );
    });
    await settle();
  }

  it("shows what main says is wrong and tries again", async () => {
    api.getState.mockRejectedValueOnce(
      new Error("Error invoking remote method 'bots:get-state': Error: No handler registered"),
    );
    await render();
    expect(host.textContent).toContain("No handler registered");

    await click(button("Tentar novamente"));
    expect(host.textContent).toContain("O time fica salvo no Head Terminal");
  });

  it("starts from a folder: no ready-made team, just “Abrir pasta…”", async () => {
    await render();
    expect(host.textContent).not.toContain("Criar time de jogo");

    await click(button("Abrir pasta…"));

    expect(selectDirectory).toHaveBeenCalled();
    expect(api.addProject).toHaveBeenCalledWith(GAME);
    expect(api.saveBot).not.toHaveBeenCalled();
    // Main makes the project's master; until its state arrives, a word.
    expect(host.textContent).toContain("Preparando o master…");
    expect(findButton("Novo master")).toBeUndefined();
    expect(host.querySelector(".bots-project-picker__name")?.textContent).toBe("chest");
  });

  it("gives every project its master, which cannot be deleted while it is the only one", async () => {
    await render(OPENED);
    expect(host.textContent).toContain("Preparando o master…");
    expect(host.querySelector('[data-testid="new-master"]')).toBeNull();

    await act(async () => {
      emit({ type: "state", state: TEAM });
    });
    await click(testid("bot-panel-toggle"));
    expect(panel()?.querySelector(".bot-editor__title")?.textContent).toBe("Diretor");
    // The folder is the project's: shown, not picked.
    expect(panel()?.querySelector(".bot-editor .bots-readonly")?.textContent).toBe(GAME);
    expect(panel()?.querySelector('[data-testid="editor-delete"]')).toBeNull();

    // A child can go.
    await openChild("Texturas");
    expect(panel()?.querySelector('[data-testid="editor-delete"]')).not.toBeNull();
  });

  it("shows only the project's team, its chat and running task, and badges the switch", async () => {
    await render(TEAM);

    const text = host.textContent ?? "";
    expect(text).toContain("faça o baú");
    expect(text).not.toContain("Editor do site");
    expect(text).toContain("2 passos");
    expect(text).toContain("Rodando");
    expect(text).toContain("Esta tarefa saiu do histórico.");
    // The master's turn runs, nothing said yet: the live panel says it
    // started; its team's running task is in "Time agora".
    expect(host.querySelector('[data-testid="bot-live"]')?.getAttribute("data-phase")).toBe("starting");
    expect(
      Array.from(host.querySelectorAll('[data-testid="team-live-row"]')).map((row) =>
        row.getAttribute("data-bot-name"),
      ),
    ).toEqual(["Texturas"]);
    expect(host.querySelector(".view-switch__badge")?.textContent).toBe("2");
    expect(host.querySelector("a.bot-md__link")?.getAttribute("target")).toBe("_blank");
    // The Codex bot has no Codex login behind it.
    expect(host.querySelector(".bots-tree .bots-warning-mark")).not.toBeNull();
  });

  it("switches project from the picker, marking the one at work", async () => {
    await render(TEAM);
    await click(host.querySelector<HTMLButtonElement>(".bots-project-picker__trigger")!);

    const items = Array.from(host.querySelectorAll(".bots-project-menu__item"));
    expect(items.map((item) => item.querySelector(".bots-project-menu__name")?.textContent)).toEqual([
      "chest",
      "site",
    ]);
    expect(items[0].querySelector(".bots-project-dot")).not.toBeNull();
    expect(items[1].querySelector(".bots-project-dot")).toBeNull();

    await click(items[1].querySelector<HTMLButtonElement>(".bots-project-menu__select")!);

    expect(useBotsStore.getState().activeProjectPath).toBe(SITE);
    expect(host.querySelector(".bot-chat h2")?.textContent).toBe("Editor do site");
    expect(host.textContent).not.toContain("faça o baú");
    // Back on the site, the other project's work shows on the trigger.
    expect(host.querySelector(".bots-project-picker__trigger .bots-project-dot")).not.toBeNull();
  });

  it("removes a project from the list only after a confirmation", async () => {
    await render(TEAM);
    await click(host.querySelector<HTMLButtonElement>(".bots-project-picker__trigger")!);
    const remove = host.querySelectorAll<HTMLButtonElement>(".bots-project-menu__item .bot-icon-button")[1];

    await click(remove);
    const request = useConfirmDialogStore.getState().request;
    expect(request).toMatchObject({ danger: true, detail: SITE });
    expect(request?.message).toContain("A pasta e os arquivos dela não são tocados");

    await act(async () => useConfirmDialogStore.getState().settle(true));
    await settle();
    expect(api.removeProject).toHaveBeenCalledWith(SITE);
  });

  async function openChild(name: string) {
    const row = Array.from(host.querySelectorAll<HTMLButtonElement>(".bots-tree__row--child")).find(
      (candidate) => candidate.textContent?.includes(name),
    )!;
    await click(row);
  }

  async function typeDraft(text: string) {
    const composer = host.querySelector<HTMLTextAreaElement>(".bot-composer__input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(composer, text);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return composer;
  }

  async function pressEnter(composer: HTMLTextAreaElement) {
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
  }

  function mic(): HTMLButtonElement {
    return host.querySelector<HTMLButtonElement>(".bot-composer__mic")!;
  }

  function pickerRows(scope: string): string[] {
    return Array.from(host.querySelectorAll(`${scope} .model-picker__row-title`)).map(
      (title) => title.textContent ?? "",
    );
  }

  async function pickRow(scope: string, title: string) {
    const row = Array.from(host.querySelectorAll<HTMLButtonElement>(`${scope} .model-picker__row`)).find(
      (candidate) => candidate.querySelector(".model-picker__row-title")?.textContent === title,
    )!;
    await click(row);
  }

  function panel(): HTMLElement | null {
    return host.querySelector<HTMLElement>('[data-testid="bot-panel"]');
  }

  function testid(id: string): HTMLButtonElement {
    const found = host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    if (!found) {
      throw new Error(`no [data-testid="${id}"]`);
    }
    return found;
  }

  it("shows and hides the viewer from the chat, and opens the project's files there", async () => {
    await render(TEAM);
    await openChild("Texturas");

    expect(testid("bot-preview-toggle").getAttribute("aria-pressed")).toBe("false");
    await click(testid("bot-preview-toggle"));
    expect(usePreviewStore.getState().open).toBe(true);
    expect(testid("bot-preview-toggle").getAttribute("aria-pressed")).toBe("true");
    await click(testid("bot-preview-toggle"));
    expect(usePreviewStore.getState().open).toBe(false);

    await click(testid("bot-preview-gallery"));
    expect(usePreviewStore.getState().open).toBe(true);
    expect(usePreviewStore.getState().tabs.map((tab) => tab.source)).toEqual([{ kind: "gallery" }]);
    // Asked again: the same tab.
    await click(testid("bot-preview-gallery"));
    expect(usePreviewStore.getState().tabs).toHaveLength(1);
  });

  it("opens a child's own chat, not its master's, its settings on request", async () => {
    await render(TEAM);
    await openChild("Texturas");

    expect(useBotsStore.getState().selectedBotId).toBe("c1");
    expect(host.querySelector(".bot-chat h2")?.textContent).toBe("Texturas");
    expect(host.querySelector(".bot-chat__header .bots-model-chip")?.textContent).toBe(
      "Padrão (GPT-6.3-Astra) · Alto",
    );
    expect(host.querySelector(".bot-chat__items")?.textContent).toBe(
      "Converse direto com Texturas (Codex · GPT-6.3-Astra). O que ele gerar aparece aqui.",
    );
    expect(host.textContent).not.toContain("faça o baú");
    expect(host.querySelector(".bot-chat__team")).toBeNull();

    // The panel starts closed; "Configurar" opens it, without the old task list.
    expect(panel()).toBeNull();
    await click(testid("bot-panel-toggle"));
    expect((testid("editor-engine") as unknown as HTMLSelectElement).value).toBe("codex:default");
    expect(panel()?.textContent).toContain("Sem nenhuma checagem");
    expect(panel()?.textContent).not.toContain("Tarefas recentes");

    const composer = await typeDraft("uma textura de pedra");
    expect(composer.placeholder).toBe("Mensagem para Texturas…");
    await pressEnter(composer);
    expect(api.send).toHaveBeenCalledWith("c1", "uma textura de pedra");
    expect(useBotsStore.getState().drafts.c1).toBe("");
  });

  it("takes what is sent while the master works, and shows it being delivered", async () => {
    await render(TEAM);
    const composer = host.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!;
    expect(composer.disabled).toBe(false);
    // A master answers right away, even busy: no queue.
    expect(composer.placeholder).toBe("Pode mandar — Diretor responde na hora, mesmo trabalhando");
    expect(host.querySelector('[data-testid="bot-chat"]')?.getAttribute("data-running")).toBe("true");

    await typeDraft("use madeira escura");
    await pressEnter(composer);
    expect(api.send).toHaveBeenCalledWith("m1", "use madeira escura");
    expect(useBotsStore.getState().drafts.m1).toBe("");
    // The model waits for the turn; the message doesn't.
    expect(host.querySelector<HTMLButtonElement>('.bot-composer [data-testid="model-picker"]')?.disabled).toBe(
      true,
    );

    const queued = { id: "q", kind: "user" as const, text: "use madeira escura", at: 9, pending: true };
    await act(async () =>
      emit({
        type: "conversation",
        conversation: { ...TEAM.conversations.m1, items: [...TEAM.conversations.m1.items, queued] },
      }),
    );
    const pendingItem = Array.from(host.querySelectorAll('[data-testid="chat-item"][data-kind="user"]')).at(-1)!;
    expect(pendingItem.getAttribute("data-pending")).toBe("true");
    expect(pendingItem.textContent).toContain("entregando…");

    await act(async () =>
      emit({
        type: "conversation",
        conversation: {
          ...TEAM.conversations.m1,
          items: [...TEAM.conversations.m1.items, { ...queued, pending: false }],
        },
      }),
    );
    const delivered = Array.from(host.querySelectorAll('[data-testid="chat-item"][data-kind="user"]')).at(-1)!;
    expect(delivered.getAttribute("data-pending")).toBe("false");
    expect(delivered.textContent).not.toContain("entregando…");
  });

  it("shows what a direct turn made, and marks the bot working while its chat runs", async () => {
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: {
          botId: "c1",
          running: true,
          items: [
            { id: "u", kind: "user", text: "pedra", at: 1 },
            {
              id: "f",
              kind: "files",
              files: [
                { path: "C:\\g\\stone.png", kind: "image" },
                { path: "C:\\g\\notes.txt", kind: "other" },
              ],
              at: 2,
            },
          ],
        },
      },
      tasks: {},
    });
    const row = Array.from(host.querySelectorAll(".bots-tree__row--child")).find((candidate) =>
      candidate.textContent?.includes("Texturas"),
    )!;
    expect(row.querySelector(".status-dot--working")).not.toBeNull();

    await openChild("Texturas");
    const files = host.querySelector(".bot-msg--files")!;
    expect(files.querySelector(".bot-file--image")).not.toBeNull();
    expect(Array.from(files.querySelectorAll(".bot-file__name span")).map((name) => name.textContent)).toEqual([
      "stone.png",
      "notes.txt",
    ]);
    // Any kind opens in the viewer dock, never in the system's app.
    await click(files.querySelector<HTMLButtonElement>(".bot-file--other .bot-file__name")!);
    expect(usePreviewStore.getState().open).toBe(true);
    expect(usePreviewStore.getState().tabs).toEqual([
      expect.objectContaining({
        source: { kind: "file", path: "C:\\g\\notes.txt" },
        pinnedFromBot: true,
      }),
    ]);
    expect(api.openPath).not.toHaveBeenCalled();
    // The thumbnail too, in its own tab, in front.
    await click(files.querySelector<HTMLButtonElement>('[data-testid="chat-file-open"]')!);
    const { tabs, activeTabId } = usePreviewStore.getState();
    expect(tabs.map((tab) => tab.source)).toEqual([
      { kind: "file", path: "C:\\g\\notes.txt" },
      { kind: "file", path: "C:\\g\\stone.png" },
    ]);
    expect(activeTabId).toBe(tabs[1].id);
    expect(api.openPath).not.toHaveBeenCalled();
    // "Mostrar na pasta" stays.
    await click(files.querySelector<HTMLButtonElement>(".bot-file--other .bot-icon-button")!);
    expect(api.revealPath).toHaveBeenCalledWith("C:\\g\\notes.txt");
    // Its own turn is running: the picker waits for it.
    expect(host.querySelector<HTMLButtonElement>(".bot-composer .model-picker__trigger")?.disabled).toBe(
      true,
    );
  });

  it("switches model and level from the composer, saving right away", async () => {
    // Main answers with the bot as saved.
    api.saveBot.mockImplementation(async (saved: BotConfig) => ({
      ...TEAM,
      bots: TEAM.bots.map((bot) => (bot.id === saved.id ? saved : bot)),
    }));
    await render(TEAM);
    await openChild("Texturas");
    const scope = ".bot-composer";
    await click(host.querySelector(`${scope} .model-picker__trigger`)!);
    expect(pickerRows(scope)).toEqual(["Padrão da conta", "GPT-6.3-Astra", "GPT-6 mini", "Outro…"]);

    await pickRow(scope, "GPT-6 mini");
    const texturas = TEAM.bots[1];
    expect(api.saveBot).toHaveBeenLastCalledWith({ ...texturas, model: "gpt-6-mini" });

    const slider = host.querySelector<HTMLInputElement>(`${scope} .model-picker__slider`)!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(slider, "0");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect(api.saveBot).toHaveBeenLastCalledWith({
      ...texturas,
      model: "gpt-6-mini",
      effort: "minimal",
    });
    // Only the model and the level: the open editor's form is not saved.
    expect(api.saveBot).toHaveBeenCalledTimes(2);
  });

  it("puts the picker in the editor, where the choice waits for Salvar", async () => {
    const custom: BotsState = {
      ...TEAM,
      bots: TEAM.bots.map((bot) =>
        bot.id === "m1" ? { ...bot, model: "opus[1m]", effort: "high" } : bot,
      ),
    };
    await render(custom);
    expect(host.querySelector(".bot-chat__header .bots-model-chip")?.textContent).toBe(
      "opus[1m] · Alto",
    );
    await click(testid("bot-panel-toggle"));

    const scope = ".bot-editor";
    expect(host.querySelector(`${scope} .model-picker__trigger`)?.textContent).toBe("opus[1m] · Alto");
    await click(host.querySelector(`${scope} .model-picker__trigger`)!);
    expect(pickerRows(scope)).toEqual([
      "Padrão da conta",
      "opus",
      "sonnet",
      "haiku",
      "fable",
      "opus[1m]",
      "Outro…",
    ]);

    await pickRow(scope, "sonnet");
    expect(api.saveBot).not.toHaveBeenCalled();
    await click(button("Salvar"));
    expect(api.saveBot).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "m1", model: "sonnet", effort: "high" }),
    );
  });

  it("shows the Codex models for a new bot made from the Texturas chip", async () => {
    await render(TEAM);
    await click(host.querySelector<HTMLButtonElement>(".bots-tree__add")!);
    await click(button("Texturas"));

    const scope = ".bot-editor";
    expect(host.querySelector(`${scope} .model-picker__trigger`)?.textContent).toBe(
      "Padrão (GPT-6.3-Astra) · Alto",
    );
    await click(host.querySelector(`${scope} .model-picker__trigger`)!);
    expect(pickerRows(scope)).toEqual(["Padrão da conta", "GPT-6.3-Astra", "GPT-6 mini", "Outro…"]);
    expect(api.listModels).toHaveBeenCalledWith("codex", "default");
  });

  it("dictates into the draft: one click records, the next transcribes and appends", async () => {
    vi.mocked(stopAndTranscribeVoice).mockResolvedValue("e o som de abrir");
    await render(TEAM);
    const composer = await typeDraft("Crie o baú");

    expect(mic().title).toBe("Ditar (F9)");
    await click(mic());
    expect(startVoiceRecording).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().voiceRecordingPaneId).toBe(BOTS_COMPOSER_VOICE_ID);
    expect(mic().className).toContain("bot-composer__mic--recording");
    expect(mic().textContent).toBe("0:00");
    expect(mic().title).toBe("Parar e transcrever (F9)");

    await click(mic());
    expect(stopAndTranscribeVoice).toHaveBeenCalledTimes(1);
    expect(useBotsStore.getState().drafts.m1).toBe("Crie o baú e o som de abrir");
    expect(api.send).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
    expect(useSessionStore.getState().voiceRecordingPaneId).toBeNull();
    expect(useSessionStore.getState().voiceTranscribingPaneId).toBeNull();
  });

  it("throws the recording away on Esc, without transcribing", async () => {
    await render(TEAM);
    await click(mic());

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();

    expect(cancelVoiceRecording).toHaveBeenCalled();
    expect(stopAndTranscribeVoice).not.toHaveBeenCalled();
    expect(useSessionStore.getState().voiceRecordingPaneId).toBeNull();
  });

  it("says what went wrong under the composer", async () => {
    vi.mocked(startVoiceRecording).mockRejectedValue(new Error("Sem permissão para o microfone."));
    await render(TEAM);
    await click(mic());
    expect(host.querySelector(".bot-composer__meta")?.textContent).toBe(
      "Sem permissão para o microfone.",
    );

    vi.mocked(startVoiceRecording).mockResolvedValue(undefined);
    vi.mocked(stopAndTranscribeVoice).mockResolvedValue("   ");
    await click(mic());
    await click(mic());
    expect(host.querySelector(".bot-composer__meta")?.textContent).toBe(
      "A gravação não tinha fala para transcrever.",
    );
  });

  it("leaves the microphone to a terminal that is recording", async () => {
    useSessionStore.getState().setVoiceRecordingPaneId("pane-1");
    await render(TEAM);
    expect(mic().disabled).toBe(true);
    expect(mic().title).toBe("Outro lugar está usando o microfone");

    await act(async () => {
      toggleComposerVoice();
    });
    expect(startVoiceRecording).not.toHaveBeenCalled();
  });

  it("takes F9 from the shortcuts, and cancels when the chat goes away", async () => {
    await render(TEAM);
    await act(async () => {
      expect(toggleComposerVoice()).toBe(true);
    });
    await settle();
    expect(useSessionStore.getState().voiceRecordingPaneId).toBe(BOTS_COMPOSER_VOICE_ID);

    await act(async () => {
      root.render(createElement("div"));
    });
    expect(cancelVoiceRecording).toHaveBeenCalled();
    expect(useSessionStore.getState().voiceRecordingPaneId).toBeNull();
    expect(toggleComposerVoice()).toBe(false);
  });

  it("keeps the panel closed until asked, closes it with X and Esc, and remembers it", async () => {
    await render(TEAM);
    expect(panel()).toBeNull();
    expect(testid("bot-panel-toggle").getAttribute("aria-pressed")).toBe("false");

    await click(testid("bot-panel-toggle"));
    expect(panel()).not.toBeNull();
    expect(storage.get(PANEL_OPEN_STORAGE_KEY)).toBe("1");
    expect(host.querySelector(".bots-view--panel-open")).not.toBeNull();

    // The X used to do nothing on wide windows: it hid nothing the layout showed.
    await click(testid("bot-panel-close"));
    expect(panel()).toBeNull();
    expect(storage.get(PANEL_OPEN_STORAGE_KEY)).toBe("0");
    expect(host.querySelector(".bots-view--panel-open")).toBeNull();

    await click(testid("bot-panel-toggle"));
    // Esc inside a field of the form leaves it open: it would lose the text.
    const name = testid("editor-name");
    await act(async () => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(panel()).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(panel()).toBeNull();
  });

  it("opens the panel where the user left it open", async () => {
    storage.set(PANEL_OPEN_STORAGE_KEY, "1");
    await render(TEAM);
    expect(panel()?.querySelector('[data-testid="editor-name"]')).not.toBeNull();
  });

  it("opens the panel for a new bot, keeps it after saving, and drops the draft when closed", async () => {
    await render(TEAM);
    await click(host.querySelector<HTMLButtonElement>('[data-testid="new-child"][data-master-id="m1"]')!);
    expect(panel()?.querySelector(".bot-editor__title")?.textContent).toBe("Novo bot");

    const name = testid("editor-name") as unknown as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(name, "Revisor");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(testid("editor-save"));
    expect(api.saveBot).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Revisor" }));
    expect(panel()).not.toBeNull();

    await click(host.querySelector<HTMLButtonElement>('[data-testid="new-child"][data-master-id="m1"]')!);
    expect(panel()?.querySelector(".bot-editor__title")?.textContent).toBe("Novo bot");
    await click(testid("bot-panel-close"));
    expect(useBotsStore.getState().draft).toBeNull();
    await click(testid("bot-panel-toggle"));
    expect(panel()?.querySelector(".bot-editor__title")?.textContent).toBe("Diretor");
  });

  const ROUTINE: BotSchedule = {
    id: "s1",
    botId: "c1",
    title: "Vigiar PRs",
    prompt: "Liste os PRs abertos e avise dos que estão com CI falhando.",
    cadence: { kind: "interval", minutes: 30, days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00" },
    report: "changes",
    enabled: true,
    createdAt: 1,
    createdBy: "master",
    nextRunAt: Date.now() + 10 * 60_000,
    lastRun: { at: Date.now() - 60_000, finishedAt: Date.now() - 30_000, status: "quiet", summary: "Nada novo." },
  };

  async function fill(element: Element | null, value: string) {
    const field = element as HTMLInputElement | HTMLTextAreaElement;
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("schedules a routine for a bot from its panel, in plain words", async () => {
    await render(TEAM);
    await openChild("Texturas");
    await click(testid("bot-panel-toggle"));
    expect(panel()?.querySelector('[data-testid="bot-schedules"]')?.textContent).toContain("Nenhuma rotina ainda");

    await click(testid("schedule-add"));
    // Blank: every 30 min, nothing filled in, a first run to show.
    expect(testid("schedule-preview").textContent).toContain("Não vai rodar");
    await click(testid("schedule-save"));
    expect(panel()?.querySelector(".schedule-editor [role=alert]")?.textContent).toBe("Dê um nome à rotina.");
    expect(api.saveSchedule).not.toHaveBeenCalled();

    await fill(host.querySelector('[data-testid="schedule-title"]'), "Resumo do dia");
    await fill(host.querySelector('[data-testid="schedule-prompt"]'), "Resuma os commits de hoje.");
    expect(testid("schedule-preview").textContent).toContain("Primeira execução: hoje");
    await click(testid("schedule-kind-daily"));
    await fill(host.querySelector('[data-testid="schedule-time"]'), "18:30");
    await click(button("Dias úteis"));
    await click(button("Sempre"));
    await click(testid("schedule-save"));

    expect(api.saveSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "c1",
        title: "Resumo do dia",
        prompt: "Resuma os commits de hoje.",
        cadence: { kind: "daily", time: "18:30", days: [1, 2, 3, 4, 5] },
        report: "always",
        enabled: true,
      }),
    );
    // Saved: the form closes.
    expect(host.querySelector('[data-testid="schedule-editor"]')).toBeNull();
  });

  it("shows a bot's routines — next run, last finding — with pause, run now and delete", async () => {
    await render({ ...TEAM, schedules: [ROUTINE] });
    // The tree marks the bot with routines on.
    const row = Array.from(host.querySelectorAll(".bots-tree__row--child")).find((item) =>
      item.textContent?.includes("Texturas"),
    )!;
    expect(row.querySelector('[data-testid="bot-row-routine"]')).not.toBeNull();

    await openChild("Texturas");
    // The chat's header chip opens them in the panel.
    expect(testid("chat-routines").textContent).toBe("1 rotina");
    await click(testid("chat-routines"));
    const card = host.querySelector<HTMLElement>('[data-testid="schedule-card"]')!;
    expect(card.textContent).toContain("Vigiar PRs");
    expect(card.textContent).toContain("a cada 30 min · dias úteis, 09:00–18:00");
    expect(card.textContent).toContain("próxima");
    expect(card.textContent).toContain("nada novo");
    expect(card.textContent).toContain("criada pelo master");

    const withRoutine = { ...TEAM, schedules: [ROUTINE] };
    api.saveSchedule.mockResolvedValue(withRoutine);
    api.runScheduleNow.mockResolvedValue(withRoutine);
    api.deleteSchedule.mockResolvedValue(TEAM);
    await click(testid("schedule-toggle"));
    expect(api.saveSchedule).toHaveBeenLastCalledWith(expect.objectContaining({ id: "s1", enabled: false }));
    await click(testid("schedule-run"));
    expect(api.runScheduleNow).toHaveBeenCalledWith("s1");

    // Edit: the form comes filled in, the window on.
    await click(testid("schedule-edit"));
    expect((host.querySelector('[data-testid="schedule-title"]') as HTMLInputElement).value).toBe("Vigiar PRs");
    expect(host.querySelector<HTMLInputElement>(".schedule-editor__check input")?.checked).toBe(true);
    await click(button("Cancelar"));

    await click(host.querySelector<HTMLButtonElement>('[data-testid="schedule-delete"]')!);
    expect(useConfirmDialogStore.getState().request).toMatchObject({ danger: true, title: "Excluir a rotina “Vigiar PRs”?" });
    await act(async () => useConfirmDialogStore.getState().settle(true));
    await settle();
    expect(api.deleteSchedule).toHaveBeenCalledWith("s1");
    expect(host.querySelector('[data-testid="schedule-card"]')).toBeNull();
  });

  it("marks the master's quick answers and shows one being written", async () => {
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        m1: {
          ...TEAM.conversations.m1,
          quickReplies: 1,
          items: [
            ...TEAM.conversations.m1.items,
            { id: "qa", kind: "assistant", text: "Sim, já estou nisso.", at: 50, lane: "quick" },
          ],
        },
      },
    });
    const quick = host.querySelector('[data-testid="chat-item"][data-lane="quick"]')!;
    expect(quick.textContent).toContain("resposta rápida");
    expect(quick.textContent).toContain("Sim, já estou nisso.");
    expect(testid("chat-quick-typing").textContent).toContain("Diretor está respondendo…");
  });

  it("offers a new master things to try, one click into the composer", async () => {
    await render({ ...TEAM, conversations: {}, tasks: {} });
    const suggestions = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-suggestion"]'));
    expect(suggestions.length).toBeGreaterThan(1);
    await click(suggestions[1]);
    expect(useBotsStore.getState().drafts.m1).toBe(suggestions[1].textContent);
    expect(api.send).not.toHaveBeenCalled();
  });

  it("shows a task live in the child's chat: its header, then its work held to it", async () => {
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: {
          botId: "c1",
          running: true,
          items: [
            { id: "cu", kind: "user", text: "oi", at: 1 },
            { id: "ca", kind: "assistant", text: "olá", at: 2 },
            { id: "dl", kind: "delegation", taskId: "t1", at: 3 },
            { id: "st1", kind: "step", text: "Gerando a imagem", at: 4, taskId: "t1" },
            { id: "q", kind: "user", text: "e a tampa?", at: 5, pending: true },
            { id: "st2", kind: "step", text: "Salvando chest.png", at: 6, taskId: "t1" },
            {
              id: "fl",
              kind: "files",
              files: [{ path: "C:\\g\\chest.png", kind: "image" }],
              at: 7,
              taskId: "t1",
            },
            { id: "as", kind: "assistant", text: "Pronto: chest.png", at: 8, taskId: "t1" },
          ],
        },
      },
    });
    await openChild("Texturas");

    const items = Array.from(host.querySelectorAll('[data-testid="chat-item"]')).map((item) => [
      item.getAttribute("data-kind"),
      item.getAttribute("data-task-id"),
    ]);
    expect(items).toEqual([
      ["user", null],
      ["assistant", null],
      ["delegation", "t1"],
      ["step", "t1"],
      ["step", "t1"],
      ["files", "t1"],
      ["assistant", "t1"],
      ["user", null],
    ]);

    const header = host.querySelector('[data-testid="task-card"][data-variant="header"]')!;
    expect(header.getAttribute("data-task-id")).toBe("t1");
    expect(header.getAttribute("data-status")).toBe("running");
    expect(header.textContent).toContain("Tarefa de Diretor");
    // The log shows the files: not again in the header.
    expect(header.querySelector('[data-testid="chat-file"]')).toBeNull();
    expect(
      host.querySelectorAll('.bot-task-block__log [data-testid="chat-file"][data-kind="image"]'),
    ).toHaveLength(1);
    // Folded steps are still there, hidden.
    const steps = host.querySelectorAll<HTMLElement>('.bot-task-block__log [data-kind="step"]');
    expect(Array.from(steps).every((step) => step.closest("[hidden]"))).toBe(true);
    expect(host.querySelector('[data-kind="user"][data-pending="true"]')?.textContent).toContain("e a tampa?");
  });

  it("shows the surface of a task in the master's chat, the bot's name leading to its chat", async () => {
    await render(TEAM);
    const card = host.querySelector('[data-testid="task-card"][data-variant="compact"]')!;
    expect(card.getAttribute("data-bot-name")).toBe("Texturas");
    expect(card.getAttribute("data-status")).toBe("running");
    expect(card.querySelector(".bot-task__last")?.textContent).toBe("d");
    expect(card.querySelectorAll('[data-testid="chat-file"]')).toHaveLength(2);

    await click(card.querySelector<HTMLButtonElement>('[data-testid="task-card-bot"]')!);
    expect(useBotsStore.getState().selectedBotId).toBe("c1");
    expect(host.querySelector('[data-testid="bot-chat"]')?.getAttribute("data-bot-id")).toBe("c1");
  });

  it("marks the tree and the chat for the E2E", async () => {
    await render(TEAM);
    const rows = Array.from(host.querySelectorAll('[data-testid="bot-row"]')).map((row) => ({
      id: row.getAttribute("data-bot-id"),
      name: row.getAttribute("data-bot-name"),
      engine: row.getAttribute("data-bot-engine"),
      tone: row.getAttribute("data-bot-tone"),
      selected: row.getAttribute("data-selected"),
    }));
    expect(rows).toEqual([
      { id: "m1", name: "Diretor", engine: "claude", tone: "working", selected: "true" },
      { id: "c1", name: "Texturas", engine: "codex", tone: "working", selected: "false" },
    ]);
    expect(host.querySelector('[data-testid="view-switch-bots"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="view-switch-terminals"]')).not.toBeNull();
    for (const id of ["chat-new", "chat-stop", "composer-send", "composer-mic", "model-picker", "project-picker"]) {
      expect(host.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
    }
  });

  it("lists the accounts' usage and shows the open bot's on its header", async () => {
    storage.set(
      "head-terminal.claude-accounts",
      JSON.stringify([{ id: "work", name: "Trabalho", configDir: "/x/work" }]),
    );
    api.getAccounts.mockResolvedValue({ codex: { available: true, email: null, plan: "plus" } });
    const windows = (session: number, week: number) => [
      { kind: "session" as const, percent: session, resetsAt: Date.now() + 3_600_000, windowMs: 18_000_000 },
      { kind: "week" as const, percent: week, resetsAt: Date.now() + 259_200_000, windowMs: 604_800_000 },
    ];
    usageGet.mockImplementation(async (target: UsageTarget): Promise<AgentUsage | null> => {
      if (target.provider === "codex") {
        return { provider: "codex", status: "stale", windows: windows(70, 40), extra: [], fetchedAt: Date.now() };
      }
      if (target.provider === "claude" && target.profileId === "work") {
        return { provider: "claude", status: "signed-out", windows: [], extra: [] };
      }
      return { provider: "claude", status: "ok", plan: "Max", windows: windows(34, 12), extra: [], fetchedAt: Date.now() };
    });
    await render(TEAM);
    await settle();

    const accounts = Array.from(host.querySelectorAll('[data-testid="usage-panel"] [data-testid="usage-account"]'));
    expect(accounts.map((row) => [row.getAttribute("data-provider"), row.getAttribute("data-account-id")])).toEqual([
      ["claude", "default"],
      ["codex", "default"],
    ]);
    expect(accounts[0].textContent).toContain("34%");
    expect(accounts[0].textContent).toContain("12%");
    expect(accounts[1].className).toContain("bots-usage__account--stale");
    expect(host.querySelector('[data-testid="bot-usage"]')?.textContent).toBe("5h 34% · 7d 12%");

    const before = usageGet.mock.calls.length;
    await click(host.querySelector<HTMLButtonElement>(`.bots-usage__head .bot-icon-button`)!);
    expect(usageGet.mock.calls.length).toBeGreaterThan(before);
  });

  it("shows live what a task is doing, in the child's header and the master's card", async () => {
    const since = Date.now() - 12_000;
    const withActivity: BotsState = {
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: {
          botId: "c1",
          running: false,
          items: [{ id: "dl", kind: "delegation", taskId: "t1", at: 3 }],
        },
      },
      tasks: {
        t1: { ...TEAM.tasks.t1, activity: { text: "pensando… 950 tokens", since } },
      },
    };
    await render(withActivity);

    // The master's card: the live line instead of the last step.
    const compact = host.querySelector('[data-testid="task-card"][data-variant="compact"]')!;
    expect(compact.querySelector('[data-testid="task-activity"]')?.textContent).toMatch(
      /^pensando… 950 tokens · 1[23]s$/,
    );
    expect(compact.querySelector(".bot-task__last")).toBeNull();

    await openChild("Texturas");
    const header = () => host.querySelector('[data-testid="task-card"][data-variant="header"]')!;
    expect(header().querySelector('[data-testid="task-activity"]')?.textContent).toMatch(
      /^pensando… 950 tokens · 1[23]s$/,
    );

    // Each activity event moves the line; null falls back to "trabalhando".
    await act(async () =>
      emit({ type: "activity", taskId: "t1", activity: { text: "escrevendo cubo.obj", since: Date.now() } }),
    );
    expect(header().querySelector('[data-testid="task-activity"]')?.textContent).toBe(
      "escrevendo cubo.obj · 0s",
    );
    await act(async () => emit({ type: "activity", taskId: "t1", activity: null }));
    expect(header().querySelector('[data-testid="task-activity"]')?.textContent).toMatch(/^trabalhando · \d+s$/);
  });

  it("shows the chat's live line while a turn runs, and the activity on the tree", async () => {
    await render({
      ...TEAM,
      conversations: {
        m1: {
          ...TEAM.conversations.m1,
          activity: { text: "acompanhando Texturas", since: Date.now() - 130_000 },
        },
      },
      tasks: {
        t1: { ...TEAM.tasks.t1, activity: { text: "gerando imagem", since: Date.now() } },
      },
    });

    expect(host.querySelector('[data-testid="bot-activity"]')?.textContent).toMatch(
      /^acompanhando Texturas · 2m1[01]s$/,
    );
    const title = (id: string) =>
      host.querySelector(`[data-testid="bot-row"][data-bot-id="${id}"]`)?.getAttribute("title");
    expect(title("m1")).toBe("acompanhando Texturas");
    expect(title("c1")).toBe("gerando imagem");

    // A turn that ends takes the line with it.
    await act(async () =>
      emit({ type: "conversation", conversation: { ...TEAM.conversations.m1, running: false } }),
    );
    expect(host.querySelector('[data-testid="bot-activity"]')).toBeNull();
    expect(title("m1")).toBeNull();
  });
  it("shows the work live, by phase, over the composer — and only while it runs", async () => {
    const since = Date.now() - 4_000;
    const thinking = {
      text: "pensando… 950 tokens",
      since,
      phase: "thinking" as const,
      tokens: 950,
      detail: "**Planning the chest**\n\nI'm working out a polygon budget of about 800 triangles.",
    };
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: {
          botId: "c1",
          running: true,
          activity: thinking,
          items: [
            { id: "u", kind: "user", text: "faça a tampa", at: Date.now() - 60_000 },
            { id: "s1", kind: "step", text: "Lendo chest.obj", at: Date.now() - 50_000 },
          ],
        },
      },
      // Only the chat's turn at work here (a task would take the panel next).
      tasks: {},
    });
    await openChild("Texturas");

    const live = () => host.querySelector<HTMLElement>('[data-testid="bot-live"]');
    expect(live()?.dataset.phase).toBe("thinking");
    expect(live()?.dataset.source).toBe("conversation");
    // Fixed under the log, over the composer: never scrolled away.
    expect(live()?.closest(".bot-chat__scroll")).toBeNull();
    expect(live()?.querySelector('[data-testid="bot-live-thought"]')?.textContent).toBe(
      "pensandoPlanning the chest\n\nI'm working out a polygon budget of about 800 triangles.",
    );
    expect(live()?.querySelector('[data-testid="bot-activity"]')?.textContent).toMatch(
      /^pensando… 950 tokens · [45]s$/,
    );
    expect(live()?.querySelector('[data-testid="bot-live-stats"]')?.textContent).toMatch(
      /^1m0[01]s no total · 1 passo · 950 tokens pensados$/,
    );

    await act(async () =>
      emit({
        type: "activity",
        botId: "c1",
        activity: {
          text: "escrevendo tampa.py",
          since: Date.now(),
          phase: "writing",
          file: "tampa.py",
          detail: Array.from({ length: 40 }, (_, line) => `x${line} = ${line}  # linha`).join("\n"),
        },
      }),
    );
    expect(live()?.dataset.phase).toBe("writing");
    const code = live()?.querySelector<HTMLElement>('[data-testid="bot-live-code"]');
    expect(code?.dataset.file).toBe("tampa.py");
    const lines = code?.querySelectorAll(".bot-live__code-line") ?? [];
    expect(lines).toHaveLength(25);
    expect(lines[24]?.textContent).toBe("x39 = 39  # linha");
    expect(lines[24]?.querySelector(".bot-code--comment")?.textContent).toBe("# linha");
    // A file written counts; the thinking that ended stays counted.
    expect(live()?.querySelector('[data-testid="bot-live-stats"]')?.textContent).toContain("1 arquivo");
    expect(live()?.querySelector('[data-testid="bot-live-stats"]')?.textContent).toContain("950 tokens");

    await act(async () =>
      emit({
        type: "activity",
        botId: "c1",
        activity: { text: "rodando npm test", since: Date.now(), phase: "running", detail: "npm test -- --run" },
      }),
    );
    expect(live()?.dataset.phase).toBe("running");
    expect(live()?.querySelector('[data-testid="bot-live-command"]')?.textContent).toBe("$ npm test -- --run");

    // Folded, only the line stays; the choice is kept.
    await click(live()!.querySelector<HTMLButtonElement>(".bot-live__fold")!);
    expect(live()?.querySelector('[data-testid="bot-live-command"]')).toBeNull();
    await click(live()!.querySelector<HTMLButtonElement>(".bot-live__fold")!);
    expect(live()?.querySelector('[data-testid="bot-live-command"]')).not.toBeNull();

    // The turn ends: the panel goes.
    await act(async () =>
      emit({
        type: "conversation",
        conversation: { botId: "c1", running: false, items: [] },
      }),
    );
    expect(live()).toBeNull();
  });

  it("shows a child's task live in its chat", async () => {
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: { botId: "c1", running: false, items: [{ id: "dl", kind: "delegation", taskId: "t1", at: 3 }] },
      },
      tasks: {
        t1: {
          ...TEAM.tasks.t1,
          activity: { text: "gerando imagem", since: Date.now(), phase: "image" },
        },
      },
    });
    await openChild("Texturas");

    const live = host.querySelector<HTMLElement>('[data-testid="bot-live"]');
    expect(live?.dataset.source).toBe("task");
    expect(live?.dataset.phase).toBe("image");
    expect(live?.querySelector('[data-testid="bot-live-image"]')).not.toBeNull();
    // 4 steps of the task so far, its 2 files.
    expect(live?.querySelector('[data-testid="bot-live-stats"]')?.textContent).toMatch(/4 passos/);
  });

  it("draws thoughts and command output in the log, under their task", async () => {
    await render({
      ...TEAM,
      conversations: {
        ...TEAM.conversations,
        c1: {
          botId: "c1",
          running: false,
          items: [
            { id: "dl", kind: "delegation", taskId: "t1", at: 3 },
            { id: "h1", kind: "thought", text: "**Plan**\n\nSplit the budget.", at: 4, taskId: "t1" },
            { id: "h2", kind: "thought", text: "UVs next.", at: 5, taskId: "t1" },
            { id: "h3", kind: "thought", text: "Then the lid.", at: 6, taskId: "t1" },
            {
              id: "o1",
              kind: "output",
              text: Array.from({ length: 9 }, (_, line) => `linha ${line + 1}`).join("\n"),
              label: "npm test",
              exitCode: 1,
              at: 7,
              taskId: "t1",
            },
            { id: "h4", kind: "thought", text: "A direct one.", at: 8 },
            { id: "o2", kind: "output", text: "ok", label: "python gera.py", exitCode: 0, at: 9 },
          ],
        },
      },
    });
    await openChild("Texturas");

    const log = host.querySelector(".bot-task-block__log")!;
    // Three thoughts in a row fold into one line, the newest showing.
    const toggle = log.querySelector<HTMLButtonElement>(".bot-thoughts__toggle")!;
    expect(toggle.textContent).toBe("3 pensamentosThen the lid.");
    const thoughts = log.querySelectorAll('[data-testid="chat-item"][data-kind="thought"]');
    expect(Array.from(thoughts).map((item) => item.getAttribute("data-task-id"))).toEqual(["t1", "t1", "t1"]);
    await click(toggle);
    const first = log.querySelector<HTMLButtonElement>('[data-kind="thought"] .bot-thought__text')!;
    expect(first.textContent).toBe("Plan Split the budget.");
    await click(first);
    expect(log.querySelector('[data-kind="thought"] .bot-thought__full strong')?.textContent).toBe("Plan");

    // The failing command: its code in red, its last 6 lines, all on request.
    const failed = log.querySelector<HTMLElement>('[data-testid="chat-item"][data-kind="output"]')!;
    expect(failed.dataset.exitCode).toBe("1");
    expect(failed.querySelector(".bot-output__label")?.textContent).toBe("npm test");
    expect(failed.querySelector(".bot-output__exit--fail")?.textContent).toBe("código 1");
    expect(failed.querySelector(".bot-output__body")?.textContent).toBe(
      ["linha 4", "linha 5", "linha 6", "linha 7", "linha 8", "linha 9"].join("\n"),
    );
    await click(failed.querySelector<HTMLButtonElement>(".bot-output__more")!);
    expect(failed.querySelector(".bot-output__body")?.textContent?.split("\n")).toHaveLength(9);

    // Outside the task: a single thought, a passing command.
    const loose = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="chat-item"]')).filter(
      (item) => !item.closest(".bot-task-block"),
    );
    expect(loose.map((item) => item.dataset.kind)).toEqual(["thought", "output"]);
    expect(loose[1].querySelector(".bot-output__exit--ok")?.textContent).toBe("código 0");
  });

  it("shows the master what its team is doing now, and takes it to a bot", async () => {
    await render({
      ...TEAM,
      tasks: {
        ...TEAM.tasks,
        t1: {
          ...TEAM.tasks.t1,
          startedAt: Date.now() - 125_000,
          activity: {
            text: "pensando… 2 mil tokens",
            since: Date.now() - 5_000,
            phase: "thinking",
            tokens: 2000,
            detail: "Okay, the lid hinges on the back. I'm working out the polygon budget for it",
          },
        },
        t2: {
          ...TEAM.tasks.t1,
          id: "t2",
          botId: "m1",
          botName: "Ajudante",
          startedAt: Date.now() - 30_000,
          activity: { text: "escrevendo heroi.py", since: Date.now(), phase: "writing", file: "heroi.py", detail: "x = 1" },
        },
        t3: { ...TEAM.tasks.t1, id: "t3", status: "done", botName: "Velha" },
      },
    });

    const panel = host.querySelector('[data-testid="team-live"]')!;
    expect(panel.textContent).toContain("Time agora");
    const rows = Array.from(panel.querySelectorAll<HTMLElement>('[data-testid="team-live-row"]'));
    expect(rows.map((row) => [row.dataset.botName, row.dataset.phase])).toEqual([
      ["Texturas", "thinking"],
      ["Ajudante", "writing"],
    ]);
    expect(rows[0].querySelector(".team-live__text")?.textContent).toBe(
      "I'm working out the polygon budget for it",
    );
    expect(rows[0].querySelector(".team-live__time")?.textContent).toMatch(/^2m0[56]s$/);
    expect(rows[1].querySelector(".team-live__text")?.textContent).toBe("heroi.py");

    await click(rows[0]);
    expect(useBotsStore.getState().selectedBotId).toBe("c1");
    expect(host.querySelector(".bot-chat h2")?.textContent).toBe("Texturas");
    // A child's chat has no team panel.
    expect(host.querySelector('[data-testid="team-live"]')).toBeNull();
  });
});
