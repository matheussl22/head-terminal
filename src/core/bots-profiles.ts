import type { BotClaudeProfile } from "../types/bots";
import { botsApi, botsErrorMessage } from "./bots-store";
import { loadClaudeAccountProfiles, subscribeClaudeProfiles } from "./claude-accounts";
import { logEvent } from "./logger";

/** The Claude profiles as main needs them: ids and the names the user gave. */
export function claudeProfilesForBots(): BotClaudeProfile[] {
  return loadClaudeAccountProfiles().map(({ id, name }) => ({ id, name }));
}

/**
 * Keeps main's copy of the Claude profiles current: once now and again on
 * every create/rename/delete in Settings, so a master asked for "um bot na
 * conta Trabalho" finds the account by its name. Started with the app shell
 * (not the Bots view): a master may be asked before the view is ever opened
 * in this run. Returns the stop.
 */
export function startClaudeProfileSync(): () => void {
  const send = () => {
    try {
      void botsApi()
        .setClaudeProfiles(claudeProfilesForBots())
        .catch((error: unknown) => {
          logEvent("warn", "bots.profiles_sync_failed", { message: botsErrorMessage(error) });
        });
    } catch (error) {
      logEvent("warn", "bots.profiles_sync_failed", { message: botsErrorMessage(error) });
    }
  };
  send();
  return subscribeClaudeProfiles(send);
}
