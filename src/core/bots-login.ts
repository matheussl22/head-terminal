import { useEffect } from "react";

import type { BotAuthRequired, BotsEvent } from "../types/bots";
import { msg } from "../i18n";
import { createInitialSession } from "./agent-launcher";
import { findBot, projectOfBot, useBotsStore } from "./bots-store";
import { loadClaudeAccountProfiles } from "./claude-accounts";
import { logError } from "./logger";
import { getCachedPlatformInfo } from "./platform-info";
import { useSessionStore } from "./session-manager";
import { showTerminalsView } from "./view-mode";

/**
 * A bot whose account lost its login (Claude's "Failed to authenticate",
 * Codex's 401) cannot fix that headless: the user logs in again in a
 * terminal on that same account — the same profile folder the bot runs on,
 * so the bot works again right after. This opens that terminal, by itself
 * when the failure happens and from the button on the error.
 */

/** A failure older than this, seen again in an event, was already handled. */
const FRESH_MS = 2 * 60_000;

/** The terminal opened for each account, so a second failure (parallel
 * tasks on one account) brings it back instead of opening another. */
const loginSessions = new Map<string, string>();

function accountKey(auth: BotAuthRequired): string {
  return `${auth.engine}:${auth.accountId}`;
}

function accountName(auth: BotAuthRequired): string {
  if (auth.engine === "codex") {
    return "Codex";
  }
  return (
    loadClaudeAccountProfiles().find((profile) => profile.id === auth.accountId)?.name
    ?? auth.accountId
  );
}

/** Opens (or brings back) a Claude or Codex terminal on the account that
 * needs a login, in the Terminais view. */
export function openLoginTerminal(auth: BotAuthRequired, cwd?: string): void {
  try {
    const store = useSessionStore.getState();
    const key = accountKey(auth);
    const existing = loginSessions.get(key);
    if (existing && store.sessions.some((session) => session.id === existing)) {
      store.setActiveSessionId(existing);
      showTerminalsView();
      return;
    }
    const folder = cwd || getCachedPlatformInfo()?.homeDir || ".";
    const session = createInitialSession(
      folder,
      msg.bots.login.sessionTitle(accountName(auth)),
      auth.engine,
      auth.engine === "claude" ? { claudeAccountId: auth.accountId } : {},
    );
    store.addSession(session);
    loginSessions.set(key, session.id);
    showTerminalsView();
  } catch (error) {
    logError("bots.login_terminal_failed", error);
  }
}

export interface LoginPrompt {
  /** The chat item or task that failed; each is handled once. */
  id: string;
  auth: BotAuthRequired;
  /** The bot whose chat or task failed: its project is where the login
   * terminal opens. */
  botId: string;
}

/** Fresh login failures an event from main carries. */
export function loginPromptsIn(event: BotsEvent, now: number): LoginPrompt[] {
  if (event.type === "conversation") {
    return event.conversation.items.flatMap((item) =>
      item.kind === "error" && item.auth && now - item.at <= FRESH_MS
        ? [{ id: item.id, auth: item.auth, botId: event.conversation.botId }]
        : [],
    );
  }
  if (event.type === "task") {
    const { task } = event;
    return task.status === "error"
      && task.authRequired
      && now - (task.finishedAt ?? task.startedAt) <= FRESH_MS
      ? [{ id: task.id, auth: task.authRequired, botId: task.botId }]
      : [];
  }
  return [];
}

/**
 * Watches main's bot events for login failures and opens the terminal for
 * each, once. Mounted with the toolbar, so it works from either view.
 */
export function useBotsLoginPrompts(): void {
  useEffect(() => {
    const api = window.headTerminal?.bots;
    if (!api) {
      return undefined;
    }
    const handled = new Set<string>();
    return api.onEvent((event) => {
      for (const prompt of loginPromptsIn(event, Date.now())) {
        if (handled.has(prompt.id)) {
          continue;
        }
        handled.add(prompt.id);
        const { state } = useBotsStore.getState();
        const bot = findBot(state, prompt.botId);
        openLoginTerminal(prompt.auth, (bot && projectOfBot(state, bot)) ?? undefined);
      }
    });
  }, []);
}
