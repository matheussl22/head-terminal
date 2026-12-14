import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clampPreviewWidth,
  isLocalUrl,
  normalizeAddress,
  openPreview,
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_MIN_WIDTH,
  PREVIEW_STORAGE_KEY,
  previewTabKind,
  resetPreviewStoreForTests,
  sameFilePath,
  sameUrl,
  usePreviewStore,
} from "./preview-store";

describe("normalizeAddress", () => {
  it("reads a dev server's host:port as plain http", () => {
    expect(normalizeAddress("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeAddress("  localhost:5173/level/2?debug=1 ")).toBe(
      "http://localhost:5173/level/2?debug=1",
    );
    expect(normalizeAddress("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
    expect(normalizeAddress("192.168.0.12:3000")).toBe("http://192.168.0.12:3000/");
    expect(normalizeAddress("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(normalizeAddress("game.localhost")).toBe("http://game.localhost/");
    expect(normalizeAddress("localhost")).toBe("http://localhost/");
  });

  it("reads a name with a dot as a site over https", () => {
    expect(normalizeAddress("exemplo.com")).toBe("https://exemplo.com/");
    expect(normalizeAddress("threejs.org/docs")).toBe("https://threejs.org/docs");
    expect(normalizeAddress("example.com:8443/x")).toBe("https://example.com:8443/x");
  });

  it("keeps an http(s) URL as typed, normalized", () => {
    expect(normalizeAddress("HTTP://Localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeAddress("https://example.com/a#b")).toBe("https://example.com/a#b");
  });

  it("searches for words and for anything with a space", () => {
    expect(normalizeAddress("como exportar glb")).toBe(
      "https://duckduckgo.com/?q=como%20exportar%20glb",
    );
    expect(normalizeAddress("vite")).toBe("https://duckduckgo.com/?q=vite");
  });

  it("refuses every other scheme and an empty field", () => {
    expect(normalizeAddress("")).toBeNull();
    expect(normalizeAddress("   ")).toBeNull();
    expect(normalizeAddress("javascript:alert(1)")).toBeNull();
    expect(normalizeAddress("file:///C:/games/chest/model.obj")).toBeNull();
    expect(normalizeAddress("about:blank")).toBeNull();
    expect(normalizeAddress("mailto:x@example.com")).toBeNull();
  });
});

describe("isLocalUrl", () => {
  it("knows the pages on this machine", () => {
    for (const url of [
      "http://localhost:5173/",
      "https://localhost:3000/a",
      "http://127.0.0.1:8080",
      "http://127.0.1.1/",
      "http://0.0.0.0:4000/",
      "http://[::1]:3000/",
      "http://game.localhost:5173/",
    ]) {
      expect(isLocalUrl(url), url).toBe(true);
    }
  });

  it("leaves everything else to the system browser", () => {
    for (const url of [
      "https://example.com/",
      "http://localhost.example.com/",
      "http://192.168.0.12:3000/",
      "file:///C:/x.html",
      "ws://localhost:5173/",
      "localhost:5173",
      "not a url",
    ]) {
      expect(isLocalUrl(url), url).toBe(false);
    }
  });
});

describe("sameUrl / sameFilePath", () => {
  it("compares pages however they were spelled", () => {
    expect(sameUrl("http://localhost:5173", "http://localhost:5173/")).toBe(true);
    expect(sameUrl("http://localhost:5173/#/menu", "http://localhost:5173/")).toBe(true);
    expect(sameUrl("http://localhost:5173/a", "http://localhost:5173/b")).toBe(false);
    expect(sameUrl(undefined, "http://localhost/")).toBe(false);
  });

  it("compares Windows paths without case or separator", () => {
    expect(sameFilePath("C:\\Games\\Chest\\wood.png", "c:/games/chest/WOOD.png")).toBe(true);
    expect(sameFilePath("/home/me/Wood.png", "/home/me/wood.png")).toBe(false);
  });
});

describe("usePreviewStore", () => {
  let storage: Map<string, string>;

  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    resetPreviewStoreForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const state = () => usePreviewStore.getState();
  const saved = () => JSON.parse(storage.get(PREVIEW_STORAGE_KEY) ?? "null");

  it("opens the dock on a new tab and focuses it", () => {
    expect(state().open).toBe(false);
    const id = openPreview({ kind: "url", url: "http://localhost:5173" });

    expect(state().open).toBe(true);
    expect(state().activeTabId).toBe(id);
    expect(state().tabs).toEqual([
      expect.objectContaining({
        id,
        source: { kind: "url", url: "http://localhost:5173/" },
        url: "http://localhost:5173/",
        title: "localhost:5173",
      }),
    ]);
    expect(previewTabKind(state().tabs[0])).toBe("url");
  });

  it("reuses the tab that already shows the page or the file, and focuses it", () => {
    const game = openPreview({ kind: "url", url: "http://localhost:5173/" });
    const texture = openPreview({ kind: "file", path: "C:\\g\\chest.png" });
    expect(state().activeTabId).toBe(texture);
    state().setOpen(false);

    expect(openPreview({ kind: "url", url: "http://localhost:5173" })).toBe(game);
    expect(state().open).toBe(true);
    expect(state().activeTabId).toBe(game);
    // Already there: nothing to navigate to.
    expect(state().tabs[0].navigateTo).toBeUndefined();

    // Same file, another spelling: same tab, asked to read the file again.
    const before = state().tabs[1].revision;
    expect(openPreview({ kind: "file", path: "c:/G/CHEST.png" }, { pinnedFromBot: true })).toBe(
      texture,
    );
    expect(state().tabs).toHaveLength(2);
    expect(state().tabs[1].revision).toBe(before + 1);
    expect(state().tabs[1].pinnedFromBot).toBe(true);
    expect(previewTabKind(state().tabs[1])).toBe("image");
  });

  it("takes a tab that moved on back to the page asked for", () => {
    const id = openPreview({ kind: "url", url: "http://localhost:5173/" })!;
    state().updateTab(id, { url: "http://localhost:5173/level/2", title: "Nível 2" });

    expect(openPreview({ kind: "url", url: "http://localhost:5173/" }, { requestedBy: "Diretor" })).toBe(id);
    const tab = state().tabs[0];
    expect(tab.navigateTo).toBe("http://localhost:5173/");
    expect(tab.revision).toBe(1);
    expect(tab.requestedBy).toBe("Diretor");

    // Matched by where it is now, too.
    expect(openPreview({ kind: "url", url: "http://localhost:5173/level/2" })).toBe(id);
  });

  it("refuses what the viewer cannot show", () => {
    expect(openPreview({ kind: "url", url: "file:///C:/x.html" })).toBeNull();
    expect(openPreview({ kind: "url", url: "javascript:alert(1)" })).toBeNull();
    expect(openPreview({ kind: "file", path: "" })).toBeNull();
    expect(state().tabs).toEqual([]);
    expect(state().open).toBe(false);
  });

  it("opens blank browser tabs and closes tabs onto their neighbour", () => {
    const a = state().newBrowserTab("http://localhost:5173/");
    const b = state().newBrowserTab();
    const c = openPreview({ kind: "file", path: "/tmp/notes.md" })!;
    expect(state().tabs.find((tab) => tab.id === b)).toEqual(
      expect.objectContaining({ source: { kind: "url", url: "" }, title: "" }),
    );

    state().setActive(b);
    state().closeTab(b);
    expect(state().activeTabId).toBe(c);
    state().closeTab(c);
    expect(state().activeTabId).toBe(a);
    state().closeTab(a);
    expect(state().activeTabId).toBeNull();
    expect(state().tabs).toEqual([]);
  });

  it("toggles, and keeps the width within the window", () => {
    state().toggle();
    expect(state().open).toBe(true);
    state().toggle();
    expect(state().open).toBe(false);

    expect(clampPreviewWidth(100, 1600)).toBe(PREVIEW_MIN_WIDTH);
    expect(clampPreviewWidth(5000, 1600)).toBe(1120);
    expect(clampPreviewWidth(700, 1600)).toBe(700);
  });

  it("persists the dock and brings it back as it was", () => {
    const game = openPreview({ kind: "url", url: "http://localhost:5173/" })!;
    state().updateTab(game, { url: "http://localhost:5173/level/2", title: "Nível 2" });
    const model = openPreview(
      { kind: "file", path: "C:\\g\\chest.obj" },
      { requestedBy: "Diretor", pinnedFromBot: true },
    )!;
    state().setWidth(640);

    state().setFollow(false);

    expect(saved()).toEqual({
      open: true,
      follow: false,
      // No window here: only the minimum applies.
      width: 640,
      activeTabId: model,
      tabs: [
        {
          id: game,
          source: { kind: "url", url: "http://localhost:5173/" },
          title: "Nível 2",
          url: "http://localhost:5173/level/2",
        },
        {
          id: model,
          source: { kind: "file", path: "C:\\g\\chest.obj" },
          title: "chest.obj",
          requestedBy: "Diretor",
          pinnedFromBot: true,
        },
      ],
    });

    // A new run: the store starts over from what was saved.
    const snapshot = storage.get(PREVIEW_STORAGE_KEY)!;
    usePreviewStore.setState({ open: false, tabs: [], activeTabId: null });
    storage.set(PREVIEW_STORAGE_KEY, snapshot);
    resetPreviewStoreForTests();
    expect(state().open).toBe(true);
    expect(state().follow).toBe(false);
    expect(state().activeTabId).toBe(model);
    expect(state().tabs.map((tab) => [tab.id, tab.url, tab.revision])).toEqual([
      [game, "http://localhost:5173/level/2", 0],
      [model, undefined, 0],
    ]);
  });

  it("drops what it cannot trust in storage, tab by tab", () => {
    storage.set(
      PREVIEW_STORAGE_KEY,
      JSON.stringify({
        open: true,
        width: "wide",
        activeTabId: "gone",
        tabs: [
          { id: "ok", source: { kind: "file", path: "/tmp/a.png" }, title: "a.png" },
          { id: "bad-scheme", source: { kind: "url", url: "file:///etc/passwd" }, title: "x" },
          { id: "no-source", title: "y" },
          { id: "ok", source: { kind: "file", path: "/tmp/dup.png" }, title: "dup" },
          { id: "blank", source: { kind: "url", url: "" }, title: "", url: "javascript:1" },
          { id: "f1", source: { kind: "file", path: "/tmp/b.png" }, title: "b.png", followBot: "Diretor" },
          { id: "f2", source: { kind: "file", path: "/tmp/c.png" }, title: "c.png", followBot: "Diretor" },
          { id: "g1", source: { kind: "gallery" }, title: "" },
          { id: "g2", source: { kind: "gallery" }, title: "" },
        ],
      }),
    );
    resetPreviewStoreForTests();

    expect(state().width).toBe(PREVIEW_DEFAULT_WIDTH);
    expect(state().follow).toBe(true);
    expect(state().tabs.map((tab) => tab.id)).toEqual(["ok", "blank", "f1", "g1"]);
    expect(state().tabs[1].url).toBeUndefined();
    expect(state().activeTabId).toBe("ok");

    storage.set(PREVIEW_STORAGE_KEY, "{not json");
    resetPreviewStoreForTests();
    expect(state().tabs).toEqual([]);
    expect(state().open).toBe(false);
  });
});
