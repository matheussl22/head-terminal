import { msg } from "../../i18n";
import {
  CODEX_DEFAULT_ACCOUNT_ID,
  type BotAccountsInfo,
  type BotConfig,
  type BotEngine,
} from "../../types/bots";

/**
 * The "Motor e conta" picker: one choice that says both what runs the bot
 * and on which login, built from what the user is already signed in to —
 * the Claude profiles of the terminals and the Codex CLI's ChatGPT login.
 * Picking a bot's account is never a sign-in.
 */

/** The slice of a Claude profile the picker needs. */
export interface ClaudeProfileRef {
  id: string;
  name: string;
}

export interface EngineAccountOption {
  /** `<engine>:<accountId>`, the `<select>` value. */
  value: string;
  engine: BotEngine;
  accountId: string;
  label: string;
  disabled: boolean;
  /** The bot's current account, which is not among the logins any more. */
  missing?: boolean;
}

export interface EngineAccountGroup {
  id: BotEngine;
  label: string;
  options: EngineAccountOption[];
}

export function engineAccountValue(engine: BotEngine, accountId: string): string {
  return `${engine}:${accountId}`;
}

export function parseEngineAccountValue(
  value: string,
): { engine: BotEngine; accountId: string } | null {
  const separator = value.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const engine = value.slice(0, separator);
  const accountId = value.slice(separator + 1);
  if ((engine !== "claude" && engine !== "codex") || !accountId) {
    return null;
  }
  return { engine, accountId };
}

/** "user@mail.com · plus", or whichever half the token said. */
export function codexAccountDetail(accounts: BotAccountsInfo | null): string {
  const codex = accounts?.codex;
  if (!codex) {
    return "";
  }
  return [codex.email, codex.plan].filter(Boolean).join(" · ");
}

/**
 * The groups of the picker. A master only gets the Claude group (it is
 * always Claude Code). `currentValue` is the bot's saved choice: when it
 * points at a Claude profile that was removed it is still listed, marked,
 * so the select shows the truth instead of silently another account.
 */
export function engineAccountGroups(
  profiles: ClaudeProfileRef[],
  accounts: BotAccountsInfo | null,
  options: { master: boolean; currentValue?: string },
): EngineAccountGroup[] {
  const claudeOptions: EngineAccountOption[] = profiles.map((profile) => ({
    value: engineAccountValue("claude", profile.id),
    engine: "claude",
    accountId: profile.id,
    label: profile.name,
    disabled: false,
  }));

  const current = options.currentValue
    ? parseEngineAccountValue(options.currentValue)
    : null;
  if (
    current?.engine === "claude" &&
    !claudeOptions.some((option) => option.accountId === current.accountId)
  ) {
    claudeOptions.push({
      value: engineAccountValue("claude", current.accountId),
      engine: "claude",
      accountId: current.accountId,
      label: msg.bots.accounts.removedProfile(current.accountId),
      disabled: false,
      missing: true,
    });
  }

  const groups: EngineAccountGroup[] = [
    { id: "claude", label: msg.bots.accounts.groupClaude, options: claudeOptions },
  ];
  if (options.master) {
    return groups;
  }

  const codexAvailable = accounts?.codex.available === true;
  // A bot already on Codex keeps its option selectable without a login: the
  // select must still show it, and the warning under it says what to do.
  const isCurrent = current?.engine === "codex";
  groups.push({
    id: "codex",
    label: msg.bots.accounts.groupCodex,
    options: [
      {
        value: engineAccountValue("codex", CODEX_DEFAULT_ACCOUNT_ID),
        engine: "codex",
        accountId: CODEX_DEFAULT_ACCOUNT_ID,
        label: !accounts
          ? msg.bots.accounts.codexChecking
          : codexAvailable
            ? msg.bots.accounts.codex(codexAccountDetail(accounts))
            : msg.bots.accounts.codexMissing,
        disabled: Boolean(accounts) && !codexAvailable && !isCurrent,
      },
    ],
  });
  return groups;
}

/** The short account name a chip shows: the Claude profile's name, or the
 * Codex login. */
export function botAccountLabel(
  bot: Pick<BotConfig, "engine" | "accountId">,
  profiles: ClaudeProfileRef[],
  accounts: BotAccountsInfo | null,
): string {
  if (bot.engine === "codex") {
    return codexAccountDetail(accounts) || msg.bots.accounts.codexChip;
  }
  return (
    profiles.find((profile) => profile.id === bot.accountId)?.name ??
    msg.bots.accounts.removedProfileChip
  );
}

/** A Codex bot with no Codex login behind it: say so next to the bot. */
export function needsCodexLogin(
  bot: Pick<BotConfig, "engine">,
  accounts: BotAccountsInfo | null,
): boolean {
  return bot.engine === "codex" && accounts !== null && !accounts.codex.available;
}
