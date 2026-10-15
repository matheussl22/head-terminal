/**
 * Settings sync: Head Terminal's settings and the Claude Code settings of
 * ~/.claude and every profile, kept in a git repo the user owns. Settings
 * only — conversations, history, sessions, caches and logins never sync.
 * Main runs git; the renderer owns the schedule and the settings that live
 * in localStorage.
 */

/** Minutes between syncs; 0 syncs only at launch and on demand. */
export const SETTINGS_SYNC_INTERVALS = [0, 5, 15, 30, 60] as const;
export const DEFAULT_SETTINGS_SYNC_INTERVAL = 15;

export interface SettingsSyncConfig {
  repoUrl: string;
  branch: string;
  intervalMinutes: number;
}

export interface SettingsSyncResult {
  /** Files this machine sent. */
  sent: number;
  /** Files that came from the repo. */
  received: number;
  /** Files both sides changed; the losing copy is in ~/.head-terminal/sync-conflicts. */
  conflicts: number;
  /** Files left out for being too big for a git host (home-relative). */
  skipped: string[];
}

export interface SettingsSyncStatus {
  /** Null until a repo is connected. */
  config: SettingsSyncConfig | null;
  running: boolean;
  /** When the last sync finished without an error (ms since epoch). */
  lastSyncAt: number | null;
  lastError: string | null;
  lastResult: SettingsSyncResult | null;
  /** Home-relative Claude config dirs whose settings sync (~/.claude and each
   * profile), and the folders their skills link to elsewhere. */
  roots: string[];
}

/** What connecting would do, shown before anything is sent. */
export interface SettingsSyncPreview {
  /** Files that would go to the repo, and their size in bytes. */
  files: number;
  bytes: number;
  roots: string[];
  /** The repo already has settings on that branch: someone has to win. */
  remoteHasSettings: boolean;
}

/** Whose copy wins where both the repo and this machine already have settings. */
export type SettingsSyncWinner = "repo" | "local";

export interface SettingsSyncConnectInput {
  repoUrl: string;
  branch: string;
  intervalMinutes: number;
  /** Required once the repo turns out to have settings of its own. */
  winner?: SettingsSyncWinner;
}

export interface SettingsSyncConnectResult {
  /** The repo already has settings: ask whose win, then connect again. */
  needsWinner: boolean;
  status: SettingsSyncStatus;
  appSettings?: AppSettingsSnapshot;
}

/** Head Terminal's own settings, as they travel in the repo. */
export interface AppSettingsSnapshot {
  version: 1;
  /** Every synced `head-terminal.*` localStorage key. */
  localStorage: Record<string, string>;
  /** The language preference, which main keeps. */
  language?: string;
}

export interface SettingsSyncRunResult {
  status: SettingsSyncStatus;
  /** The repo changed Head Terminal's settings: the renderer applies them. */
  appSettings?: AppSettingsSnapshot;
}
