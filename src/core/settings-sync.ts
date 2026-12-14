import { setLocale } from "../i18n";
import { isLanguagePreference } from "../i18n/locale";
import type {
  AppSettingsSnapshot,
  SettingsSyncConnectInput,
  SettingsSyncConnectResult,
  SettingsSyncRunResult,
} from "../types/settings-sync";
import { useSessionStore } from "./session-manager";
import { fitPanes } from "./pane-fit-registry";
import { forEachTerminal } from "./terminal-registry";
import { setThemePreference } from "./theme-manager";
import {
  applySyncedPreferences,
  loadFontSize,
  loadOptionAsMeta,
  loadProjectsEnabled,
  loadProjectsView,
  loadThemePreference,
} from "./ui-preferences";
import { logError } from "./logger";

/**
 * Head Terminal's side of settings sync: which of its settings travel, and
 * putting them to work when they arrive. Only what Settings sets — never the
 * open sessions, recent folders, the last picks of a dialog or the sidebar's
 * width, which belong to this machine, and never the OpenAI key, which
 * safeStorage encrypts for this machine alone.
 */
export const SYNCED_APP_SETTINGS: readonly string[] = [
  "head-terminal.theme",
  "head-terminal.font-size",
  "head-terminal.renderer",
  "head-terminal.copy-on-select",
  "head-terminal.option-as-meta",
  "head-terminal.pane-headers.enabled",
  "head-terminal.projects.enabled",
  "head-terminal.projects.view",
  "head-terminal.hibernate-after-minutes",
  "head-terminal.notify.enabled",
  "head-terminal.notify.waiting",
  "head-terminal.notify.done",
  "head-terminal.notify.errors",
  "head-terminal.notify.sound",
  "head-terminal.notify.attention",
  "head-terminal.run-everything",
  "head-terminal.claude-accounts",
  "head-terminal.claude-default-account-name",
];

const PROFILES_KEY = "head-terminal.claude-accounts";

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export async function collectAppSettings(): Promise<AppSettingsSnapshot> {
  const values: Record<string, string> = {};
  for (const key of SYNCED_APP_SETTINGS) {
    const value = storageGet(key);
    if (value !== null) values[key] = value;
  }
  let language: string | undefined;
  try {
    language = (await window.headTerminal.app.getStartupContext()).languagePreference;
  } catch (error) {
    logError("settings_sync.language_read_failed", error);
  }
  return { version: 1, localStorage: values, ...(language ? { language } : {}) };
}

/**
 * Profiles are kept by id from both sides: one created on the other machine
 * shows up here, and one created here is not dropped because the other
 * machine's list was written later. The repo's name wins for a shared id.
 */
function mergeProfiles(local: string | null, incoming: string | null): string | null {
  const parse = (text: string | null): Array<{ id: string }> => {
    try {
      const parsed = JSON.parse(text ?? "[]") as unknown;
      return Array.isArray(parsed)
        ? parsed.filter(
            (item): item is { id: string } =>
              typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string",
          )
        : [];
    } catch {
      return [];
    }
  };
  const merged = new Map<string, { id: string }>();
  for (const profile of parse(local)) merged.set(profile.id, profile);
  for (const profile of parse(incoming)) merged.set(profile.id, { ...merged.get(profile.id), ...profile });
  if (merged.size === 0) {
    return incoming;
  }
  return JSON.stringify([...merged.values()]);
}

/** Writes what the repo changed and applies it to what is on screen. */
export async function applyAppSettings(snapshot: AppSettingsSnapshot): Promise<void> {
  const changes: Record<string, string | null> = {};
  for (const key of SYNCED_APP_SETTINGS) {
    const local = storageGet(key);
    let incoming: string | null = snapshot.localStorage[key] ?? null;
    if (key === PROFILES_KEY) {
      incoming = mergeProfiles(local, incoming);
    }
    if (incoming !== local) {
      changes[key] = incoming;
    }
  }
  if (Object.keys(changes).length > 0) {
    applySyncedPreferences(changes);
    if ("head-terminal.theme" in changes) {
      setThemePreference(loadThemePreference());
    }
    if ("head-terminal.font-size" in changes) {
      const size = loadFontSize();
      forEachTerminal((_paneId, handle) => {
        handle.terminal.options.fontSize = size;
      });
      fitPanes(useSessionStore.getState().getTargetPaneIds());
    }
    if ("head-terminal.option-as-meta" in changes) {
      const enabled = loadOptionAsMeta();
      forEachTerminal((_paneId, handle) => {
        handle.terminal.options.macOptionIsMeta = enabled;
      });
    }
    if ("head-terminal.projects.enabled" in changes || "head-terminal.projects.view" in changes) {
      const store = useSessionStore.getState();
      store.setProjectsView(loadProjectsView());
      store.setProjectsEnabled(loadProjectsEnabled());
    }
  }
  if (snapshot.language && isLanguagePreference(snapshot.language)) {
    try {
      const context = await window.headTerminal.app.getStartupContext();
      if (context.languagePreference !== snapshot.language) {
        const next = await window.headTerminal.app.setLanguage(snapshot.language);
        setLocale(next);
        document.documentElement.lang = next;
      }
    } catch (error) {
      logError("settings_sync.language_apply_failed", error);
    }
  }
}

/** One sync: this machine's settings out, the repo's in. */
export async function syncSettingsNow(): Promise<SettingsSyncRunResult> {
  const result = await window.headTerminal.settingsSync.sync(await collectAppSettings());
  if (result.appSettings) {
    await applyAppSettings(result.appSettings);
  }
  return result;
}

export async function connectSettingsSync(input: SettingsSyncConnectInput): Promise<SettingsSyncConnectResult> {
  const result = await window.headTerminal.settingsSync.connect(input, await collectAppSettings());
  if (result.appSettings) {
    await applyAppSettings(result.appSettings);
  }
  return result;
}
