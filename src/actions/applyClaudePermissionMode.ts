import { confirmInApp } from "../core/confirm-dialog";
import { logEvent } from "../core/logger";
import { collectPaneIds } from "../core/session-layout";
import { useSessionStore } from "../core/session-manager";
import { msg } from "../i18n";

/**
 * Claude panes running right now: spawned, awake, and still on Claude (not
 * on the shell it fell back to). A hibernated session picks the new mode up
 * by itself when it wakes, since the flag is read at spawn.
 */
export function liveClaudePaneIds(): string[] {
  const state = useSessionStore.getState();
  return state.sessions
    .filter(
      (session) =>
        session.agentProfileId === "claude"
        && state.spawnedSessionIds[session.id]
        && !state.hibernatedSessions[session.id],
    )
    .flatMap((session) => collectPaneIds(session.layout))
    .filter((paneId) => state.paneRuntime[paneId]?.activity !== "agent_fallback");
}

/** Respawns the pane on the conversation it is on, or fresh if it has none. */
function respawn(paneId: string): void {
  const store = useSessionStore.getState();
  const anchor = store.paneResumeAnchors[paneId];
  if (anchor) {
    store.resumePane(paneId, anchor);
  } else {
    store.restartPane(paneId, { continueConversation: false });
  }
}

/** A pane in the middle of a turn restarts once the turn is over. */
function respawnWhenNotWorking(paneId: string): void {
  if (useSessionStore.getState().paneRuntime[paneId]?.activity !== "working") {
    respawn(paneId);
    return;
  }
  const unsubscribe = useSessionStore.subscribe((state) => {
    const stillThere = state.sessions.some((session) =>
      collectPaneIds(session.layout).includes(paneId),
    );
    if (!stillThere) {
      unsubscribe();
      return;
    }
    if (state.paneRuntime[paneId]?.activity !== "working") {
      unsubscribe();
      respawn(paneId);
    }
  });
}

/**
 * After the permission-mode setting changes: offer to restart the Claude
 * panes already open so they run in the new mode, each resuming its own
 * conversation.
 */
export async function applyClaudePermissionModeToOpenPanes(): Promise<void> {
  const paneIds = liveClaudePaneIds();
  if (paneIds.length === 0) {
    return;
  }
  const confirmed = await confirmInApp({
    title: msg.settings.claudeBypassRestartTitle,
    message: msg.settings.claudeBypassRestartMessage(paneIds.length),
    detail: msg.settings.claudeBypassRestartDetail,
    confirmLabel: msg.settings.claudeBypassRestartConfirm,
    cancelLabel: msg.settings.claudeBypassRestartCancel,
  });
  if (!confirmed) {
    return;
  }
  logEvent("info", "claude.permission_mode_restart", { panes: paneIds.length });
  for (const paneId of paneIds) {
    respawnWhenNotWorking(paneId);
  }
}
