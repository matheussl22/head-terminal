import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import path from "node:path";

import { msg } from "../../src/i18n";
import {
  SETTINGS_SYNC_INTERVALS,
  type AppSettingsSnapshot,
  type SettingsSyncConfig,
  type SettingsSyncConnectInput,
  type SettingsSyncConnectResult,
  type SettingsSyncPreview,
  type SettingsSyncResult,
  type SettingsSyncRunResult,
  type SettingsSyncStatus,
  type SettingsSyncWinner,
} from "../../src/types/settings-sync";
import { runCommand, type CommandFailure } from "./command-runner";
import { mergeJsonLines, mergeJsonText, type MergeSide } from "./settings-sync-merge";

/**
 * Settings sync: Head Terminal's settings and the Claude Code settings of
 * ~/.claude and every profile. Settings only — conversations, history,
 * sessions, caches and logins never leave the machine.
 *
 * The git work tree is the home directory itself and the git dir sits apart
 * (the dotfiles layout), so nothing is copied around: git's own index notices
 * what changed. Every command names the synced paths as pathspecs, so nothing
 * else under home is ever staged, and a commit from the repo that would write
 * anywhere else is refused.
 *
 * A cycle commits what changed here, fetches, and moves the live files only by
 * fast-forwarding to a fully resolved commit: when both sides changed, the
 * merge is computed out of tree (merge-tree, a scratch index, commit-tree), so
 * no conflict marker ever lands in a settings.json a running Claude reads.
 */

const PROFILES_DIR = ".head-terminal/claude-profiles";
const APP_SETTINGS_FILE = ".head-terminal/app-settings.json";
const ROOTS_FILE = ".head-terminal/sync-roots.json";
/** The /config preferences of each .claude.json, exported (see PREFERENCE_KEYS). */
const PREFERENCES_DIR = ".head-terminal/claude-preferences";
const HOME_PREFERENCES = "claude-home.json";
const GIT_DIR = ".head-terminal/sync/repo.git";
const CONFLICTS_DIR = ".head-terminal/sync-conflicts";
const CONFIG_FILE = "settings-sync.json";

/** Inside ~/.claude and every profile: the files that are settings. */
export const CLAUDE_SETTINGS_FILES: readonly string[] = [
  "settings.json",
  "CLAUDE.md",
  "keybindings.json",
  "claude-hud.json",
];
/** ...and the folders. */
export const CLAUDE_SETTINGS_DIRS: readonly string[] = [
  "commands",
  "agents",
  "skills",
  "output-styles",
  "rules",
  "hooks",
];
/** The plugin list; the marketplace clones and caches are fetched again from it. */
const CLAUDE_PLUGIN_FILES: readonly string[] = [
  "plugins/installed_plugins.json",
  "plugins/known_marketplaces.json",
];

const EXCLUDED: readonly string[] = [
  "**/.DS_Store",
  "**/*.tmp.*",
  "**/*.lock",
  "**/.lock",
  "**/node_modules/",
  // Claude Code keeps these per account and fills them from claude.ai.
  "**/skills/synced/",
];

/**
 * .claude.json is mostly per-account state — the login, per-project history,
 * caches. These keys are the /config preferences in it, plus the user's MCP
 * servers; only they travel.
 */
const PREFERENCE_KEYS = new Set([
  "autoCompactEnabled",
  "autoConnectIde",
  "autoInstallIdeExtension",
  "autoUpdates",
  "copyFullResponse",
  "copyOnSelect",
  "diffSidebarOpen",
  "diffTool",
  "editorMode",
  "fileCheckpointingEnabled",
  "messageIdleNotifThresholdMs",
  "preferredNotifChannel",
  "respectGitignore",
  "showSpinnerTree",
  "showTurnDuration",
  "terminalProgressBarEnabled",
  "todoFeatureEnabled",
  "voiceLangHintLastLanguage",
  "workflowSizeGuideline",
  "fotwUpsellFulfilled",
  "hasIdeOnboardingBeenShown",
  "hasOpenedAgentsView",
  "hasUsedBackgroundTask",
  "hasUsedRemoteControl",
  "hasVisitedPasses",
  "mcpServers",
]);
const PREFERENCE_PATTERNS = [/^unpin\w+LaunchEffort$/, /^hasShown\w+Notice$/];

/** A git host refuses a file over 100 MB. */
const MAX_FILE_BYTES = 95 * 1024 * 1024;
const LOCAL_TIMEOUT_MS = 2 * 60_000;
const NETWORK_TIMEOUT_MS = 2 * 60_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const CONFLICT_BACKUP_DAYS = 14;
/** A .claude.json written this recently belongs to a running session: wait. */
const BUSY_MS = 60_000;

/** A skill linked from elsewhere takes the sync along, but never into these. */
const PRIVATE_HOME_ENTRIES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config",
  ".local",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".gitconfig",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".head-terminal",
]);

class SyncError extends Error {
  constructor(
    message: string,
    readonly kind: "git" | "rejected" | "busy" | "user" = "user",
  ) {
    super(message);
  }
}

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

interface StageEntry {
  mode: string;
  oid: string;
}

