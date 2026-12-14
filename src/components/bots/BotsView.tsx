import { useCallback, useEffect, useRef, useState } from "react";

import { findBot, selectProjectMasters, useBotsStore } from "../../core/bots-store";
import { BOTS_COMPOSER_VOICE_ID } from "../../core/bots-voice";
import {
  loadClaudeAccountProfiles,
  subscribeClaudeProfiles,
} from "../../core/claude-accounts";
import { useSessionStore } from "../../core/session-manager";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import { IconBot, IconFolder, IconFolderOpen, IconPlus } from "../ui/Icons";
import type { ClaudeProfileRef } from "./bot-accounts";
import { BotChat } from "./BotChat";
import { BotPanel } from "./BotPanel";
import { BotProjectPicker, pickAndOpenProject } from "./BotProjectPicker";
import { BotTree } from "./BotTree";
import { AccountsUsagePanel } from "./BotsUsage";

function readProfiles(): ClaudeProfileRef[] {
  return loadClaudeAccountProfiles().map(({ id, name }) => ({ id, name }));
}

export const PANEL_OPEN_STORAGE_KEY = "head-terminal.bots.panel-open";

/** Below this width the settings panel is a drawer over the chat: tree,
 * chat at a readable width and the panel no longer fit side by side. */
const NARROW_WIDTH = 1150;
/** Below this, the tree narrows and the header buttons keep their icons. */
const COMPACT_WIDTH = 900;

/**
 * The view's own width, as classes. Not the window's: the viewer dock
 * beside it takes part of the window, and the view must fold its panel
 * when the dock leaves it too little room, as it does in a small window.
 */
function useWidthClasses(element: HTMLElement | null): string {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    if (!element || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const measured = entries[entries.length - 1]?.contentRect.width ?? element.clientWidth;
      // Parked off-screen it keeps its size; zero only while hidden.
      if (measured > 0) setWidth(measured);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  if (width === null) {
    return "";
  }
  return `${width < NARROW_WIDTH ? " bots-view--narrow" : ""}${
    width < COMPACT_WIDTH ? " bots-view--compact" : ""
  }`;
}

// Closed unless the user left it open: the chat is what the view is for.
function loadPanelOpen(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(PANEL_OPEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function savePanelOpen(open: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PANEL_OPEN_STORAGE_KEY, open ? "1" : "0");
    }
  } catch {
    // Not remembering it is harmless.
  }
}

/** Esc in a field of the open form would throw away what is half typed
 * there: it only closes the panel from elsewhere. */
function isEditingInPanel(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(target.closest(".bot-panel")) &&
    (target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement)
  );
}

