import { joinPath } from "./path-utils";
import { getCachedPlatformInfo } from "./platform-info";
import { msg } from "../i18n";

const STORAGE_KEY = "head-terminal.claude-accounts";
const DEFAULT_NAME_KEY = "head-terminal.claude-default-account-name";

export const DEFAULT_CLAUDE_ACCOUNT_ID = "default";

const profileListeners = new Set<() => void>();

/**
 * Called after a profile is created, renamed or deleted. The bots read the
 * profile names (main lets a master pick accounts by name), and the bot
 * editor lists them: both follow Settings without a reload.
 */
export function subscribeClaudeProfiles(listener: () => void): () => void {
  profileListeners.add(listener);
  return () => {
    profileListeners.delete(listener);
  };
}

function notifyProfilesChanged(): void {
  for (const listener of profileListeners) {
    listener();
  }
}

export interface ClaudeAccountProfile {
  id: string;
  name: string;
  /** `CLAUDE_CONFIG_DIR` for panes on this profile. Always under
   * `~/.head-terminal/claude-profiles/` — never the user's own `~/.claude`.
   * Absent only while the host's home directory is still unknown. */
  configDir?: string;
}

/**
 * Every profile, the default included, lives in its own directory. A pane
 * that used the machine-global `~/.claude` would share login, history and
 * settings with every terminal the user opens outside Head Terminal — a
 * `/login` in a pane would switch the account of those terminals too. The
 * default profile is therefore just the profile with a fixed id.
 */
export function claudeProfileConfigDir(home: string, id: string): string {
  return joinPath(home, ".head-terminal", "claude-profiles", id);
}

function defaultProfile(): ClaudeAccountProfile {
  const savedName =
    typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(DEFAULT_NAME_KEY)?.trim();
  const home = getCachedPlatformInfo()?.homeDir;
  return {
    id: DEFAULT_CLAUDE_ACCOUNT_ID,
    name: savedName || msg.core.claudeAccounts.defaultName,
    configDir: home ? claudeProfileConfigDir(home, DEFAULT_CLAUDE_ACCOUNT_ID) : undefined,
  };
}

function loadCustomProfiles(): ClaudeAccountProfile[] {
  if (typeof localStorage === "undefined") {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) {
      return [];
    }

    const home = getCachedPlatformInfo()?.homeDir;
    return parsed
      .filter(
        (profile): profile is ClaudeAccountProfile =>
          typeof profile === "object" &&
          profile !== null &&
          typeof (profile as ClaudeAccountProfile).id === "string" &&
          typeof (profile as ClaudeAccountProfile).name === "string" &&
          typeof (profile as ClaudeAccountProfile).configDir === "string",
      )
      // The directory is always `<home>/.head-terminal/claude-profiles/<id>`,
      // so it is recomputed from the host's home rather than trusted from
      // storage: a value written on another machine or platform would send
      // the pane to a folder that cannot exist here.
      .map((profile) =>
        home ? { ...profile, configDir: claudeProfileConfigDir(home, profile.id) } : profile,
      );
  } catch {
    return [];
  }
}

export function loadClaudeAccountProfiles(): ClaudeAccountProfile[] {
  return [defaultProfile(), ...loadCustomProfiles()];
}

function validateName(
  name: string,
  profiles: ClaudeAccountProfile[],
  currentId?: string,
): string {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > 40) {
    throw new Error(msg.core.claudeAccounts.nameInvalid);
  }
  if (
    profiles.some(
      (profile) =>
        profile.id !== currentId &&
        profile.name.toLocaleLowerCase() === trimmedName.toLocaleLowerCase(),
    )
  ) {
    throw new Error(msg.core.claudeAccounts.nameTaken);
  }
  return trimmedName;
}

export function createClaudeAccountProfile(
  name: string,
  home: string,
): ClaudeAccountProfile {
  const profiles = loadCustomProfiles();
  const trimmedName = validateName(name, loadClaudeAccountProfiles());

  const id = crypto.randomUUID();
  const profile = {
    id,
    name: trimmedName,
    configDir: claudeProfileConfigDir(home, id),
  };

  localStorage.setItem(STORAGE_KEY, JSON.stringify([...profiles, profile]));
  notifyProfilesChanged();
  return profile;
}

export function renameClaudeAccountProfile(id: string, name: string): void {
  const profiles = loadClaudeAccountProfiles();
  const trimmedName = validateName(name, profiles, id);

  if (id === DEFAULT_CLAUDE_ACCOUNT_ID) {
    localStorage.setItem(DEFAULT_NAME_KEY, trimmedName);
    notifyProfilesChanged();
    return;
  }

  const customProfiles = loadCustomProfiles();
  if (!customProfiles.some((profile) => profile.id === id)) {
    throw new Error(msg.core.claudeAccounts.notFound);
  }
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(
      customProfiles.map((profile) =>
        profile.id === id ? { ...profile, name: trimmedName } : profile,
      ),
    ),
  );
  notifyProfilesChanged();
}

export function deleteClaudeAccountProfile(id: string): void {
  if (id === DEFAULT_CLAUDE_ACCOUNT_ID) {
    throw new Error(msg.core.claudeAccounts.defaultNotDeletable);
  }

  const profiles = loadCustomProfiles();
  if (!profiles.some((profile) => profile.id === id)) {
    throw new Error(msg.core.claudeAccounts.notFound);
  }
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(profiles.filter((profile) => profile.id !== id)),
  );
  notifyProfilesChanged();
}

export function getClaudeAccountProfile(
  id?: string,
): ClaudeAccountProfile | undefined {
  const targetId = id ?? DEFAULT_CLAUDE_ACCOUNT_ID;
  return loadClaudeAccountProfiles().find((profile) => profile.id === targetId);
}

/**
 * The `CLAUDE_CONFIG_DIR` a pane on this profile must run with. Never
 * `undefined`: falling back to the CLI's default would be exactly the leak
 * into the user's global `~/.claude` that profiles exist to prevent, so an
 * unresolvable directory is an error the caller shows instead of a spawn.
 */
export function resolveClaudeConfigDir(id?: string): string {
  const profile = getClaudeAccountProfile(id);
  if (!profile) {
    throw new Error(msg.core.claudeAccounts.notFoundPickAnother);
  }
  if (!profile.configDir) {
    throw new Error(msg.core.claudeAccounts.configDirUnavailable);
  }
  return profile.configDir;
}