interface Resolution {
  file: string;
  /** Absent: the path goes away. */
  entry?: StageEntry;
  /** This machine's copy loses (some of) its changes: keep it aside. */
  backup: boolean;
}

interface CycleOutcome {
  needsWinner: boolean;
  result: SettingsSyncResult;
  appSettings?: AppSettingsSnapshot;
}

interface Persisted {
  version: 1;
  config: SettingsSyncConfig | null;
  lastSyncAt: number | null;
  lastError: string | null;
  lastResult: SettingsSyncResult | null;
  skippedLarge: string[];
  /** Preference files from the repo still waiting to reach their .claude.json. */
  pendingImports: string[];
}

export interface SettingsSyncServiceOptions {
  /** The work tree: everything synced is home-relative. */
  home: string;
  /** Where the connection itself is kept; it never syncs. */
  userDataPath: string;
  hostname?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Tests lower it. */
  maxFileBytes?: number;
  /** Tests lower it. */
  busyMs?: number;
}

const split0 = (text: string) => text.split("\0").filter((item) => item.length > 0);

function isInside(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => file === root || file.startsWith(`${root}/`));
}

/** Whether a home-relative path is something settings sync carries. */
export function isSyncedPath(file: string, extraRoots: readonly string[] = []): boolean {
  if (file === APP_SETTINGS_FILE || file === ROOTS_FILE) {
    return true;
  }
  if (file.startsWith(`${PREFERENCES_DIR}/`)) {
    return /^[\w.-]+\.json$/.test(file.slice(PREFERENCES_DIR.length + 1));
  }
  const match = /^(\.claude|\.head-terminal\/claude-profiles\/[^/]+)\/(.+)$/.exec(file);
  if (match) {
    const rest = match[2];
    if (CLAUDE_SETTINGS_FILES.includes(rest) || CLAUDE_PLUGIN_FILES.includes(rest)) {
      return true;
    }
    // A profile's link to the shared plugins folder, as profile-sync makes it.
    if (rest === "plugins") {
      return match[1] !== ".claude";
    }
    if (CLAUDE_SETTINGS_DIRS.includes(rest.split("/")[0])) {
      return !/^skills\/synced(\/|$)/.test(rest);
    }
  }
  return isInside(file, extraRoots);
}

export function isSafeExtraRoot(rel: string): boolean {
  if (rel.length === 0 || rel.length > 512 || /[\\\0\n\r]/.test(rel) || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split("/");
  if (parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  return parts[0].startsWith(".") && !PRIVATE_HOME_ENTRIES.has(parts[0]);
}

function parseExtraRoots(text: string | null): string[] {
  if (!text) {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as { extraRoots?: unknown };
    return Array.isArray(parsed.extraRoots)
      ? parsed.extraRoots.filter((item): item is string => typeof item === "string" && isSafeExtraRoot(item))
      : [];
  } catch {
    return [];
  }
}

function isPreferenceKey(key: string): boolean {
  return PREFERENCE_KEYS.has(key) || PREFERENCE_PATTERNS.some((pattern) => pattern.test(key));
}

function parseRecord(text: string | null): Record<string, unknown> | null {
  if (text === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** ~/.claude keeps its .claude.json in home; a profile keeps it inside. */
function claudeJsonOf(configDir: string): string {
  return configDir === ".claude" ? ".claude.json" : `${configDir}/.claude.json`;
}

function preferencesFileOf(configDir: string): string {
  return `${PREFERENCES_DIR}/${configDir === ".claude" ? HOME_PREFERENCES : `${path.posix.basename(configDir)}.json`}`;
}

function configDirOfPreferences(file: string): string | null {
  const name = path.posix.basename(file);
  if (name === HOME_PREFERENCES) {
    return ".claude";
  }
  const id = name.replace(/\.json$/, "");
  return /^[\w.-]+$/.test(id) && id !== "." && id !== ".." ? `${PROFILES_DIR}/${id}` : null;
}

export function validateSettingsSyncConfig(input: SettingsSyncConnectInput): SettingsSyncConfig {
  const repoUrl = typeof input.repoUrl === "string" ? input.repoUrl.trim() : "";
  // A leading dash would read as an option; ext:: runs a command.
  if (
    repoUrl.length === 0 ||
    repoUrl.length > 2048 ||
    repoUrl.startsWith("-") ||
    /^ext::/i.test(repoUrl) ||
    /[\s\0]/.test(repoUrl)
  ) {
    throw new SyncError(msg.main.settingsSync.invalidUrl);
  }
  const branch = typeof input.branch === "string" ? input.branch.trim() : "";
  if (
    !/^[A-Za-z0-9._/-]{1,100}$/.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//")
  ) {
    throw new SyncError(msg.main.settingsSync.invalidBranch);
  }
  if (!(SETTINGS_SYNC_INTERVALS as readonly number[]).includes(input.intervalMinutes)) {
    throw new SyncError(msg.main.settingsSync.invalidInterval);
  }
  return { repoUrl, branch, intervalMinutes: input.intervalMinutes };
}

function parseAppSettings(text: string | null): AppSettingsSnapshot | null {
  const parsed = parseRecord(text) as Partial<AppSettingsSnapshot> | null;
  if (!parsed || parsed.version !== 1 || typeof parsed.localStorage !== "object" || parsed.localStorage === null) {
    return null;
  }
  const localStorage: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.localStorage)) {
    if (key.startsWith("head-terminal.") && typeof value === "string") {
      localStorage[key] = value;
    }
  }
  return {
    version: 1,
    localStorage,
    ...(typeof parsed.language === "string" ? { language: parsed.language } : {}),
  };
}

function serializeAppSettings(snapshot: AppSettingsSnapshot): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(snapshot.localStorage).sort()) {
    sorted[key] = snapshot.localStorage[key];
  }
  return `${JSON.stringify(
    { version: 1, localStorage: sorted, ...(snapshot.language ? { language: snapshot.language } : {}) },
    null,
    2,
  )}\n`;
}

