// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real xterm needs a canvas; only the link handler the factory hands
// the web-links addon matters here.
const captured = vi.hoisted(() => ({
  handler: null as ((event: MouseEvent, uri: string) => void) | null,
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onSelectionChange() {}
  },
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, uri: string) => void) {
      captured.handler = handler;
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));

import { resetPreviewStoreForTests, usePreviewStore } from "./preview-store";
import { createConfiguredTerminal } from "./terminal-factory";

describe("links clicked in a terminal", () => {
  let openExternal: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    resetPreviewStoreForTests();
    openExternal = vi.fn(async () => undefined);
    (window as unknown as { headTerminal: unknown }).headTerminal = {
      preview: { openExternal },
      diagnostics: { appendEvent: () => undefined, appendCheckpoint: () => undefined },
    };
    captured.handler = null;
    createConfiguredTerminal();
  });

  afterEach(() => {
    delete (window as unknown as { headTerminal?: unknown }).headTerminal;
    vi.unstubAllGlobals();
  });

  it("opens a dev server's URL in the viewer dock", () => {
    captured.handler!(new MouseEvent("click"), "http://localhost:5173/");

    expect(usePreviewStore.getState().open).toBe(true);
    expect(usePreviewStore.getState().tabs).toEqual([
      expect.objectContaining({ source: { kind: "url", url: "http://localhost:5173/" } }),
    ]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("sends any other link to the system browser", () => {
    captured.handler!(new MouseEvent("click"), "https://github.com/mrdoob/three.js");

    expect(openExternal).toHaveBeenCalledWith("https://github.com/mrdoob/three.js");
    expect(usePreviewStore.getState().tabs).toEqual([]);
  });
});
