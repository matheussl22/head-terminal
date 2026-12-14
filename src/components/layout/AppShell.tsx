import { useCallback, useEffect, useRef, useState } from "react";

import { clearAgentSession } from "../../actions/clearAgentSession";
import {
  CLEAR_SHORTCUT,
  HARD_CLEAR_SHORTCUT,
} from "../../config/toolbar";
import {
  countTerminalStatuses,
  formatCloseWarning,
  formatWindowTitle,
} from "../../core/activity-utils";
import type { AgentSession } from "../../types/session";
import { checkpoint } from "../../core/logger";
import {
  flushPersistedWorkspace,
  workspaceFromStore,
} from "../../core/session-persistence";
import { useSessionStore } from "../../core/session-manager";
import { matchesShortcut } from "../../core/shortcuts";
import { getTerminal } from "../../core/terminal-registry";
import { isTerminalsViewShown, useViewModeStore } from "../../core/view-mode";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  useActivityNotifications,
  useKeyboardShortcuts,
  useRenameRequest,
} from "../../hooks/useAppShortcuts";
import { useGitContextWatchers } from "../../hooks/useGitContext";
import { useSessionHibernation } from "../../hooks/useSessionHibernation";
import { startRemoteBridge } from "../../core/remote-bridge";
import { startClaudeProfileSync } from "../../core/bots-profiles";
import { startPreviewBridge } from "../../core/preview-bridge";
import { startPreviewFollow } from "../../core/preview-follow";
import { BotsView } from "../bots/BotsView";
import { PreviewDock } from "../preview/PreviewDock";
import { AgentToolbar } from "./AgentToolbar";
import { CommandPalette } from "./CommandPalette";
import { SessionSidebar } from "./SessionSidebar";
import { HibernatedSessionPlaceholder } from "./HibernatedSessionPlaceholder";
import { SessionWorkspace } from "./SessionWorkspace";
import { SettingsDialog } from "./SettingsDialog";
import { IconPlus } from "../ui/Icons";
import { useTerminalStatusCounts } from "../ui/StatusDot";

/** Projects mode, a project with no session yet: what fills the canvas. */
function EmptyProject({
  name,
  cwd,
  onCreateSession,
}: {
  name: string;
  cwd?: string;
  onCreateSession: () => void;
}) {
  return (
    <div className="app-shell__empty-project">
      <strong>{msg.sidebar.projects.emptyTitle(name)}</strong>
      <span>{msg.sidebar.projects.emptyHint}</span>
      {cwd && <span className="app-shell__empty-project-folder">{cwd}</span>}
      <button type="button" className="session-sidebar__new" onClick={() => onCreateSession()}>
        <IconPlus size={12} />
        <span>{msg.sidebar.newSessionAria}</span>
      </button>
    </div>
  );
}

interface AppShellProps {
  sessions: AgentSession[];
  activeSessionId: string | null;
  onCreateSession: (projectId?: string) => void;
}

