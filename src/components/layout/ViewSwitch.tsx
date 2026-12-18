import { useEffect, type ReactNode } from "react";

import { VIEW_SWITCH_SHORTCUT } from "../../config/toolbar";
import { useBotsLoginPrompts } from "../../core/bots-login";
import { countWorkingBots, findBot, setBotsAlertListener, useBotsStore } from "../../core/bots-store";
import { notifyBotAlert } from "../../core/notifications";
import { formatShortcut } from "../../core/shortcuts";
import { useViewModeStore, type ViewMode } from "../../core/view-mode";
import { msg } from "../../i18n";
import { IconBot, IconTerminals } from "../ui/Icons";

/**
 * Terminais | Bots, in the middle of the toolbar. The Bots side carries a
 * count of the bots working, so a team busy in the background is visible
 * from the terminals.
 */
export function ViewSwitch() {
  const mode = useViewModeStore((state) => state.mode);
  const setMode = useViewModeStore((state) => state.setMode);
  // A number, so a task's progress line doesn't re-render the toolbar.
  const working = useBotsStore((store) => countWorkingBots(store.state));
  // The badge counts work main is doing right now, so the store is loaded
  // with the toolbar, not only once the Bots view is first opened.
  useEffect(() => {
    useBotsStore.getState().init();
  }, []);
  // A routine that found something is told like a finished terminal: a
  // notification, unless the user is looking at the bots.
  useEffect(() => {
    setBotsAlertListener((alert) => {
      const bot = findBot(useBotsStore.getState().state, alert.botId);
      notifyBotAlert(
        { botId: alert.botId, botName: bot?.name ?? "", title: alert.title, text: alert.text, error: alert.error },
        {
          watching: useViewModeStore.getState().mode === "bots",
          windowFocused: typeof document !== "undefined" && document.hasFocus(),
        },
      );
    });
    return () => setBotsAlertListener(null);
  }, []);
  // A bot that lost its login opens a terminal on that account, from
  // either view.
  useBotsLoginPrompts();
  const shortcut = formatShortcut(VIEW_SWITCH_SHORTCUT);

  const tab = (value: ViewMode, label: string, icon: ReactNode, badge?: number) => {
    const selected = mode === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        data-testid={`view-switch-${value}`}
        className={`view-switch__tab${selected ? " view-switch__tab--active" : ""}`}
        title={msg.bots.viewSwitch.hint(label, shortcut)}
        aria-label={
          badge ? `${label} — ${msg.bots.viewSwitch.working(badge)}` : label
        }
        onClick={() => setMode(value)}
      >
        {icon}
        <span className="view-switch__label">{label}</span>
        {badge ? (
          <span className="view-switch__badge" title={msg.bots.viewSwitch.working(badge)}>
            {badge}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div
      className="view-switch"
      role="tablist"
      aria-label={msg.bots.viewSwitch.ariaLabel}
    >
      {tab("terminals", msg.bots.viewSwitch.terminals, <IconTerminals size={14} />)}
      {tab("bots", msg.bots.viewSwitch.bots, <IconBot size={14} />, working)}
    </div>
  );
}
