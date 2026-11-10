import { confirmInApp } from "../core/confirm-dialog";
import { logEvent } from "../core/logger";
import { collectPaneIds } from "../core/session-layout";
import { resolvePaneClaudeBypass, useSessionStore } from "../core/session-manager";
import { msg } from "../i18n";

type SessionState = ReturnType<typeof useSessionStore.getState>;

/**
 * A Claude pane running right now (spawned, awake, and still on Claude, not
 * on the shell it fell back to) whose process was started in a mode other
 * than the one it is set to. A hibernated session picks the mode up by itself
 * when it wakes, since the flag is read at spawn.
 */
function isOutOfMode(state: SessionState, paneId: string): boolean {
  const session = state.sessions.find((candidate) =>
    collectPaneIds(candidate.layout).includes(paneId),
  );
  if (
    !session
    || session.agentProfileId !== "claude"
    || !state.spawnedSessionIds[session.id]
    || state.hibernatedSessions[session.id]
  ) {
    return false;
  }
  const runtime = state.paneRuntime[paneId];
  return (
    runtime?.activity !== "agent_fallback"
    && runtime?.claudeBypass !== resolvePaneClaudeBypass(state, paneId)
  );
}

/** Claude panes whose process runs in a mode other than their own. */
export function claudePanesOutOfMode(): string[] {
  const state = useSessionStore.getState();
  return state.sessions
    .flatMap((session) => collectPaneIds(session.layout))
    .filter((paneId) => isOutOfMode(state, paneId));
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

/** Panes already waiting for their turn to end, so flipping the mode twice
 * mid-turn doesn't queue two restarts. */
const waitingForTurnEnd = new Set<string>();

/**
 * Restarts the pane into the mode it is set to. A pane in the middle of a
 * turn restarts once the turn is over; by then the mode may have been
 * flipped back, and then it doesn't restart at all.
 */
function respawnIntoMode(paneId: string): void {
  const state = useSessionStore.getState();
  if (waitingForTurnEnd.has(paneId) || !isOutOfMode(state, paneId)) {
    return;
  }
  if (state.paneRuntime[paneId]?.activity !== "working") {
    respawn(paneId);
    return;
  }
  waitingForTurnEnd.add(paneId);
  const unsubscribe = useSessionStore.subscribe((next) => {
    const stillThere = next.sessions.some((session) =>
      collectPaneIds(session.layout).includes(paneId),
    );
    if (stillThere && next.paneRuntime[paneId]?.activity === "working") {
      return;
    }
    waitingForTurnEnd.delete(paneId);
    unsubscribe();
    if (stillThere && isOutOfMode(next, paneId)) {
      respawn(paneId);
    }
  });
}

/**
 * The pane header's toggle: flips "permissão total" for this terminal alone
 * and restarts it on the same conversation so its Claude runs that way.
 */
export function togglePaneClaudeBypass(paneId: string): void {
  const store = useSessionStore.getState();
  const enabled = !resolvePaneClaudeBypass(store, paneId);
  store.setPaneClaudeBypass(paneId, enabled);
  logEvent("info", "claude.pane_permission_mode", { paneId, bypass: enabled });
  respawnIntoMode(paneId);
}

/**
 * After the permission-mode setting changes: offer to restart the Claude
 * panes it changed (a pane with its own pick is left alone) so they run in
 * the new mode, each resuming its own conversation.
 */
export async function applyClaudePermissionModeToOpenPanes(): Promise<void> {
  const paneIds = claudePanesOutOfMode();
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
    respawnIntoMode(paneId);
  }
}
