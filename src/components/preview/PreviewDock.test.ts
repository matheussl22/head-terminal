// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBotsStore } from "../../core/bots-store";
import { resetPreviewBridgeForTests } from "../../core/preview-bridge";
import {
  openPreview,
  resetPreviewStoreForTests,
  usePreviewStore,
} from "../../core/preview-store";
import type { BotConfig, BotsState } from "../../types/bots";
import type { PreviewFileGrant } from "../../types/preview";
import { PreviewDock } from "./PreviewDock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What jsdom lacks of Electron's <webview>: its methods, as spies. */
function fakeWebview(element: Element, webContentsId: number) {
  const methods = {
    getWebContentsId: vi.fn(() => webContentsId),
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    stop: vi.fn(),
    loadURL: vi.fn(async () => undefined),
    openDevTools: vi.fn(),
  };
  Object.assign(element, methods);
  return methods;
}

function webviewEvent(name: string, fields: Record<string, unknown> = {}): Event {
  return Object.assign(new Event(name), fields);
}

describe("PreviewDock", () => {
  let host: HTMLDivElement;
  let root: Root;
  let preview: Record<string, ReturnType<typeof vi.fn>>;
  let grants: Map<string, PreviewFileGrant>;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    resetPreviewStoreForTests();
    resetPreviewBridgeForTests();
    grants = new Map();
    preview = {
      grantFile: vi.fn(async (path: string) => {
        const grant = grants.get(path);
        if (!grant) throw new Error(`ENOENT: ${path}`);
        return grant;
      }),
      reportWebviews: vi.fn(),
      capture: vi.fn(),
      openExternal: vi.fn(async () => undefined),
      onOpenRequest: vi.fn(() => () => undefined),
      onNewWindow: vi.fn(() => () => undefined),
    };
    (window as unknown as { headTerminal: unknown }).headTerminal = {
      preview,
      system: { selectFile: vi.fn(async () => null) },
      diagnostics: { appendEvent: () => undefined, appendCheckpoint: () => undefined },
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useBotsStore.setState(useBotsStore.getInitialState(), true);
    delete (window as unknown as { headTerminal?: unknown }).headTerminal;
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function render() {
    await act(async () => {
      root.render(createElement(PreviewDock));
    });
    await settle();
  }

  const $ = <T extends Element = HTMLElement>(selector: string) =>
    host.querySelector<T & Element>(selector) as T | null;
  const all = (selector: string) => Array.from(host.querySelectorAll<HTMLElement>(selector));

  async function click(element: Element | null) {
    if (!element) throw new Error("nothing to click");
    await act(async () => {
      (element as HTMLElement).click();
    });
    await settle();
  }

  async function fire(element: Element, event: Event) {
    await act(async () => {
      element.dispatchEvent(event);
    });
  }

  it("mounts only once opened, and stays mounted (hidden) once closed", async () => {
    await render();
    expect($('[data-testid="preview-dock"]')).toBeNull();

    await act(async () => usePreviewStore.getState().toggle());
    const dock = $('[data-testid="preview-dock"]')!;
    expect(dock.dataset.open).toBe("true");
    // Nothing open yet: the way to the dev server.
    expect(dock.textContent).toContain("Nada aberto no visualizador");

    await click($('[data-testid="preview-close"]'));
    expect(usePreviewStore.getState().open).toBe(false);
    expect($('[data-testid="preview-dock"]')?.dataset.open).toBe("false");
  });

  it("shows a tab per page or file, with its kind, and closes them", async () => {
    grants.set("C:\\g\\chest.png", {
      url: "ht-preview://f/tok/chest.png",
      kind: "image",
      name: "chest.png",
      bytes: 2048,
      modifiedAt: 1,
    });
    openPreview({ kind: "url", url: "http://localhost:5173/" });
    openPreview({ kind: "file", path: "C:\\g\\chest.png" }, { pinnedFromBot: true });
    await render();

    const tabs = all('[data-testid="preview-tab"]');
    expect(tabs.map((tab) => [tab.dataset.kind, tab.dataset.title, tab.dataset.active])).toEqual([
      ["url", "localhost:5173", "false"],
      ["image", "chest.png", "true"],
    ]);
    const image = $<HTMLImageElement>('[data-testid="preview-image"]')!;
    expect(image.getAttribute("src")).toBe("ht-preview://f/tok/chest.png");
    expect(preview.grantFile).toHaveBeenCalledWith("C:\\g\\chest.png");
    // The browser tab behind it stays mounted.
    expect($('[data-testid="preview-webview"]')).not.toBeNull();

    await click(tabs[0].querySelector('[role="tab"]'));
    expect(usePreviewStore.getState().activeTabId).toBe(usePreviewStore.getState().tabs[0].id);
    // A file tab out of view is not rendered.
    expect($('[data-testid="preview-image"]')).toBeNull();

    await click(all('[data-testid="preview-tab-close"]')[1]);
    expect(all('[data-testid="preview-tab"]')).toHaveLength(1);

    await click($('[data-testid="preview-new-tab"]'));
    const added = all('[data-testid="preview-tab"]');
    expect(added).toHaveLength(2);
    expect(added[1].dataset.active).toBe("true");
    expect(added[1].dataset.title).toBe("Nova aba");
  });

  it("says when a file is gone, and tries again", async () => {
    openPreview({ kind: "file", path: "C:\\g\\gone.glb" });
    await render();

    const error = $('[data-testid="preview-error"]')!;
    expect(error.textContent).toContain("Arquivo não encontrado");
    expect(error.textContent).toContain("C:\\g\\gone.glb");

    grants.set("C:\\g\\gone.glb", {
      url: "ht-preview://f/tok/gone.glb",
      kind: "other",
      name: "gone.glb",
      bytes: 10,
      modifiedAt: 2,
    });
    await click(error.querySelector("button"));
    expect($('[data-testid="preview-error"]')).toBeNull();
    expect($('[data-testid="preview-other"]')?.textContent).toContain("gone.glb");
  });

  it("drives the page and keeps main told of it", async () => {
    const id = openPreview({ kind: "url", url: "http://localhost:5173/" })!;
    await render();

    const webview = $('[data-testid="preview-webview"]')!;
    expect(webview.getAttribute("src")).toBe("http://localhost:5173/");
    expect(webview.getAttribute("partition")).toBe("persist:ht-preview");
    expect(webview.hasAttribute("allowpopups")).toBe(true);
    const view = fakeWebview(webview, 42);

    await fire(webview, webviewEvent("dom-ready"));
    expect(webview.getAttribute("data-webcontents-id")).toBe("42");
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      { webContentsId: 42, url: "http://localhost:5173/", title: "localhost:5173", active: true },
    ]);

    await fire(webview, webviewEvent("page-title-updated", { title: "Baú — Vite" }));
    expect($('[data-testid="preview-tab"]')?.dataset.title).toBe("Baú — Vite");
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      expect.objectContaining({ webContentsId: 42, title: "Baú — Vite" }),
    ]);

    await fire(
      webview,
      webviewEvent("did-navigate", { url: "http://localhost:5173/level/2", isMainFrame: true }),
    );
    expect(webview.getAttribute("data-url")).toBe("http://localhost:5173/level/2");
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      expect.objectContaining({ url: "http://localhost:5173/level/2" }),
    ]);

    // The address field: Enter goes through normalizeAddress.
    const address = $<HTMLInputElement>('[data-testid="preview-address"]')!;
    await act(async () => {
      address.focus();
    });
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(address, "localhost:3000/menu");
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fire(address, new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(view.loadURL).toHaveBeenCalledWith("http://localhost:3000/menu");

    // A refused address stays in the field, marked.
    await act(async () => {
      address.focus();
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(address, "file:///C:/x");
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fire(address, new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(view.loadURL).toHaveBeenCalledTimes(1);
    expect(address.getAttribute("aria-invalid")).toBe("true");

    await click($('[data-testid="preview-devtools"]'));
    expect(view.openDevTools).toHaveBeenCalled();
    await click($('[data-testid="preview-external"]'));
    expect(preview.openExternal).toHaveBeenCalledWith("http://localhost:5173/level/2");

    // Loading: the reload button stops; a failed load says so and retries.
    await fire(webview, webviewEvent("did-start-loading"));
    expect($('[data-testid="preview-reload"]')?.dataset.loading).toBe("true");
    await click($('[data-testid="preview-reload"]'));
    expect(view.stop).toHaveBeenCalled();
    await fire(
      webview,
      webviewEvent("did-fail-load", {
        isMainFrame: true,
        errorCode: -102,
        errorDescription: "ERR_CONNECTION_REFUSED",
        validatedURL: "http://localhost:3000/menu",
      }),
    );
    const failure = $('[data-testid="preview-error"]')!;
    expect(failure.textContent).toContain("ERR_CONNECTION_REFUSED");
    await click(failure.querySelector("button"));
    expect(view.loadURL).toHaveBeenLastCalledWith("http://localhost:3000/menu");

    // Another tab in front: this one is still reported, no longer active;
    // closed, it is gone from the list.
    await act(async () => {
      usePreviewStore.getState().newBrowserTab();
    });
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      expect.objectContaining({ webContentsId: 42, active: false }),
    ]);
    await act(async () => usePreviewStore.getState().closeTab(id));
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([]);
  });

  it("takes a reused tab back to the page asked for", async () => {
    const id = openPreview({ kind: "url", url: "http://localhost:5173/" })!;
    await render();
    const webview = $('[data-testid="preview-webview"]')!;
    const view = fakeWebview(webview, 5);
    await fire(webview, webviewEvent("dom-ready"));
    await fire(
      webview,
      webviewEvent("did-navigate", { url: "http://localhost:5173/level/3", isMainFrame: true }),
    );

    await act(async () => {
      expect(openPreview({ kind: "url", url: "http://localhost:5173/" }, { requestedBy: "Diretor" })).toBe(id);
    });
    expect(view.loadURL).toHaveBeenCalledWith("http://localhost:5173/");
    expect($('[data-testid="preview-origin"]')?.textContent).toContain("Aberta por Diretor");
  });

  it("gives a blank tab its page on the first address", async () => {
    usePreviewStore.getState().newBrowserTab();
    await render();
    expect($('[data-testid="preview-webview"]')).toBeNull();
    const address = $<HTMLInputElement>('[data-testid="preview-address"]')!;
    expect(document.activeElement).toBe(address);

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(address, "localhost:5173");
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fire(address, new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect($('[data-testid="preview-webview"]')?.getAttribute("src")).toBe("http://localhost:5173/");
    expect(usePreviewStore.getState().tabs[0]).toEqual(
      expect.objectContaining({ url: "http://localhost:5173/", title: "localhost:5173" }),
    );
  });

  it("resizes from its left edge, within the window", async () => {
    usePreviewStore.getState().setOpen(true);
    await render();
    const handle = $('[data-testid="preview-resize"]')!;
    const pointer = (type: string, clientX: number) =>
      Object.assign(new MouseEvent(type, { bubbles: true, clientX, button: 0 }), { pointerId: 1 });

    const start = usePreviewStore.getState().width;
    await fire(handle, pointer("pointerdown", 900));
    expect(document.body.classList.contains("preview-resizing")).toBe(true);
    await fire(handle, pointer("pointermove", 860));
    await fire(handle, pointer("pointerup", 860));

    expect(document.body.classList.contains("preview-resizing")).toBe(false);
    // jsdom lays nothing out: the drag starts from the stored width.
    expect(usePreviewStore.getState().width).toBe(Math.min(start + 40, Math.floor(window.innerWidth * 0.7)));
  });
  it("turns Acompanhar on and off, and labels the follow tab by the bot it follows", async () => {
    usePreviewStore.getState().showFollowed("C:\\g\\chest.glb", {
      followBot: "Diretor",
      producedBy: "Modelagem",
    });
    grants.set("C:\\g\\chest.glb", {
      url: "ht-preview://f/tok/chest.glb",
      kind: "other",
      name: "chest.glb",
      bytes: 1,
      modifiedAt: 1,
    });
    await render();

    const tab = $('[data-testid="preview-tab"]')!;
    expect(tab.dataset.follow).toBe("true");
    expect(tab.dataset.title).toBe("Acompanhando Diretor");
    expect($('[data-testid="preview-origin"]')?.textContent).toBe(
      "Acompanhando Diretor · arquivo de Modelagem — chest.glb",
    );

    const toggle = $('[data-testid="preview-follow"]')!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await click(toggle);
    expect(usePreviewStore.getState().follow).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("lists the project's bot files, filters them and opens one in a tab", async () => {
    const bot = (id: string, name: string, parentId: string | null, cwd?: string) =>
      ({ id, name, parentId, engine: "codex", accountId: "default", model: "", instructions: "", permission: "auto", cwd, createdAt: 1 }) as BotConfig;
    const state: BotsState = {
      schedules: [],
      projects: [{ path: "C:\\games\\chest", name: "chest", addedAt: 1 }],
      bots: [bot("m1", "Diretor", null, "C:\\games\\chest"), bot("c1", "Texturas", "m1")],
      conversations: {
        c1: {
          botId: "c1",
          running: false,
          items: [{ id: "f", kind: "files", files: [{ path: "C:\\g\\wood.png", kind: "image" }], at: 20 }],
        },
      },
      tasks: {
        t1: {
          id: "t1",
          masterId: "m1",
          botId: "c1",
          botName: "Texturas",
          engine: "codex",
          task: "baú",
          status: "done",
          startedAt: 1,
          finishedAt: 10,
          steps: [],
          files: [{ path: "C:\\g\\chest.obj", kind: "other" }],
        },
      },
    };
    useBotsStore.setState({ state, activeProjectPath: "C:\\games\\chest" });
    grants.set("C:\\g\\wood.png", {
      url: "ht-preview://f/tok/wood.png",
      kind: "image",
      name: "wood.png",
      bytes: 10,
      modifiedAt: 1,
    });
    usePreviewStore.getState().setOpen(true);
    await render();

    await click($('[data-testid="preview-gallery"]'));
    expect($('[data-testid="preview-tab"]')?.dataset.kind).toBe("gallery");
    const items = () => all('[data-testid="preview-gallery-item"]');
    expect(items().map((item) => [item.dataset.kind, item.dataset.bot, item.textContent?.includes(".")])).toEqual([
      ["image", "Texturas", true],
      ["model", "Texturas", true],
    ]);
    // The image's thumbnail comes through main.
    expect(items()[0].querySelector("img")?.getAttribute("src")).toBe("ht-preview://f/tok/wood.png");

    await click(all('[data-testid="preview-gallery-filter"]').find((button) => button.dataset.filter === "model")!);
    expect(items().map((item) => item.dataset.kind)).toEqual(["model"]);

    await click(items()[0]);
    const tabs = usePreviewStore.getState().tabs;
    expect(tabs.map((tab) => tab.source)).toEqual([
      { kind: "gallery" },
      { kind: "file", path: "C:\\g\\chest.obj" },
    ]);
    expect(usePreviewStore.getState().activeTabId).toBe(tabs[1].id);
  });
});
