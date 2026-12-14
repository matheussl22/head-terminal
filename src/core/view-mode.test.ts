import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isTerminalsViewShown,
  loadViewMode,
  showTerminalsView,
  toggleViewMode,
  useViewModeStore,
  VIEW_MODE_STORAGE_KEY,
} from "./view-mode";

const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  useViewModeStore.setState({ mode: "terminals" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("view mode", () => {
  it("opens on the terminals unless Bots was the last view", () => {
    expect(loadViewMode()).toBe("terminals");
    storage.set(VIEW_MODE_STORAGE_KEY, "bots");
    expect(loadViewMode()).toBe("bots");
    storage.set(VIEW_MODE_STORAGE_KEY, "garbage");
    expect(loadViewMode()).toBe("terminals");
  });

  it("toggles, remembers the choice and comes back on request", () => {
    toggleViewMode();
    expect(useViewModeStore.getState().mode).toBe("bots");
    expect(isTerminalsViewShown()).toBe(false);
    expect(storage.get(VIEW_MODE_STORAGE_KEY)).toBe("bots");

    showTerminalsView();
    expect(isTerminalsViewShown()).toBe(true);
    expect(storage.get(VIEW_MODE_STORAGE_KEY)).toBe("terminals");
  });

  it("survives a storage that throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(loadViewMode()).toBe("terminals");
    expect(() => toggleViewMode()).not.toThrow();
    expect(useViewModeStore.getState().mode).toBe("bots");
  });
});
