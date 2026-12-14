import { isThemePreference, type ThemePreference } from "../config/themes";

const SIDEBAR_COLLAPSED_KEY = "head-terminal.sidebar.collapsed";
const SIDEBAR_WIDTH_KEY = "head-terminal.sidebar.width";
const RUN_EVERYTHING_KEY = "head-terminal.run-everything";
const PROJECTS_ENABLED_KEY = "head-terminal.projects.enabled";
const PROJECTS_VIEW_KEY = "head-terminal.projects.view";
const PANE_HEADERS_KEY = "head-terminal.pane-headers.enabled";
const OPENAI_API_KEY_KEY = "head-terminal.openai-api-key";
const FONT_SIZE_KEY = "head-terminal.font-size";
const THEME_KEY = "head-terminal.theme";
const RENDERER_KEY = "head-terminal.renderer";
const COPY_ON_SELECT_KEY = "head-terminal.copy-on-select";
const OPTION_AS_META_KEY = "head-terminal.option-as-meta";
const CLAUDE_BYPASS_PERMISSIONS_KEY = "head-terminal.claude-bypass-permissions";
const RECENT_CWDS_KEY = "head-terminal.recent-cwds";
const LAST_AGENT_KEY = "head-terminal.last-agent";
const LAST_CLAUDE_ACCOUNT_KEY = "head-terminal.last-claude-account";
const LAST_OLLAMA_MODEL_KEY = "head-terminal.last-ollama-model";
const LAST_OLLAMA_THINK_OFF_KEY = "head-terminal.last-ollama-think-off";
const LAST_ORNITH_GGUF_KEY = "head-terminal.last-ornith-gguf";
const LAST_QWEN27_GGUF_KEY = "head-terminal.last-qwen27-gguf";
const LAST_WSL_DISTRO_KEY = "head-terminal.last-wsl-distro";
const MIGRATION_APPLIED_KEY = "head-terminal.migration.preferences.v1";
const HIBERNATE_AFTER_KEY = "head-terminal.hibernate-after-minutes";
const NOTIFY_ENABLED_KEY = "head-terminal.notify.enabled";
const NOTIFY_WAITING_KEY = "head-terminal.notify.waiting";
const NOTIFY_DONE_KEY = "head-terminal.notify.done";
const NOTIFY_ERRORS_KEY = "head-terminal.notify.errors";
const NOTIFY_SOUND_KEY = "head-terminal.notify.sound";
const NOTIFY_ATTENTION_KEY = "head-terminal.notify.attention";

const MIGRATABLE_KEYS = new Set([
  SIDEBAR_COLLAPSED_KEY,
  RUN_EVERYTHING_KEY,
  PANE_HEADERS_KEY,
  FONT_SIZE_KEY,
  THEME_KEY,
  RENDERER_KEY,
  COPY_ON_SELECT_KEY,
  RECENT_CWDS_KEY,
  LAST_AGENT_KEY,
  LAST_CLAUDE_ACCOUNT_KEY,
  LAST_OLLAMA_MODEL_KEY,
  LAST_OLLAMA_THINK_OFF_KEY,
  LAST_ORNITH_GGUF_KEY,
  LAST_QWEN27_GGUF_KEY,
  "head-terminal.claude-accounts",
  "head-terminal.claude-default-account-name",
]);

export type TerminalRenderer = "auto" | "webgl" | "dom";

// localStorage is absent in node test runs; treat it as empty there.
function storageGet(key: string): string | null {
  return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
}

function storageSet(key: string, value: string): void {
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(key, value);
  }
}