/** gitignore's special characters, so a file name matches only itself. */
function excludeLiteral(file: string): string {
  return `/${file.replace(/[\\*?[\]!#]/g, (char) => `\\${char}`)}`;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

async function lexists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(file: string, text: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, text, mode === undefined ? undefined : { mode });
  await rename(temp, file);
}

export class SettingsSyncService {
  private readonly home: string;
  private readonly gitDir: string;
  private readonly configFile: string;
  private readonly hostname: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly maxFileBytes: number;
  private readonly busyMs: number;

  private config: SettingsSyncConfig | null = null;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private lastResult: SettingsSyncResult | null = null;
  private skippedLarge = new Set<string>();
  private pendingImports = new Set<string>();
  private roots: string[] = [".claude"];
  private extraRoots: string[] = [];
  private running = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(status: SettingsSyncStatus) => void>();

  constructor(options: SettingsSyncServiceOptions) {
    this.home = options.home;
    this.gitDir = path.join(options.home, GIT_DIR);
    this.configFile = path.join(options.userDataPath, CONFIG_FILE);
    this.hostname = (options.hostname ?? osHostname()).replace(/[^\w.-]+/g, "-").slice(0, 64) || "machine";
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
    this.busyMs = options.busyMs ?? BUSY_MS;
  }

  async init(): Promise<void> {
    const saved = parseRecord(await readText(this.configFile)) as Partial<Persisted> | null;
    if (!saved) {
      return;
    }
    try {
      if (saved.config) {
        this.config = validateSettingsSyncConfig(saved.config);
      }
    } catch {
      // A broken file is a disconnected sync, not a crash at startup.
    }
    this.lastSyncAt = typeof saved.lastSyncAt === "number" ? saved.lastSyncAt : null;
    this.lastError = typeof saved.lastError === "string" ? saved.lastError : null;
    this.lastResult = saved.lastResult ?? null;
    this.skippedLarge = new Set(
      Array.isArray(saved.skippedLarge) ? saved.skippedLarge.filter((item) => typeof item === "string") : [],
    );
    this.pendingImports = new Set(
      Array.isArray(saved.pendingImports)
        ? saved.pendingImports.filter((item) => typeof item === "string" && configDirOfPreferences(item) !== null)
        : [],
    );
  }

  status(): SettingsSyncStatus {
    return {
      config: this.config,
      running: this.running,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      lastResult: this.lastResult,
      roots: [...this.roots],
    };
  }

