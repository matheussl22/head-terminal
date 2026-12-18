import { useMemo, type ReactNode } from "react";

import {
  botActivity,
  botTone,
  selectBotSchedules,
  selectChildren,
  selectProjectMasters,
  type BotDraft,
  type BotTone,
} from "../../core/bots-store";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import type { BotAccountsInfo, BotConfig, BotsState } from "../../types/bots";
import { IconPlus, IconRoutine, IconWarning } from "../ui/Icons";
import { StatusDot } from "../ui/StatusDot";
import { needsCodexLogin } from "./bot-accounts";
import { BotEngineIcon } from "./BotEngineIcon";
import { nextRunText } from "./schedule-text";

function ToneDot({ tone }: { tone: BotTone }) {
  return <StatusDot tone={tone} title={msg.bots.view.tone[tone]} />;
}

function BotRow({
  bot,
  state,
  accounts,
  selected,
  chatShown,
  onSelect,
}: {
  bot: BotConfig;
  state: BotsState;
  accounts: BotAccountsInfo | null;
  selected: boolean;
  /** Its chat is in the middle while the panel creates another bot. */
  chatShown: boolean;
  onSelect: () => void;
}) {
  const master = bot.parentId === null;
  const tone = botTone(state, bot);
  // Hovering a working bot says what it is doing right now.
  const activity = tone === "working" ? botActivity(state, bot) : null;
  // The next of its routines that will run, for the clock mark.
  const routine = selectBotSchedules(state, bot.id)
    .filter((schedule) => schedule.enabled && schedule.nextRunAt !== null)
    .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))[0];
  return (
    <button
      type="button"
      className={[
        "bots-tree__row",
        master ? "bots-tree__row--master" : "bots-tree__row--child",
        selected ? "bots-tree__row--selected" : "",
        chatShown ? "bots-tree__row--chat" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-current={selected ? "true" : undefined}
      title={activity?.text}
      data-testid="bot-row"
      data-bot-id={bot.id}
      data-bot-name={bot.name}
      data-bot-engine={bot.engine}
      data-bot-tone={tone}
      data-selected={String(selected)}
      onClick={onSelect}
    >
      <ToneDot tone={tone} />
      <span className="bots-tree__engine">
        <BotEngineIcon engine={bot.engine} size={12} />
      </span>
      <span className="bots-tree__name" title={bot.name}>
        {bot.name}
      </span>
      {needsCodexLogin(bot, accounts) && (
        <span className="bots-warning-mark" title={msg.bots.accounts.codexNoLogin}>
          <IconWarning size={12} />
        </span>
      )}
      {routine && (
        <span
          className="bots-tree__routine"
          data-testid="bot-row-routine"
          title={msg.bots.schedules.treeHint(`${routine.title} — ${nextRunText(routine)}`)}
        >
          <IconRoutine size={11} />
        </span>
      )}
      {master && <span className="bots-tree__tag">{msg.bots.view.masterTag}</span>}
    </button>
  );
}

/** The left column: the project picker, then the project's team — one
 * group per master, its bots indented under it. Any bot opens its own chat
 * and its settings. */
export function BotTree({
  header,
  footer,
  projectPath,
  state,
  accounts,
  selectedBotId,
  draft,
  onSelect,
  onNewBot,
}: {
  header: ReactNode;
  /** Under "+ Novo master": the accounts' usage. */
  footer?: ReactNode;
  projectPath: string | null;
  state: BotsState;
  accounts: BotAccountsInfo | null;
  selectedBotId: string | null;
  draft: BotDraft | null;
  onSelect: (id: string) => void;
  onNewBot: (parentId: string | null) => void;
}) {
  useLocale();
  const masters = useMemo(
    () => selectProjectMasters(state, projectPath),
    [projectPath, state],
  );
  const drafting = draft !== null;

  return (
    <nav className="bots-tree" aria-label={msg.bots.view.treeAria} data-drafting={String(drafting)}>
      {header}
      <div className="bots-tree__list">
        {masters.map((master) => (
          <section key={master.id} className="bots-tree__group">
            <BotRow
              bot={master}
              state={state}
              accounts={accounts}
              selected={!drafting && selectedBotId === master.id}
              chatShown={drafting && selectedBotId === master.id}
              onSelect={() => onSelect(master.id)}
            />
            <div className="bots-tree__children">
              {selectChildren(state, master.id).map((child) => (
                <BotRow
                  key={child.id}
                  bot={child}
                  state={state}
                  accounts={accounts}
                  selected={!drafting && selectedBotId === child.id}
                  chatShown={drafting && selectedBotId === child.id}
                  onSelect={() => onSelect(child.id)}
                />
              ))}
              {draft?.parentId === master.id && (
                <span className="bots-tree__row bots-tree__row--child bots-tree__row--selected bots-tree__row--draft">
                  <IconPlus size={11} />
                  <span className="bots-tree__name">{msg.bots.editor.newBotTitle}</span>
                </span>
              )}
              <button
                type="button"
                className="bots-tree__add"
                data-testid="new-child"
                data-master-id={master.id}
                title={msg.bots.view.addChildHint(master.name)}
                onClick={() => onNewBot(master.id)}
              >
                <IconPlus size={11} />
                <span>{msg.bots.view.addChild}</span>
              </button>
            </div>
          </section>
        ))}
        {draft && draft.parentId === null && (
          <span className="bots-tree__row bots-tree__row--master bots-tree__row--selected bots-tree__row--draft">
            <IconPlus size={11} />
            <span className="bots-tree__name">{msg.bots.editor.newMasterTitle}</span>
          </span>
        )}
      </div>
      {footer && <footer className="bots-tree__footer">{footer}</footer>}
    </nav>
  );
}
