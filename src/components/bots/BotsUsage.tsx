import { useEffect, useState, type ComponentType } from "react";

import type { AgentUsage, UsageTarget, UsageWindow } from "../../../electron/types/api";
import {
  currentWindow,
  describeUsage,
  windowName,
  windowShortLabel,
} from "../../core/agent-usage";
import { isBotWorking } from "../../core/bots-store";
import { formatPercent, resourceLoadColor } from "../../core/resource-usage";
import { useAgentUsage } from "../../hooks/useAgentUsage";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  CODEX_DEFAULT_ACCOUNT_ID,
  type BotAccountsInfo,
  type BotConfig,
  type BotEngine,
  type BotsState,
} from "../../types/bots";
import {
  IconAgentClaude,
  IconAgentCodex,
  IconChevronRight,
  IconRefresh,
} from "../ui/Icons";
import type { ClaudeProfileRef } from "./bot-accounts";

/** Countdowns move by the minute; half of that keeps them honest. */
const CLOCK_TICK_MS = 30_000;

const ENGINE_ICON: Record<BotEngine, ComponentType<{ size?: number; className?: string }>> = {
  claude: IconAgentClaude,
  codex: IconAgentCodex,
};

function useClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** Numbers to show: read now, or earlier and not renewed (shown dimmed). A
 * signed-out or never-read account has none. */
export function usageHasNumbers(usage: AgentUsage | null): usage is AgentUsage {
  return Boolean(usage && (usage.status === "ok" || usage.status === "stale") && usage.windows.length);
}

/** "5h 34% · 7d 12%": the plan's windows as they stand now, in the order
 * the agent's own usage screen lists them. */
export function usageSummary(usage: AgentUsage, now: number): string {
  return usage.windows
    .map((window) => `${windowShortLabel(window)} ${formatPercent(currentWindow(window, now).percent)}`)
    .join(" · ");
}

/** Whose limits a bot spends: its Claude profile (while it exists), or the
 * machine's Codex login. */
export function botUsageTarget(
  bot: Pick<BotConfig, "engine" | "accountId">,
  profiles: ClaudeProfileRef[],
): UsageTarget | null {
  if (bot.engine === "codex") {
    return { provider: "codex" };
  }
  return profiles.some((profile) => profile.id === bot.accountId)
    ? { provider: "claude", profileId: bot.accountId }
    : null;
}

