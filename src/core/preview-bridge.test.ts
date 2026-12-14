// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PreviewOpenRequest } from "../types/preview";
import {
  openWebLink,
  registerWebview,
  resetPreviewBridgeForTests,
  startPreviewBridge,
  unregisterWebview,
} from "./preview-bridge";
import { resetPreviewStoreForTests, usePreviewStore } from "./preview-store";

describe("preview bridge", () => {
  let openRequest: ((request: PreviewOpenRequest) => void) | null;
  let newWindow: ((request: { url: string; fromWebContentsId: number }) => void) | null;
  let preview: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    resetPreviewStoreForTests();
    resetPreviewBridgeForTests();
    openRequest = null;
    newWindow = null;
    preview = {
      grantFile: vi.fn(),
      reportWebviews: vi.fn(),
      capture: vi.fn(),
      openExternal: vi.fn(async () => undefined),
      onOpenRequest: vi.fn((callback) => {
        openRequest = callback;
        return () => {
          openRequest = null;
        };
      }),
      onNewWindow: vi.fn((callback) => {
        newWindow = callback;
        return () => {
          newWindow = null;
        };
      }),
    };
    (window as unknown as { headTerminal: unknown }).headTerminal = {
      preview,
      diagnostics: { appendEvent: () => undefined, appendCheckpoint: () => undefined },
    };
  });

  afterEach(() => {
    delete (window as unknown as { headTerminal?: unknown }).headTerminal;
    vi.unstubAllGlobals();
  });

  const state = () => usePreviewStore.getState();

  it("opens a local link in the dock and any other in the system browser", () => {
    openWebLink("http://localhost:5173/");
    expect(state().open).toBe(true);
    expect(state().tabs).toEqual([
      expect.objectContaining({ source: { kind: "url", url: "http://localhost:5173/" } }),
    ]);
    expect(preview.openExternal).not.toHaveBeenCalled();

    openWebLink("https://threejs.org/docs/");
    expect(preview.openExternal).toHaveBeenCalledWith("https://threejs.org/docs/");
    expect(state().tabs).toHaveLength(1);
  });

  it("opens what a master bot asks for, marked with who asked", () => {
    const stop = startPreviewBridge();
    openRequest!({
      source: { kind: "file", path: "C:\\g\\chest.glb" },
      requestedBy: "Diretor",
    });

    expect(state().open).toBe(true);
    const [tab] = state().tabs;
    expect(tab).toEqual(
      expect.objectContaining({
        source: { kind: "file", path: "C:\\g\\chest.glb" },
        title: "chest.glb",
        requestedBy: "Diretor",
        pinnedFromBot: true,
      }),
    );
    expect(state().activeTabId).toBe(tab.id);

    // Asked again: the same tab, in front again.
    state().newBrowserTab();
    openRequest!({ source: { kind: "file", path: "c:/g/CHEST.glb" }, requestedBy: "Diretor" });
    expect(state().tabs).toHaveLength(2);
    expect(state().activeTabId).toBe(tab.id);

    stop();
    expect(openRequest).toBeNull();
    expect(newWindow).toBeNull();
  });

  it("turns a page's new window into a new tab", () => {
    startPreviewBridge();
    newWindow!({ url: "https://example.com/docs", fromWebContentsId: 4 });
    newWindow!({ url: "file:///C:/x", fromWebContentsId: 4 });

    expect(state().tabs).toEqual([
      expect.objectContaining({ source: { kind: "url", url: "https://example.com/docs" } }),
    ]);
  });

  it("keeps main told of the browser tabs: url, title and the one on screen", () => {
    const game = state().newBrowserTab("http://localhost:5173/");
    const docs = state().newBrowserTab("https://threejs.org/");
    openRequest = null;

    registerWebview(game, 7);
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      { webContentsId: 7, url: "http://localhost:5173/", title: "localhost:5173", active: false },
    ]);

    registerWebview(docs, 9);
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      { webContentsId: 7, url: "http://localhost:5173/", title: "localhost:5173", active: false },
      { webContentsId: 9, url: "https://threejs.org/", title: "threejs.org", active: true },
    ]);

    state().setActive(game);
    state().updateTab(game, { title: "Baú" });
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      { webContentsId: 7, url: "http://localhost:5173/", title: "Baú", active: true },
      { webContentsId: 9, url: "https://threejs.org/", title: "threejs.org", active: false },
    ]);

    // The dock closed: nothing is on screen.
    state().setOpen(false);
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      expect.objectContaining({ webContentsId: 7, active: false }),
      expect.objectContaining({ webContentsId: 9, active: false }),
    ]);

    // Nothing changed that main sees: no IPC.
    const calls = preview.reportWebviews.mock.calls.length;
    state().updateTab(game, { title: "Baú" });
    registerWebview(game, 7);
    expect(preview.reportWebviews).toHaveBeenCalledTimes(calls);

    state().closeTab(docs);
    unregisterWebview(docs);
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([
      expect.objectContaining({ webContentsId: 7 }),
    ]);
    unregisterWebview(game);
    expect(preview.reportWebviews).toHaveBeenLastCalledWith([]);
  });
});