/** No project yet: a project is a folder, and its team lives in the app. */
function NoProject({ onOpen, error }: { onOpen: () => void; error: string | null }) {
  return (
    <div className="bots-empty">
      <span className="bots-empty__icon">
        <IconBot size={22} />
      </span>
      <h2 className="bots-empty__title">{msg.bots.empty.title}</h2>
      <p className="bots-empty__body">{msg.bots.empty.body}</p>
      <div className="bots-empty__actions">
        <button
          type="button"
          className="bots-button bots-button--primary bots-button--large"
          onClick={onOpen}
        >
          <IconFolderOpen size={14} />
          <span>{msg.bots.empty.openFolder}</span>
        </button>
      </div>
      {error && (
        <div className="bots-alert bots-alert--danger" role="alert">
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

/** A project with no master yet: the one thing to do there. */
function NoTeam({ projectPath, onNewMaster }: { projectPath: string; onNewMaster: () => void }) {
  return (
    <div className="bots-view__placeholder">
      <div className="bots-empty">
        <h2 className="bots-empty__title">{msg.bots.empty.teamTitle}</h2>
        <p className="bots-empty__body">{msg.bots.empty.teamBody}</p>
        <span className="bots-empty__folder" title={projectPath}>
          <IconFolder size={12} />
          <span>{projectPath}</span>
        </span>
        <div className="bots-empty__actions">
          <button
            type="button"
            className="bots-button bots-button--primary bots-button--large"
            onClick={onNewMaster}
          >
            <IconPlus size={14} />
            <span>{msg.bots.view.newMaster}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The Bots view, one project (folder) at a time: the project picker and its
 * bot tree on the left, the selected bot's own chat in the middle, its
 * selected bot's settings on the right. Mounted the first time the user
 * opens it and kept mounted after, parked like the terminals, so the chat
 * keeps its scroll and its unsent text.
 */
export function BotsView({ active }: { active: boolean }) {
  useLocale();
  const init = useBotsStore((store) => store.init);
  const reload = useBotsStore((store) => store.reload);
  const state = useBotsStore((store) => store.state);
  const accounts = useBotsStore((store) => store.accounts);
  const loadError = useBotsStore((store) => store.loadError);
  const loading = useBotsStore((store) => store.loading);
  const activeProjectPath = useBotsStore((store) => store.activeProjectPath);
  const selectedBotId = useBotsStore((store) => store.selectedBotId);
  const draft = useBotsStore((store) => store.draft);
  const [profiles, setProfiles] = useState<ClaudeProfileRef[]>(readProfiles);
  const [panelOpen, setPanelOpenState] = useState(loadPanelOpen);
  const [openError, setOpenError] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [viewElement, setViewElement] = useState<HTMLDivElement | null>(null);
  const widthClasses = useWidthClasses(viewElement);

  useEffect(() => {
    init();
  }, [init]);

  const setPanelOpen = useCallback((open: boolean) => {
    setPanelOpenState(open);
    savePanelOpen(open);
  }, []);
  // Closing the form of a bot being created gives up on creating it: it
  // must not come back the next time the panel opens.
  const closePanel = useCallback(() => {
    setPanelOpen(false);
    if (useBotsStore.getState().draft) {
      useBotsStore.getState().cancelDraft();
    }
  }, [setPanelOpen]);

  // A profile created or renamed in Settings shows in the account picker
  // and the chips right away.
  useEffect(() => subscribeClaudeProfiles(() => setProfiles(readProfiles())), []);

  // Claude profiles live in Settings and a Codex login in a terminal: both
  // may have changed while the user was away, so coming back reads them.
  useEffect(() => {
    if (!active) {
      return;
    }
    setProfiles(readProfiles());
    void useBotsStore.getState().refreshAccounts();
    const frame = requestAnimationFrame(() => {
      const composer = composerRef.current;
      if (composer && !composer.disabled) {
        composer.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  // Esc closes the panel — not while a dictation listens (Esc cancels that)
  // nor from inside a field of the form (it would lose what is typed).
  useEffect(() => {
    if (!panelOpen || !active) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isEditingInPanel(event.target) ||
        useSessionStore.getState().voiceRecordingPaneId === BOTS_COMPOSER_VOICE_ID
      ) {
        return;
      }
      closePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, closePanel, panelOpen]);

  const selectedBot = findBot(state, selectedBotId);

  // Any bot opens its chat in the middle; the panel stays as the user left
  // it, now with that bot's settings.
  const selectBot = (id: string) => {
    useBotsStore.getState().selectBot(id);
  };
  // Creating needs the form: "+ Bot" and "+ Novo master" open the panel.
  const newBot = (parentId: string | null) => {
    useBotsStore.getState().startDraft(parentId);
    setPanelOpen(true);
  };
  const openProject = async () => {
    setOpenError(await pickAndOpenProject());
  };

  if (!state) {
    return (
      <div ref={setViewElement} className={`bots-view bots-view--status${widthClasses}`}>
        {loadError ? (
          <div className="bots-empty">
            <p className="bots-alert bots-alert--danger" role="alert">
              {msg.bots.view.loadFailed(loadError)}
            </p>
            <button
              type="button"
              className="bots-button"
              disabled={loading}
              onClick={() => void reload()}
            >
              {msg.bots.view.retry}
            </button>
          </div>
        ) : (
          <p className="bots-hint">{msg.bots.view.loading}</p>
        )}
      </div>
    );
  }

  if (state.projects.length === 0 || !activeProjectPath) {
    return (
      <div ref={setViewElement} className={`bots-view bots-view--status${widthClasses}`}>
        <NoProject onOpen={() => void openProject()} error={openError} />
      </div>
    );
  }

  const hasTeam = selectProjectMasters(state, activeProjectPath).length > 0;
  // Open, and with something to show: a bot's settings or a new one's form.
  const panelShown = panelOpen && Boolean(draft || selectedBot);

  return (
    <div
      ref={setViewElement}
      className={`bots-view${panelShown ? " bots-view--panel-open" : ""}${widthClasses}`}
    >
      <BotTree
        header={<BotProjectPicker state={state} activeProjectPath={activeProjectPath} />}
        projectPath={activeProjectPath}
        state={state}
        accounts={accounts}
        selectedBotId={selectedBotId}
        draft={draft}
        onSelect={selectBot}
        onNewBot={newBot}
        footer={<AccountsUsagePanel state={state} profiles={profiles} accounts={accounts} />}
      />
      <div className="bots-view__center">
        {selectedBot && hasTeam ? (
          <BotChat
            key={selectedBot.id}
            bot={selectedBot}
            state={state}
            profiles={profiles}
            accounts={accounts}
            composerRef={composerRef}
            active={active}
            panelOpen={panelShown}
            onTogglePanel={() => (panelShown ? closePanel() : setPanelOpen(true))}
          />
        ) : (
          <NoTeam projectPath={activeProjectPath} onNewMaster={() => newBot(null)} />
        )}
      </div>
      {panelShown && (
        <>
          <div className="bots-view__scrim" aria-hidden onClick={closePanel} />
          <aside className="bots-view__panel">
            <BotPanel
              state={state}
              accounts={accounts}
              profiles={profiles}
              projectPath={activeProjectPath}
              selectedBotId={selectedBotId}
              draft={draft}
              onClose={closePanel}
            />
          </aside>
        </>
      )}
    </div>
  );
}