/** Applies the main-process migration snapshot before workspace hydration. */
export function applyMigratedPreferences(values: Record<string, string>): void {
  if (typeof localStorage === "undefined") return;
  if (localStorage.getItem(MIGRATION_APPLIED_KEY) === "1") return;
  if (Object.keys(values).length === 0) return;
  for (const [key, value] of Object.entries(values)) {
    if (
      MIGRATABLE_KEYS.has(key)
      && typeof value === "string"
      && localStorage.getItem(key) === null
    ) {
      localStorage.setItem(key, value);
    }
  }
  localStorage.setItem(MIGRATION_APPLIED_KEY, "1");
  // Ensure lazy preference readers observe the newly imported values.
  paneHeadersCache = null;
  fontSizeCache = null;
  copyOnSelectCache = null;
}

/** Settings sync brought these keys from the repo (null: the key went away). */
export function applySyncedPreferences(values: Record<string, string | null>): void {
  if (typeof localStorage === "undefined") return;
  for (const [key, value] of Object.entries(values)) {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  }
  paneHeadersCache = null;
  fontSizeCache = null;
  copyOnSelectCache = null;
  optionAsMetaCache = null;
}

export function loadSidebarCollapsed(): boolean {
  return storageGet(SIDEBAR_COLLAPSED_KEY) === "1";
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  storageSet(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
}

/** Same as `--sidebar-width` in tokens.css. */
export const SIDEBAR_WIDTH_DEFAULT = 256;
const SIDEBAR_WIDTH_MIN = SIDEBAR_WIDTH_DEFAULT;
const SIDEBAR_WIDTH_MAX = 520;

/**
 * Only ever wider than the default: the resource meter's rows are laid out
 * for it and overflow below (collapsing is the way to go narrow). Wider than
 * the max eats the terminals.
 */
export function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
}