export function AppShell({
  sessions,
  activeSessionId,
  onCreateSession,
}: AppShellProps) {
  // The window title is set from an effect, not rendered: redo it on a switch.
  useLocale();
  const spawnedSessionIds = useSessionStore((state) => state.spawnedSessionIds);
  const projectsEnabled = useSessionStore((state) => state.projectsEnabled);
  const activeProject = useSessionStore((state) =>
    state.projects.find((project) => project.id === state.activeProjectId),
  );
  // By terminal, like the toolbar chips: two agents running in one session
  // are two, not one.
  const statusCounts = useTerminalStatusCounts();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchPaneId, setSearchPaneId] = useState<string | null>(null);
  const { renameSessionId, requestRename, clearRenameRequest } =
    useRenameRequest();

  useActivityNotifications();
  useGitContextWatchers(sessions);
  useSessionHibernation();
  useEffect(() => startRemoteBridge(), []);
  // Main needs the Claude profiles' names for the bots (see bots-profiles).
  useEffect(() => startClaudeProfileSync(), []);
  // What main asks the viewer to show (a master bot's open_preview, a page
  // opening a window), heard once, from both views.
  useEffect(() => startPreviewBridge(), []);
  // "Acompanhar": a file the bot on screen makes comes up in the viewer.
  useEffect(() => startPreviewFollow(), []);

  // Trocar de sessão/pane leva o foco do teclado direto ao terminal ativo —
  // sem isso, digitar após selecionar na sidebar ia para o void. Com a visão
  // Bots na frente, não: o terminal está estacionado fora da tela.
  const activePaneId = useSessionStore((state) => state.activePaneId);
  useEffect(() => {
    if (activePaneId && isTerminalsViewShown()) {
      getTerminal(activePaneId)?.terminal.focus();
    }
  }, [activePaneId]);

  // Terminais ⇄ Bots. The terminals are never unmounted nor resized by the
  // switch (see .app-shell__layer): only parked off-screen, like a hidden
  // session. The Bots view mounts the first time it is opened and then stays,
  // parked the same way, so its chat keeps its scroll and unsent text.
  const viewMode = useViewModeStore((state) => state.mode);
  const [botsMounted, setBotsMounted] = useState(viewMode === "bots");
  if (viewMode === "bots" && !botsMounted) {
    setBotsMounted(true);
  }
  const terminalsLayerRef = useRef<HTMLDivElement>(null);
  const firstViewRef = useRef(true);
  useEffect(() => {
    if (firstViewRef.current) {
      firstViewRef.current = false;
      return;
    }
    if (viewMode === "bots") {
      // `inert` already keeps the parked terminals from taking focus; this
      // drops the one they had, so no keystroke lands in a hidden pty.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && terminalsLayerRef.current?.contains(focused)) {
        focused.blur();
      }
      return;
    }
    const { activePaneId: paneId, markActivePaneSeen } = useSessionStore.getState();
    // Back on screen: a turn that ended there meanwhile is read now.
    markActivePaneSeen();
    if (paneId) {
      requestAnimationFrame(() => getTerminal(paneId)?.terminal.focus());
    }
  }, [viewMode]);

  useEffect(() => {
    checkpoint("js.app_shell.visible", {
      sessionCount: sessions.length,
      activeSessionId,
    });
  }, [activeSessionId, sessions.length]);

  useKeyboardShortcuts({
    onCreateSession,
    onCommandPalette: () => setPaletteOpen(true),
    onRenameSession: () => {
      if (activeSessionId) {
        requestRename(activeSessionId);
      }
    },
    onSearch: () => {
      const paneId = useSessionStore.getState().activePaneId;
      if (paneId) {
        setSearchPaneId(paneId);
      }
    },
    onCloseSearch: () => setSearchPaneId(null),
  });

  const windowTitle = formatWindowTitle(
    import.meta.env.DEV ? "Head Terminal (Dev)" : "Head Terminal",
    statusCounts,
  );
  useEffect(() => {
    void window.headTerminal.app.setTitle(windowTitle);
  }, [windowTitle]);

  useEffect(() => {
    const unlisten = window.headTerminal.app.onCloseRequested(() => {
      void (async () => {
        const state = useSessionStore.getState();
        // A terminal waiting on an approval is a turn stopped half-way:
        // closing kills it as surely as one still running.
        const warning = formatCloseWarning(
          countTerminalStatuses(state.sessions, state.paneRuntime, state.spawnedSessionIds),
        );
        if (warning) {
          const ok = await window.headTerminal.system.confirm({
            title: msg.app.closeWhileWorking.title,
            message: warning,
            detail: msg.app.closeWhileWorking.detail,
            confirmLabel: msg.app.closeWhileWorking.confirm,
            cancelLabel: msg.app.closeWhileWorking.cancel,
          });
          if (!ok) {
            window.headTerminal.app.respondToClose(false);
            return;
          }
        }
        try {
          await flushPersistedWorkspace(workspaceFromStore(state));
        } catch (error) {
          checkpoint("js.workspace.flush_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
          const closeWithoutSaving = await window.headTerminal.system.confirm({
            title: msg.app.closeSaveFailed.title,
            message: msg.app.closeSaveFailed.message,
            detail: msg.app.closeSaveFailed.detail,
            confirmLabel: msg.app.closeSaveFailed.confirm,
            cancelLabel: msg.app.closeSaveFailed.cancel,
          });
          if (!closeWithoutSaving) {
            window.headTerminal.app.respondToClose(false);
            return;
          }
        }
        window.headTerminal.app.respondToClose(true);
      })();
    });
    return unlisten;
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // /clear goes to the active terminal, which the Bots view hides.
      if (!isTerminalsViewShown()) {
        return;
      }
      if (matchesShortcut(event, HARD_CLEAR_SHORTCUT)) {
        event.preventDefault();
        clearAgentSession("hard");
        return;
      }

      if (matchesShortcut(event, CLEAR_SHORTCUT)) {
        event.preventDefault();
        clearAgentSession("soft");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleRenameRequest = useCallback(() => {
    if (activeSessionId) {
      requestRename(activeSessionId);
    }
    setPaletteOpen(false);
  }, [activeSessionId, requestRename]);

  return (
    <div className="app-shell">
      <AgentToolbar
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      <div className="app-shell__body">
        <div className="app-shell__views">
          <div
            ref={terminalsLayerRef}
            className={`app-shell__layer app-shell__terminals${
              viewMode === "terminals" ? "" : " app-shell__layer--parked"
            }`}
            inert={viewMode !== "terminals"}
          >
            <SessionSidebar
              sessions={sessions}
              onCreateSession={onCreateSession}
              renameSessionId={renameSessionId}
              onRenameComplete={clearRenameRequest}
              onRenameRequest={requestRename}
            />
            <main className="app-shell__main">
              {projectsEnabled && activeSessionId === null && activeProject && (
                <EmptyProject
                  name={activeProject.name}
                  cwd={activeProject.cwd}
                  onCreateSession={onCreateSession}
                />
              )}
              {sessions.map((session) => (
                <SessionWorkspace
                  key={session.id}
                  session={session}
                  isVisible={session.id === activeSessionId}
                  shouldSpawn={Boolean(spawnedSessionIds[session.id])}
                  searchPaneId={searchPaneId}
                  onCloseSearch={() => setSearchPaneId(null)}
                />
              ))}
              {activeSessionId && !spawnedSessionIds[activeSessionId] && (
                <HibernatedSessionPlaceholder sessionId={activeSessionId} />
              )}
            </main>
          </div>
          {botsMounted && (
            <div
              className={`app-shell__layer app-shell__bots${
                viewMode === "bots" ? "" : " app-shell__layer--parked"
              }`}
              inert={viewMode !== "bots"}
            >
              <BotsView active={viewMode === "bots"} />
            </div>
          )}
        </div>
        <PreviewDock />
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onRenameRequest={handleRenameRequest}
        onSettingsRequest={() => {
          setPaletteOpen(false);
          setSettingsOpen(true);
        }}
      />

      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
