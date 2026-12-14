import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const themeManager = vi.hoisted(() => ({ setThemePreference: vi.fn() }));
vi.mock("./theme-manager", () => themeManager);
vi.mock("./pane-fit-registry", () => ({ fitPanes: vi.fn() }));
vi.mock("./terminal-registry", () => ({ forEachTerminal: vi.fn() }));

import { applyAppSettings, collectAppSettings } from "./settings-sync";

let store: Map<string, string>;
const getStartupContext = vi.fn();
const setLanguage = vi.fn();

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.stubGlobal("document", { documentElement: {} });
  getStartupContext.mockResolvedValue({ languagePreference: "pt-BR" });
  setLanguage.mockResolvedValue("en");
  vi.stubGlobal("window", { headTerminal: { app: { getStartupContext, setLanguage } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("collectAppSettings", () => {
  it("takes the settings, never this machine's state or the OpenAI key", async () => {
    store.set("head-terminal.theme", "nord");
    store.set("head-terminal.font-size", "13");
    store.set("head-terminal.claude-accounts", "[]");
    store.set("head-terminal.workspace.v1", "{}");
    store.set("head-terminal.recent-cwds", "[]");
    store.set("head-terminal.sidebar.width", "300");
    store.set("head-terminal.last-agent", "claude");
    store.set("head-terminal.openai-api-key", "sk-x");

    expect(await collectAppSettings()).toEqual({
      version: 1,
      localStorage: {
        "head-terminal.theme": "nord",
        "head-terminal.font-size": "13",
        "head-terminal.claude-accounts": "[]",
      },
      language: "pt-BR",
    });
  });
});

describe("applyAppSettings", () => {
  it("writes what changed, drops what went away and puts the theme on screen", async () => {
    store.set("head-terminal.theme", "graphite");
    store.set("head-terminal.copy-on-select", "1");
    store.set("head-terminal.recent-cwds", '["/x"]');

    await applyAppSettings({ version: 1, localStorage: { "head-terminal.theme": "nord" } });

    expect(store.get("head-terminal.theme")).toBe("nord");
    expect(store.has("head-terminal.copy-on-select")).toBe(false);
    expect(store.get("head-terminal.recent-cwds")).toBe('["/x"]');
    expect(themeManager.setThemePreference).toHaveBeenCalledWith("nord");
  });

  it("keeps the Claude profiles of both machines, the repo's name winning", async () => {
    store.set(
      "head-terminal.claude-accounts",
      JSON.stringify([
        { id: "work", name: "Work", configDir: "/a" },
        { id: "mine", name: "Mine here", configDir: "/a" },
      ]),
    );

    await applyAppSettings({
      version: 1,
      localStorage: {
        "head-terminal.claude-accounts": JSON.stringify([
          { id: "mine", name: "Mine", configDir: "/b" },
          { id: "other", name: "Other", configDir: "/b" },
        ]),
      },
    });

    expect(JSON.parse(store.get("head-terminal.claude-accounts")!)).toEqual([
      { id: "work", name: "Work", configDir: "/a" },
      { id: "mine", name: "Mine", configDir: "/b" },
      { id: "other", name: "Other", configDir: "/b" },
    ]);
  });

  it("switches the language only when it differs", async () => {
    await applyAppSettings({ version: 1, localStorage: {}, language: "pt-BR" });
    expect(setLanguage).not.toHaveBeenCalled();

    await applyAppSettings({ version: 1, localStorage: {}, language: "en" });
    expect(setLanguage).toHaveBeenCalledWith("en");
  });
});