function WindowBar({ window, name, now }: { window: UsageWindow; name: string; now: number }) {
  const current = currentWindow(window, now);
  const color = resourceLoadColor(current.percent);
  return (
    <span className="bots-usage__window">
      <span className="bots-usage__window-label">{windowShortLabel(window)}</span>
      <span
        className="usage-meter__track bots-usage__track"
        role="meter"
        aria-label={msg.sidebar.usage.meterAria(windowName(window), name)}
        aria-valuenow={current.percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span
          className="usage-meter__fill bots-usage__fill"
          style={{ width: `${current.percent}%`, background: color }}
        />
      </span>
      <span className="bots-usage__value" style={{ color }}>
        {formatPercent(current.percent)}
      </span>
    </span>
  );
}

interface AccountRowProps {
  engine: BotEngine;
  accountId: string;
  name: string;
  target: UsageTarget;
  /** A bot on this account is working: its end is when the numbers move. */
  busy: boolean;
  /** Bumped by the panel's refresh button. */
  refreshSignal: number;
}

/** One logged-in account: its 5-hour and weekly windows, resets in the
 * tooltip. Gone while signed out or never read; dimmed when stale. */
function AccountRow({ engine, accountId, name, target, busy, refreshSignal }: AccountRowProps) {
  const { usage, refresh } = useAgentUsage(target, null, busy);
  const now = useClock(usage !== null);

  useEffect(() => {
    if (refreshSignal > 0) {
      refresh();
    }
  }, [refresh, refreshSignal]);

  if (!usageHasNumbers(usage)) {
    return null;
  }
  const Icon = ENGINE_ICON[engine];
  const stale = usage.status === "stale";
  return (
    <div
      className={`bots-usage__account${stale ? " bots-usage__account--stale" : ""}`}
      data-testid="usage-account"
      data-provider={engine}
      data-account-id={accountId}
      title={describeUsage(usage, name, now)}
    >
      <div className="bots-usage__account-head">
        <Icon size={11} className="bots-usage__icon" />
        <span className="bots-usage__name">{name}</span>
        {usage.plan && <span className="bots-usage__plan">{usage.plan}</span>}
        {stale && <span className="bots-usage__flag">{msg.bots.usage.stale}</span>}
      </div>
      <div className="bots-usage__windows">
        {usage.windows.map((window, index) => (
          <WindowBar key={index} window={window} name={name} now={now} />
        ))}
      </div>
    </div>
  );
}

/**
 * "Uso das contas", at the foot of the bot tree: every account the bots
 * can run on — each Claude profile, and Codex when logged in — with how
 * much of its limits is spent, as the terminals' meter shows it. Folding it
 * stops its reads.
 */
export function AccountsUsagePanel({
  state,
  profiles,
  accounts,
}: {
  state: BotsState;
  profiles: ClaudeProfileRef[];
  accounts: BotAccountsInfo | null;
}) {
  useLocale();
  const [open, setOpen] = useState(true);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const busyOn = (engine: BotEngine, accountId: string) =>
    state.bots.some(
      (bot) =>
        bot.engine === engine &&
        (engine === "codex" || bot.accountId === accountId) &&
        isBotWorking(state, bot),
    );

  return (
    <section className="bots-usage" data-testid="usage-panel" aria-label={msg.bots.usage.title}>
      <div className="bots-usage__head">
        <button
          type="button"
          className="bots-usage__toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <IconChevronRight size={11} className="bots-usage__chevron" />
          <span className="bots-section-label">{msg.bots.usage.title}</span>
        </button>
        {open && (
          <button
            type="button"
            className="bot-icon-button"
            title={msg.bots.usage.refresh}
            aria-label={msg.bots.usage.refresh}
            onClick={() => setRefreshSignal((value) => value + 1)}
          >
            <IconRefresh size={11} />
          </button>
        )}
      </div>
      {open && (
        <div className="bots-usage__list">
          {profiles.map((profile) => (
            <AccountRow
              key={`claude:${profile.id}`}
              engine="claude"
              accountId={profile.id}
              name={profile.name}
              target={{ provider: "claude", profileId: profile.id }}
              busy={busyOn("claude", profile.id)}
              refreshSignal={refreshSignal}
            />
          ))}
          {accounts?.codex.available && (
            <AccountRow
              engine="codex"
              accountId={CODEX_DEFAULT_ACCOUNT_ID}
              name="Codex"
              target={{ provider: "codex" }}
              busy={busyOn("codex", CODEX_DEFAULT_ACCOUNT_ID)}
              refreshSignal={refreshSignal}
            />
          )}
        </div>
      )}
    </section>
  );
}

/** The open bot's account, on its chat header: "5h 34% · 7d 12%", the
 * details in the tooltip. Nothing when the account has no numbers. */
export function BotUsageChip({
  bot,
  profiles,
  busy,
}: {
  bot: BotConfig;
  profiles: ClaudeProfileRef[];
  busy: boolean;
}) {
  useLocale();
  const target = botUsageTarget(bot, profiles);
  const { usage } = useAgentUsage(target, bot.id, busy);
  const now = useClock(usage !== null);
  if (!usageHasNumbers(usage)) {
    return null;
  }
  const name =
    bot.engine === "codex"
      ? "Codex"
      : (profiles.find((profile) => profile.id === bot.accountId)?.name ?? bot.accountId);
  const summary = usageSummary(usage, now);
  return (
    <span
      className={`bots-usage-chip${usage.status === "stale" ? " bots-usage-chip--stale" : ""}`}
      data-testid="bot-usage"
      title={describeUsage(usage, name, now)}
      aria-label={msg.bots.usage.chipAria(summary)}
    >
      {summary}
    </span>
  );
}