export function loadSidebarWidth(): number {
  const raw = storageGet(SIDEBAR_WIDTH_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_WIDTH_DEFAULT;
}

export function saveSidebarWidth(width: number): void {
  storageSet(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
}

// Cached: read on every TerminalPane render otherwise.
let paneHeadersCache: boolean | null = null;

export function loadPaneHeadersEnabled(): boolean {
  paneHeadersCache ??= storageGet(PANE_HEADERS_KEY) !== "0";
  return paneHeadersCache;
}

export function savePaneHeadersEnabled(enabled: boolean): void {
  paneHeadersCache = enabled;
  storageSet(PANE_HEADERS_KEY, enabled ? "1" : "0");
}

export function loadRunEverything(): boolean {
  return storageGet(RUN_EVERYTHING_KEY) === "1";
}

export function saveRunEverything(enabled: boolean): void {
  storageSet(RUN_EVERYTHING_KEY, enabled ? "1" : "0");
}

/** Projects mode: sessions grouped in projects, one project on screen at a
 * time. Off by default — the app is then the flat list of sessions it was. */
export function loadProjectsEnabled(): boolean {
  return storageGet(PROJECTS_ENABLED_KEY) === "1";
}

export function saveProjectsEnabled(enabled: boolean): void {
  storageSet(PROJECTS_ENABLED_KEY, enabled ? "1" : "0");
}

/** How projects mode shows the projects: one at a time behind a switcher, or
 * all of them in the sidebar, each folding under its header. */
export type ProjectsView = "single" | "grouped";

export function loadProjectsView(): ProjectsView {
  return storageGet(PROJECTS_VIEW_KEY) === "grouped" ? "grouped" : "single";
}

export function saveProjectsView(view: ProjectsView): void {
  storageSet(PROJECTS_VIEW_KEY, view);
}

export function loadOpenAiApiKey(): string {
  return storageGet(OPENAI_API_KEY_KEY) ?? "";
}

export function saveOpenAiApiKey(apiKey: string): void {
  storageSet(OPENAI_API_KEY_KEY, apiKey.trim());
}

const FONT_MIN = 8;
const FONT_MAX = 24;

let fontSizeCache: number | null = null;

export function loadFontSize(): number {
  if (fontSizeCache !== null) {
    return fontSizeCache;
  }
  const raw = storageGet(FONT_SIZE_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  fontSizeCache = Number.isFinite(parsed)
    ? Math.min(FONT_MAX, Math.max(FONT_MIN, parsed))
    : 12;
  return fontSizeCache;
}

export function saveFontSize(size: number): void {
  fontSizeCache = Math.min(FONT_MAX, Math.max(FONT_MIN, size));
  storageSet(FONT_SIZE_KEY, String(fontSizeCache));
}

export function loadThemePreference(): ThemePreference {
  const raw = storageGet(THEME_KEY);
  return isThemePreference(raw) ? raw : "graphite";
}

export function saveThemePreference(preference: ThemePreference): void {
  storageSet(THEME_KEY, preference);
}

export function loadRendererPreference(): TerminalRenderer {
  const raw = storageGet(RENDERER_KEY);
  return raw === "webgl" || raw === "dom" ? raw : "auto";
}

export function saveRendererPreference(renderer: TerminalRenderer): void {
  storageSet(RENDERER_KEY, renderer);
}

let copyOnSelectCache: boolean | null = null;

export function loadCopyOnSelect(): boolean {
  copyOnSelectCache ??= storageGet(COPY_ON_SELECT_KEY) === "1";
  return copyOnSelectCache;
}

export function saveCopyOnSelect(enabled: boolean): void {
  copyOnSelectCache = enabled;
  storageSet(COPY_ON_SELECT_KEY, enabled ? "1" : "0");
}

let claudeBypassPermissionsCache: boolean | null = null;

/** Every Claude pane starts with `--permission-mode bypassPermissions`. Read
 * at spawn, so a change reaches open panes only when they restart. */
export function loadClaudeBypassPermissions(): boolean {
  claudeBypassPermissionsCache ??= storageGet(CLAUDE_BYPASS_PERMISSIONS_KEY) === "1";
  return claudeBypassPermissionsCache;
}

export function saveClaudeBypassPermissions(enabled: boolean): void {
  claudeBypassPermissionsCache = enabled;
  storageSet(CLAUDE_BYPASS_PERMISSIONS_KEY, enabled ? "1" : "0");
}

let optionAsMetaCache: boolean | null = null;

/**
 * macOS: ⌥ acts as Meta in the terminal instead of typing what the keyboard
 * layout puts on it — VS Code's `terminal.integrated.macOptionIsMeta`, off
 * by default like there.
 */
export function loadOptionAsMeta(): boolean {
  optionAsMetaCache ??= storageGet(OPTION_AS_META_KEY) === "1";
  return optionAsMetaCache;
}

export function saveOptionAsMeta(enabled: boolean): void {
  optionAsMetaCache = enabled;
  storageSet(OPTION_AS_META_KEY, enabled ? "1" : "0");
}

/** Minutes a session may sit unused before its terminals are put to sleep;
 * 0 never does. */
export const HIBERNATE_AFTER_OPTIONS = [0, 15, 30, 60, 120, 240] as const;
export const DEFAULT_HIBERNATE_AFTER_MINUTES = 30;

export function loadHibernateAfterMinutes(): number {
  const stored = storageGet(HIBERNATE_AFTER_KEY);
  const parsed = stored === null ? Number.NaN : Number(stored);
  return (HIBERNATE_AFTER_OPTIONS as readonly number[]).includes(parsed)
    ? parsed
    : DEFAULT_HIBERNATE_AFTER_MINUTES;
}

export function saveHibernateAfterMinutes(minutes: number): void {
  storageSet(HIBERNATE_AFTER_KEY, String(minutes));
}

export function loadRecentCwds(): string[] {
  try {
    const raw = storageGet(RECENT_CWDS_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

export function noteRecentCwd(cwd: string): void {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return;
  }
  const next = [trimmed, ...loadRecentCwds().filter((item) => item !== trimmed)].slice(
    0,
    8,
  );
  storageSet(RECENT_CWDS_KEY, JSON.stringify(next));
}

export function loadLastAgent(): string {
  return storageGet(LAST_AGENT_KEY) ?? "cursor";
}

export function saveLastAgent(agentId: string): void {
  storageSet(LAST_AGENT_KEY, agentId);
}

export function loadLastClaudeAccount(): string {
  return storageGet(LAST_CLAUDE_ACCOUNT_KEY) ?? "default";
}

export function saveLastClaudeAccount(accountId: string): void {
  storageSet(LAST_CLAUDE_ACCOUNT_KEY, accountId);
}

export function loadLastOllamaModel(): string {
  return storageGet(LAST_OLLAMA_MODEL_KEY) ?? "";
}

export function saveLastOllamaModel(model: string): void {
  storageSet(LAST_OLLAMA_MODEL_KEY, model.trim());
}

export function loadLastOllamaThinkOff(): boolean {
  return storageGet(LAST_OLLAMA_THINK_OFF_KEY) === "1";
}

export function saveLastOllamaThinkOff(thinkOff: boolean): void {
  storageSet(LAST_OLLAMA_THINK_OFF_KEY, thinkOff ? "1" : "0");
}

/** Where the last shell session opened: a WSL distribution, or "" for PowerShell. */
export function loadLastWslDistro(): string {
  return storageGet(LAST_WSL_DISTRO_KEY) ?? "";
}

export function saveLastWslDistro(distro: string): void {
  storageSet(LAST_WSL_DISTRO_KEY, distro);
}

export type LlamaAgentId = "ornith" | "qwen27";

function lastGgufKey(agentId: LlamaAgentId): string {
  return agentId === "ornith" ? LAST_ORNITH_GGUF_KEY : LAST_QWEN27_GGUF_KEY;
}

export function loadLastGgufPath(agentId: LlamaAgentId): string {
  return storageGet(lastGgufKey(agentId)) ?? "";
}

export function saveLastGgufPath(agentId: LlamaAgentId, path: string): void {
  storageSet(lastGgufKey(agentId), path.trim());
}

export type AttentionPreference = "off" | "once" | "until-focus";

/** What the app tells the user about terminals they are not looking at.
 * Everything on by default, the app icon asking once. */
export interface NotificationPreferences {
  /** The master switch: off silences everything below — no notification,
   * no app icon — and keeps each choice for when it comes back on. */
  enabled: boolean;
  /** A terminal needs them: an approval, a question, a confirmation. */
  waiting: boolean;
  /** A terminal finished its turn. */
  done: boolean;
  /** A terminal hit an error, or its agent crashed. */
  errors: boolean;
  sound: boolean;
  /** The Dock icon / taskbar button, when a terminal needs them or fails. */
  attention: AttentionPreference;
}

const ATTENTION_PREFERENCES: readonly AttentionPreference[] = ["off", "once", "until-focus"];

export function loadNotificationPreferences(): NotificationPreferences {
  const attention = storageGet(NOTIFY_ATTENTION_KEY);
  return {
    enabled: storageGet(NOTIFY_ENABLED_KEY) !== "0",
    waiting: storageGet(NOTIFY_WAITING_KEY) !== "0",
    done: storageGet(NOTIFY_DONE_KEY) !== "0",
    errors: storageGet(NOTIFY_ERRORS_KEY) !== "0",
    sound: storageGet(NOTIFY_SOUND_KEY) !== "0",
    attention: ATTENTION_PREFERENCES.includes(attention as AttentionPreference)
      ? (attention as AttentionPreference)
      : "once",
  };
}

export function saveNotificationPreferences(preferences: NotificationPreferences): void {
  storageSet(NOTIFY_ENABLED_KEY, preferences.enabled ? "1" : "0");
  storageSet(NOTIFY_WAITING_KEY, preferences.waiting ? "1" : "0");
  storageSet(NOTIFY_DONE_KEY, preferences.done ? "1" : "0");
  storageSet(NOTIFY_ERRORS_KEY, preferences.errors ? "1" : "0");
  storageSet(NOTIFY_SOUND_KEY, preferences.sound ? "1" : "0");
  storageSet(NOTIFY_ATTENTION_KEY, preferences.attention);
}
