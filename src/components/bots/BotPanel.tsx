import { findBot, type BotDraft } from "../../core/bots-store";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import type { BotAccountsInfo, BotsState } from "../../types/bots";
import { IconClose } from "../ui/Icons";
import type { ClaudeProfileRef } from "./bot-accounts";
import { BotEditor } from "./BotEditor";
import { BotSchedules } from "./BotSchedules";

/**
 * The settings beside the chat: the selected bot's form and its routines,
 * or the form of a bot being created. Shown only when asked for
 * ("Configurar", "+ Bot", the routines chip); what the bot does lives in its
 * chat. Below ~1150px it is a drawer over it.
 */
export function BotPanel({
  state,
  accounts,
  profiles,
  projectPath,
  selectedBotId,
  draft,
  onClose,
}: {
  state: BotsState;
  accounts: BotAccountsInfo | null;
  profiles: ClaudeProfileRef[];
  projectPath: string | null;
  selectedBotId: string | null;
  draft: BotDraft | null;
  onClose: () => void;
}) {
  useLocale();
  const bot = draft ? undefined : findBot(state, selectedBotId);

  return (
    <div className="bot-panel" data-testid="bot-panel">
      <button
        type="button"
        className="bot-icon-button bot-panel__close"
        data-testid="bot-panel-close"
        title={msg.bots.view.closePanel}
        aria-label={msg.bots.view.closePanel}
        onClick={onClose}
      >
        <IconClose size={13} />
      </button>
      {draft ? (
        <BotEditor
          key={`new:${draft.parentId ?? "master"}:${projectPath ?? ""}`}
          parentId={draft.parentId}
          projectPath={projectPath}
          state={state}
          profiles={profiles}
          accounts={accounts}
        />
      ) : bot ? (
        <>
          <BotEditor
            key={bot.id}
            bot={bot}
            parentId={bot.parentId}
            projectPath={projectPath}
            state={state}
            profiles={profiles}
            accounts={accounts}
          />
          <BotSchedules key={`schedules:${bot.id}`} bot={bot} state={state} />
        </>
      ) : null}
    </div>
  );
}