  onStatus(listener: (status: SettingsSyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** What connecting would send, and whether the repo already has settings. */
  async preview(input: SettingsSyncConnectInput): Promise<SettingsSyncPreview> {
    const config = validateSettingsSyncConfig(input);
    return this.exclusive(async () => {
      await this.ensureRepo(config);
      const configDirs = await this.configDirs();
      await this.exportPreferences(configDirs);
      await this.refreshRoots(configDirs);
      await this.writeExclude();
      const remoteHasSettings = await this.remoteHasBranch(config.branch);
      const pathspecs = await this.pathspecs(configDirs);
      const files = new Set<string>();
      if (pathspecs.length > 0) {
        for (const args of [
          ["ls-files", "-z", "--", ...pathspecs],
          ["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspecs],
        ]) {
          for (const file of split0((await this.git(args)).stdout)) files.add(file);
        }
      }
      let bytes = 0;
      for (const file of files) {
        const stats = await lstat(path.join(this.home, file)).catch(() => null);
        if (stats && !stats.isDirectory()) bytes += stats.size;
      }
      return { files: files.size, bytes, roots: [...this.roots], remoteHasSettings };
    });
  }

  async connect(
    input: SettingsSyncConnectInput,
    appSettings: AppSettingsSnapshot | null,
  ): Promise<SettingsSyncConnectResult> {
    const config = validateSettingsSyncConfig(input);
    return this.exclusive(async () => {
      this.setRunning(true);
      try {
        const outcome = await this.cycle(config, appSettings, input.winner ?? null);
        if (outcome.needsWinner) {
          return { needsWinner: true, status: this.status() };
        }
        this.config = config;
        this.recordSuccess(outcome.result);
        await this.save();
        return {
          needsWinner: false,
          status: this.status(),
          ...(outcome.appSettings ? { appSettings: outcome.appSettings } : {}),
        };
      } finally {
        this.setRunning(false);
      }
    });
  }

  sync(appSettings: AppSettingsSnapshot | null): Promise<SettingsSyncRunResult> {
    return this.exclusive(async () => {
      const config = this.config;
      if (!config) {
        return { status: this.status() };
      }
      this.setRunning(true);
      try {
        const outcome = await this.cycle(config, appSettings, null);
        if (outcome.needsWinner) {
          throw new SyncError(msg.main.settingsSync.historyReplaced);
        }
        this.recordSuccess(outcome.result);
        await this.save();
        return {
          status: this.status(),
          ...(outcome.appSettings ? { appSettings: outcome.appSettings } : {}),
        };
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        await this.save();
        return { status: this.status() };
      } finally {
        this.setRunning(false);
      }
    });
  }

  async setIntervalMinutes(minutes: number): Promise<SettingsSyncStatus> {
    return this.exclusive(async () => {
      if (this.config) {
        this.config = validateSettingsSyncConfig({ ...this.config, intervalMinutes: minutes });
        await this.save();
        this.emit();
      }
      return this.status();
    });
  }

  /**
   * The repo a folder picked in Settings stands for: a clone's origin, or the
   * folder itself when it is a bare repo — what a push can go to.
   */
  async repoUrlFromFolder(folder: string): Promise<string> {
    const nul = this.platform === "win32" ? "NUL" : "/dev/null";
    const git = (args: string[]) =>
      runCommand(
        "git",
        // A repo's own config could start an fsmonitor or a hook: neither.
        ["-C", folder, "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${nul}`, ...args],
        { timeoutMs: LOCAL_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } },
      );
    let bare: string;
    try {
      bare = (await git(["rev-parse", "--is-bare-repository"])).stdout.trim();
    } catch {
      throw new SyncError(msg.main.settingsSync.notARepository);
    }
    if (bare === "true") {
      return path.resolve(folder);
    }
    const origin = await git(["remote", "get-url", "origin"]).then(
      (result) => result.stdout.trim(),
      () => "",
    );
    if (!origin) {
      throw new SyncError(msg.main.settingsSync.noOrigin);
    }
    return origin;
  }

  /** Stops syncing. The files stay, and so does the history for a later reconnect. */
  disconnect(): Promise<SettingsSyncStatus> {
    return this.exclusive(async () => {
      this.config = null;
      this.lastError = null;
      this.lastResult = null;
      this.lastSyncAt = null;
      await this.save();
      this.emit();
      return this.status();
    });
  }

  // --- the cycle ------------------------------------------------------------

  private async cycle(
    config: SettingsSyncConfig,
    appSettings: AppSettingsSnapshot | null,
    winner: SettingsSyncWinner | null,
    attempt = 0,
  ): Promise<CycleOutcome> {
    await this.ensureRepo(config);
    let written: string | null = null;
    if (appSettings) {
      written = serializeAppSettings(appSettings);
      if ((await readText(path.join(this.home, APP_SETTINGS_FILE))) !== written) {
        await writeAtomic(path.join(this.home, APP_SETTINGS_FILE), written);
      }
    }
    const configDirs = await this.configDirs();
    await this.importPreferences([...this.pendingImports]);
    await this.exportPreferences(configDirs);
    await this.refreshRoots(configDirs);
    await this.writeExclude();
    const skipped: string[] = [];
    const sent = await this.commitLocal(configDirs, skipped);
    const result: SettingsSyncResult = { sent, received: 0, conflicts: 0, skipped };

    const remoteExists = await this.fetch(config.branch);
    const head = await this.revParse("HEAD");
    if (!remoteExists) {
      if (head) {
        await this.push(config.branch);
      }
      return { needsWinner: false, result };
    }
    const remote = await this.revParse(`refs/remotes/origin/${config.branch}`);
    if (!remote || remote === head) {
      return { needsWinner: false, result };
    }

    try {
      if (!head || (await this.isAncestor(head, remote))) {
        await this.assertSynced(remote);
        await this.fastForward(remote, []);
      } else if (await this.isAncestor(remote, head)) {
        await this.push(config.branch);
        return { needsWinner: false, result };
      } else {
        const base = await this.mergeBase(head, remote);
        if (!base && !winner) {
          return { needsWinner: true, result };
        }
        await this.assertSynced(remote);
        const prefer: MergeSide = winner === "local" ? "ours" : "theirs";
        const merged = await this.mergeOutOfTree(head, remote, base !== null, prefer);
        result.conflicts = merged.resolutions.length;
        await this.fastForward(merged.commit, merged.resolutions);
        await this.push(config.branch);
      }
    } catch (error) {
      if (error instanceof SyncError && (error.kind === "rejected" || error.kind === "busy") && attempt < 2) {
        // Someone pushed meanwhile, or Claude wrote a setting this cycle was
        // about to replace: commit that and go around once more.
        const again = await this.cycle(config, appSettings, winner, attempt + 1);
        return { ...again, result: { ...again.result, sent: again.result.sent + sent } };
      }
      throw error;
    }

    const after = await this.revParse("HEAD");
    const changed = head && after && head !== after ? await this.changedPaths(head, after) : [];
    result.received = changed.length;
    await this.importPreferences(changed);
    let received: AppSettingsSnapshot | undefined;
    if (changed.includes(APP_SETTINGS_FILE)) {
      const text = await readText(path.join(this.home, APP_SETTINGS_FILE));
      if (text !== written) {
        received = parseAppSettings(text) ?? undefined;
      }
    }
    return { needsWinner: false, result, ...(received ? { appSettings: received } : {}) };
  }

  private async commitLocal(configDirs: readonly string[], skipped: string[]): Promise<number> {
    const pathspecs = await this.pathspecs(configDirs);
    if (pathspecs.length === 0) {
      return 0;
    }
    await this.git(["add", "-A", "--", ...pathspecs], { timeoutMs: TRANSFER_TIMEOUT_MS });
    const staged = split0(
      (await this.git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=AM"])).stdout,
    );
    const big: string[] = [];
    for (const file of staged) {
      const stats = await lstat(path.join(this.home, file)).catch(() => null);
      if (stats?.isFile() && stats.size > this.maxFileBytes) {
        big.push(file);
      }
    }
    if (big.length > 0) {
      const literal = big.map((file) => `:(literal)${file}`);
      await this.git(
        (await this.revParse("HEAD")) ? ["reset", "-q", "--", ...literal] : ["rm", "--cached", "-q", "--", ...literal],
      );
      for (const file of big) this.skippedLarge.add(file);
      skipped.push(...big);
      await this.writeExclude();
    }
    const changed = split0((await this.git(["diff", "--cached", "--name-only", "-z", "--no-renames"])).stdout);
    if (changed.length === 0) {
      return 0;
    }
    await this.git(["commit", "-q", "--no-verify", "-m", `sync: ${this.hostname}`], {
      timeoutMs: TRANSFER_TIMEOUT_MS,
    });
    return changed.length;
  }

  /**
   * Both sides moved: merge the two commits without touching the files,
   * settle every conflicted path, and return a commit that both are ancestors
   * of — what the live files then fast-forward to.
   */
  private async mergeOutOfTree(
    ours: string,
    theirs: string,
    related: boolean,
    prefer: MergeSide,
  ): Promise<{ commit: string; resolutions: Resolution[] }> {
    const args = ["merge-tree", "--write-tree", "-z", "-X", "no-renames"];
    if (!related) {
      args.push("--allow-unrelated-histories");
    }
    const { stdout, code } = await this.git([...args, ours, theirs], { okExitCodes: [1] });
    const tokens = stdout.split("\0");
    const tree = tokens[0];
    const stages = new Map<string, Partial<Record<1 | 2 | 3, StageEntry>>>();
    if (code === 1) {
      for (let index = 1; index < tokens.length && tokens[index] !== ""; index += 1) {
        const match = /^(\d{6}) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(tokens[index]);
        if (!match) continue;
        const entry = stages.get(match[4]) ?? {};
        entry[Number(match[3]) as 1 | 2 | 3] = { mode: match[1], oid: match[2] };
        stages.set(match[4], entry);
      }
    }
    const resolutions: Resolution[] = [];
    for (const [file, entry] of stages) {
      resolutions.push(await this.resolve(file, entry, prefer));
    }

    const index = path.join(this.gitDir, "sync-merge.index");
    const env = { GIT_INDEX_FILE: index };
    await rm(index, { force: true });
    try {
      await this.git(["read-tree", tree], { env });
      for (const resolution of resolutions) {
        await this.git(
          resolution.entry
            ? ["update-index", "--add", "--cacheinfo", resolution.entry.mode, resolution.entry.oid, resolution.file]
            : ["update-index", "--force-remove", "--", resolution.file],
          { env },
        );
      }
      const finalTree = (await this.git(["write-tree"], { env })).stdout.trim();
      const commit = (
        await this.git(["commit-tree", finalTree, "-p", ours, "-p", theirs, "-m", `sync: ${this.hostname} merged`])
      ).stdout.trim();
      return { commit, resolutions };
    } finally {
      await rm(index, { force: true });
    }
  }

  private async resolve(
    file: string,
    entry: Partial<Record<1 | 2 | 3, StageEntry>>,
    prefer: MergeSide,
  ): Promise<Resolution> {
    const base = entry[1];
    const ours = entry[2];
    const theirs = entry[3];
    // One side deleted what the other changed: the change outlives the deletion.
    if (!ours || !theirs) {
      const kept = ours ?? theirs;
      return kept ? { file, entry: kept, backup: false } : { file, backup: false };
    }
    const winner = prefer === "ours" ? ours : theirs;
    const backup = prefer === "theirs";
    const isLink = ours.mode === "120000" || theirs.mode === "120000";
    if (!isLink && (file.endsWith(".json") || file.endsWith(".jsonl"))) {
      const [baseText, oursText, theirsText] = await Promise.all([
        base ? this.blob(base.oid) : Promise.resolve(null),
        this.blob(ours.oid),
        this.blob(theirs.oid),
      ]);
      const merged = file.endsWith(".jsonl")
        ? mergeJsonLines(baseText, oursText, theirsText, prefer)
        : mergeJsonText(baseText, oursText, theirsText, prefer);
      if (merged !== null) {
        return { file, entry: { mode: winner.mode, oid: await this.writeBlob(merged) }, backup };
      }
    }
    return { file, entry: winner, backup };
  }

  /**
   * Moves the live files to `commit`, which has HEAD as an ancestor. What
   * this machine loses is copied aside first; the permissions a file had here
   * survive git rewriting it (git keeps only the executable bit).
   */
  private async fastForward(commit: string, resolutions: Resolution[]): Promise<void> {
    const head = await this.revParse("HEAD");
    const changing = head ? await this.changedPaths(head, commit) : [];
    const modes = new Map<string, number>();
    for (const file of changing) {
      const stats = await lstat(path.join(this.home, file)).catch(() => null);
      if (stats?.isFile()) modes.set(file, stats.mode & 0o777);
    }
    const losing = resolutions.filter((resolution) => resolution.backup);
    if (losing.length > 0) {
      await this.backUp(losing.map((resolution) => resolution.file));
    }
    try {
      await this.git(["merge", "--ff-only", "-q", "--no-verify", commit], { timeoutMs: TRANSFER_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof SyncError && /would be overwritten|not uptodate/i.test(error.message)) {
        throw new SyncError(msg.main.settingsSync.busy, "busy");
      }
      throw error;
    }
    for (const [file, mode] of modes) {
      const full = path.join(this.home, file);
      const stats = await lstat(full).catch(() => null);
      if (stats?.isFile() && (stats.mode & 0o777) !== mode) {
        await chmod(full, mode).catch(() => undefined);
      }
    }
  }

  private async backUp(files: string[]): Promise<void> {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const target = path.join(this.home, CONFLICTS_DIR, stamp);
    for (const file of files) {
      const source = path.join(this.home, file);
      const stats = await lstat(source).catch(() => null);
      if (!stats || stats.isDirectory()) continue;
      const destination = path.join(target, file);
      await mkdir(path.dirname(destination), { recursive: true });
      if (stats.isSymbolicLink()) {
        await symlink(await readlink(source), destination).catch(() => undefined);
      } else {
        await copyFile(source, destination);
      }
    }
    await this.pruneBackups();
  }

  private async pruneBackups(): Promise<void> {
    const root = path.join(this.home, CONFLICTS_DIR);
    const cutoff = this.now() - CONFLICT_BACKUP_DAYS * 24 * 60 * 60_000;
    const entries = await readdir(root).catch(() => [] as string[]);
    for (const entry of entries) {
      const stats = await stat(path.join(root, entry)).catch(() => null);
      if (stats && stats.mtimeMs < cutoff) {
        await rm(path.join(root, entry), { recursive: true, force: true });
      }
    }
  }

  /** A commit from the repo may only write settings. */
  private async assertSynced(commit: string): Promise<void> {
    const declared = parseExtraRoots(
      (await this.git(["show", `${commit}:${ROOTS_FILE}`], { okExitCodes: [128] })).stdout || null,
    );
    const extras = [...this.extraRoots, ...declared];
    const outside = split0((await this.git(["ls-tree", "-r", "-z", "--name-only", commit])).stdout).filter(
      (file) => !isSyncedPath(file, extras),
    );
    if (outside.length > 0) {
      throw new SyncError(msg.main.settingsSync.outsideRoots(outside.slice(0, 3).join(", ")));
    }
  }

  // --- what syncs -----------------------------------------------------------

  /** ~/.claude and every profile directory. */
  private async configDirs(): Promise<string[]> {
    const dirs = [".claude"];
    const entries = await readdir(path.join(this.home, PROFILES_DIR), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && /^[\w.-]+$/.test(entry.name) && !entry.name.startsWith(".")) {
        dirs.push(`${PROFILES_DIR}/${entry.name}`);
      }
    }
    return dirs;
  }

  /**
   * The settings that exist here, plus what git tracks and is gone here — so
   * a deleted skill is recorded as deleted. Paths go through a symlink never:
   * a profile's `plugins` link is synced as the link itself.
   */
  private async pathspecs(configDirs: readonly string[]): Promise<string[]> {
    const candidates = new Set<string>([APP_SETTINGS_FILE, ROOTS_FILE, PREFERENCES_DIR, ...this.extraRoots]);
    for (const dir of configDirs) {
      for (const name of [...CLAUDE_SETTINGS_FILES, ...CLAUDE_SETTINGS_DIRS]) {
        candidates.add(`${dir}/${name}`);
      }
      const plugins = await lstat(path.join(this.home, dir, "plugins")).catch(() => null);
      if (plugins?.isSymbolicLink()) {
        if (dir !== ".claude") candidates.add(`${dir}/plugins`);
      } else if (plugins?.isDirectory()) {
        for (const file of CLAUDE_PLUGIN_FILES) candidates.add(`${dir}/${file}`);
      }
    }
    const present: string[] = [];
    for (const candidate of candidates) {
      if (await lexists(path.join(this.home, candidate))) present.push(candidate);
    }
    const tracked = split0((await this.git(["ls-files", "-z"])).stdout);
    const gone = tracked.filter((file) => !isInside(file, present));
    return [...present, ...gone].map((file) => `:(literal)${file}`);
  }

  /**
   * A skill (or command, agent...) linked from outside the synced folders —
   * a skill from ~/.harnesses-shared — takes its target along. Recorded in
   * sync-roots.json so the other machines accept it; never removed
   * automatically, so two machines can't flip it back and forth.
   */
  private async refreshRoots(configDirs: readonly string[]): Promise<void> {
    const file = path.join(this.home, ROOTS_FILE);
    const recorded = parseExtraRoots(await readText(file));
    const found = new Set<string>(recorded);
    for (const dir of configDirs) {
      for (const folder of CLAUDE_SETTINGS_DIRS) {
        const rel = `${dir}/${folder}`;
        const entries = await readdir(path.join(this.home, rel), { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isSymbolicLink()) continue;
          const target = await this.linkTarget(`${rel}/${entry.name}`);
          if (target && !isSyncedPath(target) && isSafeExtraRoot(target)) {
            found.add(target);
          }
        }
      }
    }
    this.extraRoots = [...found].sort();
    const text = `${JSON.stringify({ version: 1, extraRoots: this.extraRoots }, null, 2)}\n`;
    if ((await readText(file)) !== text) {
      await writeAtomic(file, text);
    }
    this.roots = [...configDirs, ...this.extraRoots];
  }

  private async linkTarget(rel: string): Promise<string | null> {
    try {
      const link = path.join(this.home, rel);
      const absolute = path.resolve(path.dirname(link), await readlink(link));
      const relative = path.relative(this.home, absolute);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return null;
      }
      return relative.split(path.sep).join("/");
    } catch {
      return null;
    }
  }

  /**
   * The preferences in each .claude.json, into a file of their own that
   * syncs — except where the repo's preferences still wait to be applied:
   * exporting the live file there would send the old values back.
   */
  private async exportPreferences(configDirs: readonly string[]): Promise<void> {
    for (const dir of configDirs) {
      if (this.pendingImports.has(preferencesFileOf(dir))) continue;
      const live = parseRecord(await readText(path.join(this.home, claudeJsonOf(dir))));
      if (!live) continue;
      const picked: Record<string, unknown> = {};
      for (const key of Object.keys(live).filter(isPreferenceKey).sort()) {
        picked[key] = live[key];
      }
      const text = `${JSON.stringify(picked, null, 2)}\n`;
      const file = path.join(this.home, preferencesFileOf(dir));
      if ((await readText(file)) !== text) {
        await writeAtomic(file, text);
      }
    }
  }

  /**
   * Preferences the repo changed, back into the live .claude.json: those keys
   * set or removed, every other key — the login, the projects — untouched.
   * A session that wrote the file a moment ago would write its own copy over
   * ours, so that file waits for a quiet cycle (as profile-sync does).
   */
  private async importPreferences(changed: readonly string[]): Promise<void> {
    for (const file of changed) {
      if (!file.startsWith(`${PREFERENCES_DIR}/`)) continue;
      const dir = configDirOfPreferences(file);
      const wanted = parseRecord(await readText(path.join(this.home, file)));
      if (!dir || !wanted) {
        this.pendingImports.delete(file);
        continue;
      }
      const livePath = path.join(this.home, claudeJsonOf(dir));
      const written = await stat(livePath).catch(() => null);
      // File times are wall-clock, whatever clock the service was given.
      if (written && Date.now() - written.mtimeMs < this.busyMs) {
        this.pendingImports.add(file);
        continue;
      }
      this.pendingImports.delete(file);
      const liveText = await readText(livePath);
      const live = liveText === null ? {} : parseRecord(liveText);
      if (!live) continue;
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(live)) {
        if (!isPreferenceKey(key)) next[key] = value;
      }
      for (const [key, value] of Object.entries(wanted)) {
        if (isPreferenceKey(key)) next[key] = value;
      }
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (text !== liveText) {
        const mode = (await stat(livePath).catch(() => null))?.mode;
        await writeAtomic(livePath, text, mode === undefined ? 0o600 : mode & 0o777);
      }
    }
  }

  private async writeExclude(): Promise<void> {
    const lines = [
      "# Written by Head Terminal on every sync.",
      ...EXCLUDED,
      ...[...this.skippedLarge].sort().map(excludeLiteral),
    ];
    await writeAtomic(path.join(this.gitDir, "info", "exclude"), `${lines.join("\n")}\n`);
  }

  // --- git ------------------------------------------------------------------

  private async ensureRepo(config: SettingsSyncConfig): Promise<void> {
    if (!(await lexists(path.join(this.gitDir, "HEAD")))) {
      await mkdir(path.dirname(this.gitDir), { recursive: true });
      try {
        await runCommand("git", ["init", "-q", "--bare", `--initial-branch=${config.branch}`, this.gitDir], {
          timeoutMs: LOCAL_TIMEOUT_MS,
        });
      } catch (error) {
        const failure = error as CommandFailure;
        throw new SyncError(failure.stderr?.trim() || failure.message, "git");
      }
      await this.git(["config", "status.showUntrackedFiles", "no"]);
    }
    const current = await this.git(["remote", "get-url", "origin"], { okExitCodes: [2, 128] });
    if (current.code !== 0) {
      await this.git(["remote", "add", "origin", config.repoUrl]);
    } else if (current.stdout.trim() !== config.repoUrl) {
      await this.git(["remote", "set-url", "origin", config.repoUrl]);
    }
    await this.git(["symbolic-ref", "HEAD", `refs/heads/${config.branch}`]);
  }

  private async remoteHasBranch(branch: string): Promise<boolean> {
    const { stdout } = await this.git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    return stdout.split("\n").some((line) => line.endsWith(`\trefs/heads/${branch}`));
  }

  private async fetch(branch: string): Promise<boolean> {
    if (!(await this.remoteHasBranch(branch))) {
      return false;
    }
    await this.git(["fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      timeoutMs: TRANSFER_TIMEOUT_MS,
    });
    return true;
  }

  private async push(branch: string): Promise<void> {
    try {
      await this.git(["push", "-q", "--no-verify", "origin", `HEAD:refs/heads/${branch}`], {
        timeoutMs: TRANSFER_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof SyncError && /rejected|non-fast-forward|fetch first/i.test(error.message)) {
        throw new SyncError(error.message, "rejected");
      }
      throw error;
    }
    // gc.auto is off for every other command; packing happens here, after the work.
    await this.git(["-c", "gc.auto=6700", "gc", "--auto", "--quiet"], { timeoutMs: TRANSFER_TIMEOUT_MS }).catch(
      () => undefined,
    );
  }

  private async revParse(ref: string): Promise<string | null> {
    const { stdout, code } = await this.git(["rev-parse", "-q", "--verify", `${ref}^{commit}`], {
      okExitCodes: [1, 128],
    });
    return code === 0 ? stdout.trim() : null;
  }

  private async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.git(["merge-base", "--is-ancestor", ancestor, descendant], { okExitCodes: [1] })).code === 0;
  }

  private async mergeBase(a: string, b: string): Promise<string | null> {
    const { stdout, code } = await this.git(["merge-base", a, b], { okExitCodes: [1] });
    return code === 0 ? stdout.trim() : null;
  }

  private async changedPaths(from: string, to: string): Promise<string[]> {
    return split0((await this.git(["diff", "--name-only", "-z", "--no-renames", from, to])).stdout);
  }

  private async blob(oid: string): Promise<string> {
    return (await this.git(["cat-file", "blob", oid])).stdout;
  }

  private async writeBlob(text: string): Promise<string> {
    const temp = path.join(this.gitDir, `sync-blob-${randomUUID()}.tmp`);
    await writeFile(temp, text);
    try {
      return (await this.git(["hash-object", "-w", "--no-filters", "--", temp])).stdout.trim();
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async git(
    args: string[],
    options: { timeoutMs?: number; env?: Record<string, string>; okExitCodes?: number[] } = {},
  ): Promise<GitResult> {
    const nul = this.platform === "win32" ? "NUL" : "/dev/null";
    // Git for Windows refuses NUL as an exclude file ("cannot use NUL as an
    // exclude file"); a file that does not exist is skipped without a word.
    const noExcludes = this.platform === "win32" ? path.join(this.gitDir, "no-excludes") : nul;
    try {
      const result = await runCommand(
        "git",
        [
          `--git-dir=${this.gitDir}`,
          `--work-tree=${this.home}`,
          // The user's global excludes could hide ~/.claude; their hooks,
          // signing and fsmonitor have no business in a background sync.
          "-c",
          `core.excludesFile=${noExcludes}`,
          "-c",
          `core.hooksPath=${nul}`,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.autocrlf=false",
          "-c",
          "core.quotePath=false",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "gc.auto=0",
          "-c",
          `user.name=Head Terminal (${this.hostname})`,
          "-c",
          "user.email=settings-sync@head-terminal.invalid",
          ...args,
        ],
        {
          cwd: this.home,
          timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          // English messages, which the cycle reads; never a prompt nobody can answer.
          env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...options.env },
        },
      );
      return { ...result, code: 0 };
    } catch (error) {
      const failure = error as CommandFailure & { code?: unknown };
      const code = typeof failure.code === "number" ? failure.code : -1;
      if (options.okExitCodes?.includes(code)) {
        return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code };
      }
      const detail = (failure.stderr ?? "").trim().split("\n").filter(Boolean).slice(-3).join(" ");
      throw new SyncError(`git ${args[0]}: ${detail || failure.message}`, "git");
    }
  }

  // --- bookkeeping ----------------------------------------------------------

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private recordSuccess(result: SettingsSyncResult): void {
    this.lastSyncAt = this.now();
    this.lastError = null;
    this.lastResult = result;
  }

  private setRunning(running: boolean): void {
    this.running = running;
    this.emit();
  }

  private emit(): void {
    const status = this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // One listener's failure is not the sync's.
      }
    }
  }

  private async save(): Promise<void> {
    const persisted: Persisted = {
      version: 1,
      config: this.config,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      lastResult: this.lastResult,
      skippedLarge: [...this.skippedLarge].sort(),
      pendingImports: [...this.pendingImports].sort(),
    };
    await writeAtomic(this.configFile, `${JSON.stringify(persisted, null, 2)}\n`);
  }
}
