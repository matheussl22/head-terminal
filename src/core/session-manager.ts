import { create } from "zustand";

import type { RunningAgent } from "../../electron/types/api";
import type { BlockedReason, PaneActivity, PaneBlock } from "../types/activity";
import {
  closePaneInLayout,
  collectPaneIds,
  createInitialLayout,
  createPaneId,
  equalizeLayout,
  findPaneNode,
  mapPaneNodes,
  movePaneInLayout,
  resolvePaneCwd,
  type PaneDropZone,
  setPaneClaudeBypassInLayout,
  setPaneCwdInLayout,
  setPaneWorktreeInLayout,
  splitPaneInLayout,
  updateSplitRatioInLayout,
} from "./session-layout";
import {
  flushPersistedWorkspace,
  schedulePersistedWorkspace,
  workspaceFromStore,
} from "./session-persistence";
import { logEvent } from "./logger";
import { gitContextsEqual } from "./git-context-utils";
import type { MinimizedPane } from "./minimized-panes";
import { samePath } from "./path-utils";
import { isTerminalsViewShown } from "./view-mode";
import {
  loadClaudeBypassPermissions,
  loadProjectsEnabled,
  loadProjectsView,
  loadRunEverything,
  saveClaudeBypassPermissions,
  saveProjectsEnabled,
  saveProjectsView,
  saveRunEverything,
  type ProjectsView,
} from "./ui-preferences";
import { msg } from "../i18n";
import type { GitContext } from "../types/git-context";
import type {
  AgentSession,
  Project,
  SessionStatus,
  SplitDirection,
  WorktreeRef,
} from "../types/session";

export interface PaneRuntime {
  status: SessionStatus;
  activity: PaneActivity;
  activitySince: number;
  restartAttempts: number;
  /** % de contexto restante reportado pelo agent no output (0-100). */
  contextPercent?: number;
  /** Why the pane is "waiting_input" — set only while it is. */
  blockedReason?: BlockedReason;
  /** What it is blocked on, when the agent said so (e.g. the tool name of a
   * permission request: "Bash", "Write"). Display only. */
  blockedDetail?: string;
  /** What exactly it is blocked on, when the agent said so: the question,
   * the command, the file. Display only (notifications). */
  blockedText?: string;
  /** The agent finished a turn while nobody was looking at this pane (other
   * session, other pane focused, window in the background, minimized). The
   * UI shows "Concluído" until the user looks at it — focuses the pane or
   * types into it — or the agent goes back to work. */
  doneAt?: number;
  /** "agent_fallback" only: the exit code the agent left with. 0 is the user
   * leaving on purpose (/exit, Ctrl+C twice), not a crash. */
  agentExitCode?: number;
  /** An agent CLI the user started inside this pane — `claude` typed in a
   * shell — for as long as it runs. Never persisted. */
  runningAgent?: RunningAgent;
  /** Claude panes: whether this pane's process was started with "permissão
   * total". The flag is read only at spawn, so this can lag behind what the
   * pane is set to (see resolvePaneClaudeBypass) until it restarts. */
  claudeBypass?: boolean;
}

/** Custom conversation names are keyed by CLI session id, and those ids are
 * never reused, so the map would otherwise grow for the life of the app.
 * Object key order is insertion order, so the oldest entries drop first. */
const MAX_CONVERSATION_LABELS = 500;
export const CONVERSATION_LABEL_MAX_LENGTH = 120;

function pruneConversationLabels(
  labels: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(labels);
  if (entries.length <= MAX_CONVERSATION_LABELS) {
    return labels;
  }
  return Object.fromEntries(entries.slice(-MAX_CONVERSATION_LABELS));
}

function normalizeConversationLabel(label: string): string {
  return label.replace(/\s+/gu, " ").trim().slice(0, CONVERSATION_LABEL_MAX_LENGTH);
}

export function createPaneRuntime(): PaneRuntime {
  return {
    status: "starting",
    activity: "starting",
    activitySince: Date.now(),
    restartAttempts: 0,
  };
}

/** The sessions the sidebar shows and ⌘1–9 / Ctrl+Tab go through, in its
 * order: all of them; in projects mode only the active project's, or — in the
 * grouped view — project by project, without the folded ones. */
export function sessionsInView(state: {
  sessions: AgentSession[];
  projectsEnabled: boolean;
  projectsView: ProjectsView;
  projects: Project[];
  activeProjectId: string | null;
}): AgentSession[] {
  if (!state.projectsEnabled) {
    return state.sessions;
  }
  if (state.projectsView === "single") {
    return state.sessions.filter((session) => session.projectId === state.activeProjectId);
  }
  return state.projects
    .filter((project) => !project.collapsed)
    .flatMap((project) =>
      state.sessions.filter((session) => session.projectId === project.id),
    );
}

/** Grouped view: unfolds the project, so the session taking the screen is
 * one the sidebar shows. */
function withExpanded(projects: Project[], projectId: string | undefined): Project[] {
  if (!projectId || !projects.some((project) => project.id === projectId && project.collapsed)) {
    return projects;
  }
  return projects.map((project) => {
    if (project.id !== projectId) {
      return project;
    }
    const { collapsed: _folded, ...unfolded } = project;
    return unfolded;
  });
}

/**
 * Projects mode needs every session in a project: makes sure one exists (the
 * first one is created for the sessions already there) and gives each session
 * without a known project the active one, or the first. Done once, when the
 * mode turns on or the workspace loads, so a session never moves on its own
 * later when projects are reordered or removed.
 */
function withProjectsNormalized(
  sessions: AgentSession[],
  projects: Project[],
  activeProjectId: string | null,
): { sessions: AgentSession[]; projects: Project[]; activeProjectId: string } {
  const ensured =
    projects.length > 0
      ? projects
      : [{ id: crypto.randomUUID(), name: msg.core.projects.defaultName }];
  const known = new Set(ensured.map((project) => project.id));
  const fallback =
    activeProjectId && known.has(activeProjectId) ? activeProjectId : ensured[0].id;
  let changed = false;
  const assigned = sessions.map((session) => {
    if (session.projectId && known.has(session.projectId)) {
      return session;
    }
    changed = true;
    return { ...session, projectId: fallback };
  });
  return {
    sessions: changed ? assigned : sessions,
    projects: ensured,
    activeProjectId: fallback,
  };
}

/** Notes the session a project is showing, to come back to it later. */
function withLastSession(projects: Project[], session: AgentSession | null): Project[] {
  const projectId = session?.projectId;
  if (!session || !projectId) {
    return projects;
  }
  const project = projects.find((item) => item.id === projectId);
  if (!project || project.lastSessionId === session.id) {
    return projects;
  }
  return projects.map((item) =>
    item.id === projectId ? { ...item, lastSessionId: session.id } : item,
  );
}

/** The session to show for a project: the one it showed last, its first, or
 * none at all. */
function projectSessionToShow(
  sessions: AgentSession[],
  projects: Project[],
  projectId: string,
): AgentSession | null {
  const inProject = sessions.filter((session) => session.projectId === projectId);
  const last = projects.find((project) => project.id === projectId)?.lastSessionId;
  return inProject.find((session) => session.id === last) ?? inProject[0] ?? null;
}

interface SessionStore {
  sessions: AgentSession[];
  activeSessionId: string | null;
  activePaneId: string | null;
  paneRestartKeys: Record<string, number>;
  paneRuntime: Record<string, PaneRuntime>;
  ptyWriters: Record<string, (data: string) => void>;
  voiceRecordingPaneId: string | null;
  voiceTranscribingPaneId: string | null;
  runEverything: boolean;
  /** Settings → "Claude com permissão total": what a Claude pane starts with
   * unless it has its own pick (PaneLayoutNode.claudeBypassPermissions). */
  claudeBypassDefault: boolean;
  spawnedSessionIds: Record<string, boolean>;
  restoredPaneIds: Record<string, boolean>;
  /** CLI session id to resume, set only via `resumePane` (dropdown pick). */
  paneResumeSessionIds: Record<string, string>;
  /** paneId -> last known CLI session id, persisted across app restarts so
   * `hydrateWorkspace` can `--resume` each pane's own conversation instead
   * of a blanket `--continue` that collides whenever panes share a cwd. */
  paneResumeAnchors: Record<string, string>;
  /** CLI session id -> name the user gave that conversation. Persisted, so a
   * conversation keeps its name across restarts and in the resume dropdown. */
  conversationLabels: Record<string, string>;
  /** CLI session id -> title derived from the agent's transcript. Cache only:
   * refilled from disk on demand, never persisted. */
  conversationTitles: Record<string, string>;
  /** paneId -> name typed before the pane's CLI session id was known. Promoted
   * onto `conversationLabels` as soon as the anchor shows up. */
  pendingConversationLabels: Record<string, string>;
  sessionGitContext: Record<string, GitContext>;
  paneGitContext: Record<string, GitContext>;
  /** sessionId -> pane shown alone in the canvas ("zoom"). View state only:
   * the other panes stay mounted and live, parked off-screen at the size
   * they already had, so nothing restarts and no pty is resized. Not
   * persisted — a restart comes back with every terminal visible. */
  maximizedPaneIds: Record<string, string>;
  /** paneId -> terminal minimized into its session's dock. View state only,
   * like the zoom: the pane stays mounted and live, parked off-screen, and
   * its pty is not told the canvas changed. Not persisted — a restart comes
   * back with every terminal visible. */
  minimizedPanes: Record<string, MinimizedPane>;
  /** sessionId -> when its terminals were put to sleep (see
   * session-hibernation.ts). Such a session is back to the never-opened
   * state — its processes and terminals are gone, each pane set to resume
   * its own conversation — and wakes when selected. Not persisted: after a
   * restart every session but the active one starts that way anyway. */
  hibernatedSessions: Record<string, number>;
  /** Projects mode (a setting, off by default): every session belongs to a
   * project and only the active project's sessions are on screen. Off, the
   * projects are kept but nothing reads them. */
  projectsEnabled: boolean;
  /** One project on screen behind a switcher, or all of them in the sidebar,
   * each folding under its header. */
  projectsView: ProjectsView;
  projects: Project[];
  activeProjectId: string | null;
  addSession: (session: AgentSession) => void;
  hydrateWorkspace: (
    sessions: AgentSession[],
    activeSessionId: string | null,
    activePaneId: string | null,
    paneResumeAnchors?: Record<string, string>,
    conversationLabels?: Record<string, string>,
    projectState?: { projects: Project[]; activeProjectId: string | null },
  ) => void;
  setProjectsEnabled: (enabled: boolean) => void;
  setProjectsView: (view: ProjectsView) => void;
  /** Grouped view: folds or unfolds the project's sessions under its header. */
  toggleProjectCollapsed: (projectId: string) => void;
  /** Creates a project and shows it — empty, until a session is created in
   * it — unless `activate` is false. Returns its id. */
  addProject: (name: string, cwd?: string, options?: { activate?: boolean }) => string;
  renameProject: (projectId: string, name: string) => void;
  /** Where the project's new sessions open; `undefined` goes back to the
   * app's default folder. */
  setProjectCwd: (projectId: string, cwd: string | undefined) => void;
  /** Only an empty project can go, and never the last one: false when
   * refused. */
  removeProject: (projectId: string) => boolean;
  /** Shows the project with the session it was showing, its first one, or
   * none when it is empty. */
  setActiveProjectId: (projectId: string) => void;
  /** Moves the session with everything it has — panes, processes,
   * conversations — to the end of the project's list. The screen stays on the
   * project it shows: a session moved out of it while on screen gives its
   * place to another of the project's. */
  moveSessionToProject: (sessionId: string, projectId: string) => void;
  setActiveSessionId: (sessionId: string) => void;
  setActivePaneId: (paneId: string) => void;
  renameSession: (sessionId: string, title: string) => void;
  updateSessionAgent: (sessionId: string, agentProfileId: string) => void;
  updateSessionCwd: (sessionId: string, cwd: string) => void;
  /** Moves one terminal to another folder and restarts only that terminal.
   * The session's own `cwd` stays the default for the other panes. */
    updatePaneCwd: (paneId: string, cwd: string) => void;
  /** Muda a sessão inteira para a árvore isolada recém-criada: vira o `cwd`
   * padrão, os terminais que tinham pasta própria voltam a segui-lo, e todos
   * reiniciam lá. */
  adoptSessionWorktree: (sessionId: string, worktree: WorktreeRef) => void;
  /** O mesmo para um terminal só: ele passa a rodar na sua própria árvore, e é
   * o único que reinicia. Os vizinhos ficam onde estão. */
  adoptPaneWorktree: (paneId: string, worktree: WorktreeRef) => void;
  setRunEverything: (enabled: boolean) => void;
  setClaudeBypassDefault: (enabled: boolean) => void;
  /** This terminal's own "permissão total" pick. Picking what Settings
   * already gives drops the pick, so the pane follows Settings again. Only
   * saves it: the running process gets it when it restarts. */
  setPaneClaudeBypass: (paneId: string, enabled: boolean) => void;
  /** What the pane's process was spawned with (PaneRuntime.claudeBypass). */
  notePaneClaudeBypass: (paneId: string, enabled: boolean) => void;
  removeSession: (sessionId: string) => void;
  reorderSessions: (fromIndex: number, toIndex: number) => void;
  togglePinSession: (sessionId: string) => void;
  splitActivePane: (direction: SplitDirection) => void;
  /** Split this exact pane, whichever session it belongs to. The pane header
   * offers it so the user divides the terminal under the cursor, not
   * whichever one happens to hold focus. */
  splitPane: (paneId: string, direction: SplitDirection) => void;
  closePane: (paneId: string) => void;
  /** Leva um terminal, arrastado pelo cabeçalho, para um lado de outro da
   * mesma sessão (ou troca os dois de lugar). Ninguém reinicia: o terminal só
   * muda de posição. */
  movePane: (sourcePaneId: string, targetPaneId: string, zone: PaneDropZone) => void;
  /** Shows this pane alone in the space the session's terminals already
   * occupy, or brings the others back when it is the one maximized. */
  toggleMaximizedPane: (paneId: string) => void;
  toggleMaximizedActivePane: () => void;
  /** Takes this terminal off the session's canvas — the others take its room
   * — while its agent keeps running. */
  minimizePane: (paneId: string) => void;
  /** Puts a minimized terminal back where it was and makes it the active one.
   * It also brings out a pane parked behind a zoomed sibling, so it is the
   * one step that shows any pane, wherever it is (see revealPane). */
  restorePane: (paneId: string) => void;
  updateSplitRatio: (
    sessionId: string,
    path: number[],
    ratio: number,
    options?: { persist?: boolean },
  ) => void;
  /** Gives the session's panes on the canvas even room: the panes of a row
   * the same width, those of a column the same height (see equalizeLayout).
   * Minimized panes are left out of the count. */
  equalizeSessionLayout: (sessionId: string) => void;
  /** Stops every terminal of a session, keeping what is needed to bring each
   * pane back on its own conversation. False when there was nothing to stop. */
  hibernateSession: (sessionId: string) => boolean;
  /** Starts a session's terminals without putting it on screen. */
  wakeSession: (sessionId: string) => void;
  restartPane: (
    paneId: string,
    options?: { continueConversation?: boolean },
  ) => void;
  resumePane: (paneId: string, sessionId: string) => void;
  /** Best-effort auto-detected anchor (see pane-resume-anchor.ts) — records
   * which CLI session id a pane's conversation actually landed on, without
   * forcing an immediate --resume the way `resumePane` does. */
  notePaneResumeAnchor: (paneId: string, sessionId: string) => void;
  /** Drops a pane's anchor without restarting it — for when the CLI refused
   * to resume that conversation, so neither the header nor the next app
   * launch should keep pointing at it. */
  clearPaneResumeAnchor: (paneId: string) => void;
  /** Renames one CLI conversation by its id (an entry of the resume list).
   * An empty name clears the custom label and falls back to the transcript
   * title. */
  setConversationLabel: (cliSessionId: string, label: string) => void;
  /** Renames whatever conversation a pane is on. Before the pane's CLI
   * session id is known the name is parked on the pane and promoted later,
   * so naming a just-spawned conversation is never rejected. */
  setPaneConversationLabel: (paneId: string, label: string) => void;
  /** Feeds the transcript-title cache from a resume-list lookup. */
  noteConversationTitles: (
    entries: Array<{ id: string; title: string }>,
  ) => void;
  restartTargetPanes: () => void;
  restartSessionPanes: (sessionId: string) => void;
  updatePaneStatus: (paneId: string, status: SessionStatus) => void;
  /** What the pane's ActivityDetector says it is doing. `blocked` is kept only
   * with "waiting_input", `agentExitCode` only with "agent_fallback". */
  updatePaneActivity: (
    paneId: string,
    activity: PaneActivity,
    blocked?: PaneBlock,
    options?: { agentExitCode?: number },
  ) => void;
  /** The user typed into the pane (or brought it back from the dock): a
   * finished turn is no longer news ("Concluído" goes back to "Pronto"). */
  markPaneSeen: (paneId: string) => void;
  /** The window came back to the front: the focused pane is being looked at
   * again — but only if it is actually on screen. One in the dock or parked
   * behind a zoomed sibling keeps its "Concluído". */
  markActivePaneSeen: () => void;
  updatePaneContext: (paneId: string, contextPercent: number) => void;
  updatePaneRunningAgent: (paneId: string, agent: RunningAgent | null) => void;
  registerPtyWriter: (paneId: string, write: (data: string) => void) => void;
  unregisterPtyWriter: (paneId: string) => void;
  setVoiceRecordingPaneId: (paneId: string | null) => void;
  setVoiceTranscribingPaneId: (paneId: string | null) => void;
  setSessionGitContext: (sessionId: string, context: GitContext) => void;
  mergeSessionGitContext: (
    sessionId: string,
    partial: Partial<GitContext>,
  ) => void;
  setPaneGitContext: (paneId: string, context: GitContext) => void;
  mergePaneGitContext: (
    paneId: string,
    partial: Partial<GitContext>,
  ) => void;
  getActiveSession: () => AgentSession | null;
  getTargetPaneIds: () => string[];
}

/** The session's panes still on its canvas, in layout order. */
function visiblePaneIds(
  layout: AgentSession["layout"],
  minimizedPanes: Record<string, MinimizedPane>,
): string[] {
  return collectPaneIds(layout).filter((paneId) => !minimizedPanes[paneId]);
}

/** The pane shown alone in the session's canvas, if a zoom is in effect: it
 * must still be one of the session's panes and not be in the dock. */
function zoomedPaneOf(
  layout: AgentSession["layout"],
  zoomedPaneId: string | undefined,
  minimizedPanes: Record<string, MinimizedPane>,
): string | null {
  return zoomedPaneId &&
    !minimizedPanes[zoomedPaneId] &&
    collectPaneIds(layout).includes(zoomedPaneId)
    ? zoomedPaneId
    : null;
}

/** The pane the keyboard lands on when a session gets the focus without one
 * of its own panes already having it: the zoomed one when there is a zoom
 * (its siblings are parked out of sight), otherwise the first one on screen. */
function firstPaneOnScreen(
  layout: AgentSession["layout"],
  minimizedPanes: Record<string, MinimizedPane>,
  zoomedPaneId?: string,
): string | null {
  return (
    zoomedPaneOf(layout, zoomedPaneId, minimizedPanes) ??
    visiblePaneIds(layout, minimizedPanes)[0] ??
    collectPaneIds(layout)[0] ??
    null
  );
}

function syncActivePane(
  session: AgentSession | null,
  currentPaneId: string | null,
  minimizedPanes: Record<string, MinimizedPane>,
  maximizedPaneIds: Record<string, string>,
): string | null {
  if (!session) {
    return null;
  }

  const paneIds = collectPaneIds(session.layout);
  const zoomed = zoomedPaneOf(
    session.layout,
    maximizedPaneIds[session.id],
    minimizedPanes,
  );
  // A pane of the session keeps the keyboard, unless a zoomed sibling has it
  // parked where nobody can see it.
  if (
    currentPaneId &&
    paneIds.includes(currentPaneId) &&
    (!zoomed || zoomed === currentPaneId)
  ) {
    return currentPaneId;
  }

  return firstPaneOnScreen(
    session.layout,
    minimizedPanes,
    maximizedPaneIds[session.id],
  );
}

/** A copy without `key` — the same object when it was not there. */
function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) {
    return record;
  }
  const next = { ...record };
  delete next[key];
  return next;
}

function sessionHasPane(session: AgentSession, paneId: string): boolean {
  return collectPaneIds(session.layout).includes(paneId);
}

/** Whether this Claude pane is set to run with "permissão total": its own
 * pick, else the default from Settings. Read at spawn; what the running
 * process actually has is PaneRuntime.claudeBypass. */
export function resolvePaneClaudeBypass(
  state: Pick<SessionStore, "sessions" | "claudeBypassDefault">,
  paneId: string,
): boolean {
  for (const session of state.sessions) {
    const pane = findPaneNode(session.layout, paneId);
    if (pane) {
      return pane.claudeBypassPermissions ?? state.claudeBypassDefault;
    }
  }
  return state.claudeBypassDefault;
}

/**
 * The pane is on its session's canvas: not minimized into the dock and not
 * parked behind a zoomed sibling. It says nothing about which session is on
 * screen or whether the window is in front — see isPaneWatched for that.
 * Only a pane on screen can have its "Concluído" read by focusing it.
 */
export function isPaneOnScreen(
  state: Pick<SessionStore, "sessions" | "minimizedPanes" | "maximizedPaneIds">,
  paneId: string,
): boolean {
  if (state.minimizedPanes[paneId]) {
    return false;
  }
  const session = state.sessions.find((item) => sessionHasPane(item, paneId));
  if (!session) {
    return false;
  }
  const zoomed = state.maximizedPaneIds[session.id];
  return !zoomed || zoomed === paneId;
}

function logSpawnState(
  event: string,
  sessionId: string | null,
  spawnedSessionIds: Record<string, boolean>,
  meta?: Record<string, unknown>,
): void {
  logEvent("info", event, {
    sessionId,
    spawned: sessionId ? Boolean(spawnedSessionIds[sessionId]) : false,
    spawnedSessionIds: Object.keys(spawnedSessionIds),
    ...meta,
  });
}

function checkpointSessionSpawn(sessionId: string | null): void {
  if (!sessionId) {
    return;
  }
  logEvent("info", "js.session.spawn_scheduled", { sessionId });
}

function persistWorkspaceState(
  state: SessionStore,
  options?: { immediate?: boolean },
): void {
  const workspace = workspaceFromStore({
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    activePaneId: state.activePaneId,
    paneResumeAnchors: state.paneResumeAnchors,
    conversationLabels: state.conversationLabels,
    projects: state.projects,
    activeProjectId: state.activeProjectId,
  });

  if (options?.immediate) {
    void flushPersistedWorkspace(workspace).catch(() => undefined);
    return;
  }

  schedulePersistedWorkspace(workspace);
}

function cleanupPaneState(
  state: SessionStore,
  paneIds: string[],
): Pick<
  SessionStore,
  | "paneRuntime"
  | "ptyWriters"
  | "paneRestartKeys"
  | "paneGitContext"
  | "paneResumeSessionIds"
  | "paneResumeAnchors"
  | "pendingConversationLabels"
  | "minimizedPanes"
> {
  const paneRuntime = { ...state.paneRuntime };
  const ptyWriters = { ...state.ptyWriters };
  const paneRestartKeys = { ...state.paneRestartKeys };
  const paneGitContext = { ...state.paneGitContext };
  const paneResumeSessionIds = { ...state.paneResumeSessionIds };
  const paneResumeAnchors = { ...state.paneResumeAnchors };
  const pendingConversationLabels = { ...state.pendingConversationLabels };
  const minimizedPanes = { ...state.minimizedPanes };

  for (const paneId of paneIds) {
    delete paneRuntime[paneId];
    delete ptyWriters[paneId];
    delete paneRestartKeys[paneId];
    delete paneGitContext[paneId];
    delete paneResumeSessionIds[paneId];
    delete paneResumeAnchors[paneId];
    delete pendingConversationLabels[paneId];
    delete minimizedPanes[paneId];
  }

  return {
    paneRuntime,
    ptyWriters,
    paneRestartKeys,
    paneGitContext,
    paneResumeSessionIds,
    paneResumeAnchors,
    pendingConversationLabels,
    minimizedPanes,
  };
}

function resetPaneRuntime(
  runtime: Record<string, PaneRuntime>,
  paneId: string,
): Record<string, PaneRuntime> {
  return {
    ...runtime,
    [paneId]: {
      ...(runtime[paneId] ?? createPaneRuntime()),
      status: "starting",
      activity: "starting",
      activitySince: Date.now(),
      // A fresh process owes nothing the previous one left pending.
      blockedReason: undefined,
      blockedDetail: undefined,
      blockedText: undefined,
      doneAt: undefined,
      agentExitCode: undefined,
      runningAgent: undefined,
    },
  };
}

/** The window is on screen and has the keyboard. Without a DOM (tests) the
 * user is assumed to be there. */
function isWindowAttended(): boolean {
  if (typeof document === "undefined") {
    return true;
  }
  if (document.visibilityState === "hidden") {
    return false;
  }
  return typeof document.hasFocus !== "function" || document.hasFocus();
}

/** Someone is looking at this pane right now: it is the focused pane of the
 * session on screen, not minimized or hidden behind a zoomed sibling, the
 * terminals are not parked behind the Bots view, and the window itself is in
 * front of the user. */
function isPaneWatched(state: SessionStore, paneId: string): boolean {
  if (state.activePaneId !== paneId || !isTerminalsViewShown()) {
    return false;
  }
  const session = state.sessions.find((item) => item.id === state.activeSessionId);
  if (!session || !sessionHasPane(session, paneId)) {
    return false;
  }
  return isPaneOnScreen(state, paneId) && isWindowAttended();
}

/** Drops a pane's "Concluído" — returns the same map when there is none. */
function clearDoneAt(
  runtime: Record<string, PaneRuntime>,
  paneId: string | null,
): Record<string, PaneRuntime> {
  const current = paneId ? runtime[paneId] : undefined;
  if (!paneId || !current || current.doneAt === undefined) {
    return runtime;
  }
  return { ...runtime, [paneId]: { ...current, doneAt: undefined } };
}

/** The keyboard moved to `paneId`: its "Concluído" is read — as long as the
 * pane is on screen for the user to actually see. One in the dock or parked
 * behind a zoomed sibling keeps it until it is shown. */
function clearDoneAtIfOnScreen(
  runtime: Record<string, PaneRuntime>,
  view: Pick<SessionStore, "sessions" | "minimizedPanes" | "maximizedPaneIds">,
  paneId: string | null,
): Record<string, PaneRuntime> {
  return paneId && isPaneOnScreen(view, paneId)
    ? clearDoneAt(runtime, paneId)
    : runtime;
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  activePaneId: null,
  paneRestartKeys: {},
  paneRuntime: {},
  ptyWriters: {},
  voiceRecordingPaneId: null,
  voiceTranscribingPaneId: null,
  runEverything: loadRunEverything(),
  claudeBypassDefault: loadClaudeBypassPermissions(),
  spawnedSessionIds: {},
  restoredPaneIds: {},
  paneResumeSessionIds: {},
  paneResumeAnchors: {},
  conversationLabels: {},
  conversationTitles: {},
  pendingConversationLabels: {},
  sessionGitContext: {},
  paneGitContext: {},
  maximizedPaneIds: {},
  minimizedPanes: {},
  hibernatedSessions: {},
  projectsEnabled: loadProjectsEnabled(),
  projectsView: loadProjectsView(),
  projects: [],
  activeProjectId: null,

  addSession: (session) =>
    set((state) => {
      const paneIds = collectPaneIds(session.layout);
      const paneRuntime = { ...state.paneRuntime };
      for (const paneId of paneIds) {
        paneRuntime[paneId] = createPaneRuntime();
      }

      // In projects mode a new session — from the dialog, a duplicate, a
      // folder sent by Finder — lands in the project on screen.
      let projects = state.projects;
      let activeProjectId = state.activeProjectId;
      let added = session;
      if (state.projectsEnabled) {
        const normalized = withProjectsNormalized(
          [session],
          state.projects,
          state.activeProjectId,
        );
        projects = normalized.projects;
        added = normalized.sessions[0];
        activeProjectId = added.projectId ?? normalized.activeProjectId;
      }

      const next = {
        sessions: [...state.sessions, added],
        activeSessionId: added.id,
        activePaneId: paneIds[0] ?? null,
        paneRuntime,
        spawnedSessionIds: {
          ...state.spawnedSessionIds,
          [added.id]: true,
        },
        projects: withLastSession(projects, added),
        activeProjectId,
      };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      checkpointSessionSpawn(session.id);
      return next;
    }),

  hydrateWorkspace: (
    sessions,
    activeSessionId,
    activePaneId,
    paneResumeAnchors = {},
    conversationLabels = {},
    projectState,
  ) => {
    let projects = projectState?.projects ?? [];
    let activeProjectId = projectState?.activeProjectId ?? null;
    if (get().projectsEnabled) {
      const normalized = withProjectsNormalized(sessions, projects, activeProjectId);
      sessions = normalized.sessions;
      projects = normalized.projects;
      // The screen shows the active session's project; with none active (an
      // empty project was on screen), the project that was.
      const active = sessions.find((session) => session.id === activeSessionId);
      activeProjectId = active?.projectId ?? normalized.activeProjectId;
      if (!active) {
        const shown = projectSessionToShow(sessions, projects, activeProjectId);
        activeSessionId = shown?.id ?? null;
        activePaneId = shown ? (collectPaneIds(shown.layout)[0] ?? null) : null;
      }
    } else if (
      !sessions.some((session) => session.id === activeSessionId) &&
      sessions.length > 0
    ) {
      activeSessionId = sessions[0].id;
      activePaneId = collectPaneIds(sessions[0].layout)[0] ?? null;
    }

    const paneRuntime: Record<string, PaneRuntime> = {};
    const restoredPaneIds: Record<string, boolean> = {};
    const paneResumeSessionIds: Record<string, string> = {};
    for (const session of sessions) {
      for (const paneId of collectPaneIds(session.layout)) {
        paneRuntime[paneId] = createPaneRuntime();
        const anchor = paneResumeAnchors[paneId];
        if (anchor) {
          // Precise: --resume this exact conversation, no collision even
          // when other panes share the same cwd.
          restoredPaneIds[paneId] = true;
          paneResumeSessionIds[paneId] = anchor;
        } else if (paneId === activePaneId) {
          // No anchor yet (first restart on this app version, or the
          // auto-detect race lost) — only the pane the user was last
          // looking at falls back to a blanket --continue. Every other
          // anchor-less pane starts fresh rather than risk several CLI
          // processes racing to append the same transcript file.
          restoredPaneIds[paneId] = true;
        }
      }
    }

    const spawnedSessionIds: Record<string, boolean> = {};
    if (activeSessionId) {
      spawnedSessionIds[activeSessionId] = true;
    }

    set({
      sessions,
      activeSessionId,
      activePaneId,
      paneRestartKeys: {},
      paneRuntime,
      ptyWriters: {},
      spawnedSessionIds,
      restoredPaneIds,
      paneResumeSessionIds,
      paneResumeAnchors,
      conversationLabels,
      conversationTitles: {},
      pendingConversationLabels: {},
      hibernatedSessions: {},
      projects,
      activeProjectId,
    });
    logSpawnState(
      "session.spawn_state",
      activeSessionId,
      spawnedSessionIds,
      { source: "hydrate" },
    );
    checkpointSessionSpawn(activeSessionId);
    persistWorkspaceState({
      ...get(),
      sessions,
      activeSessionId,
      activePaneId,
      projects,
      activeProjectId,
    });
  },

  setActiveSessionId: (sessionId) =>
    set((state) => {
      const session = state.sessions.find((item) => item.id === sessionId) ?? null;
      const activePaneId = syncActivePane(
        session,
        state.activePaneId,
        state.minimizedPanes,
        state.maximizedPaneIds,
      );
      // A session from another project — a notification click, a pane dot —
      // takes its project to the screen with it.
      const projectId = session?.projectId;
      const next = {
        activeSessionId: sessionId,
        activePaneId,
        activeProjectId:
          projectId && state.projects.some((project) => project.id === projectId)
            ? projectId
            : state.activeProjectId,
        projects: withLastSession(
          state.projectsEnabled && state.projectsView === "grouped"
            ? withExpanded(state.projects, projectId)
            : state.projects,
          session,
        ),
        spawnedSessionIds: {
          ...state.spawnedSessionIds,
          [sessionId]: true,
        },
        // Picking a sleeping session is what wakes it.
        hibernatedSessions: withoutKey(state.hibernatedSessions, sessionId),
        // The pane that gets the keyboard is the one the user now looks at —
        // unless every pane is in the dock and the keyboard sits on one of
        // them, out of sight.
        paneRuntime: clearDoneAtIfOnScreen(state.paneRuntime, state, activePaneId),
      };
      persistWorkspaceState({ ...state, ...next });
      logSpawnState("session.spawn_state", sessionId, next.spawnedSessionIds, {
        source: "activate",
      });
      checkpointSessionSpawn(sessionId);
      return next;
    }),

  setActivePaneId: (paneId) =>
    set((state) => {
      // Handing the keyboard to a pane parked behind a zoomed sibling (a
      // toolbar chip, a sidebar dot) would leave it typing into a terminal
      // nobody sees: the zoom goes, as restorePane does. A minimized pane is
      // not shown by that, so its session's zoom stays.
      const session = state.sessions.find((item) => sessionHasPane(item, paneId));
      const zoomed = session ? state.maximizedPaneIds[session.id] : undefined;
      let maximizedPaneIds = state.maximizedPaneIds;
      if (session && zoomed && zoomed !== paneId && !state.minimizedPanes[paneId]) {
        maximizedPaneIds = { ...state.maximizedPaneIds };
        delete maximizedPaneIds[session.id];
      }
      const next = {
        activePaneId: paneId,
        maximizedPaneIds,
        paneRuntime: clearDoneAtIfOnScreen(
          state.paneRuntime,
          { ...state, maximizedPaneIds },
          paneId,
        ),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  renameSession: (sessionId, title) =>
    set((state) => {
      const nextSessions = state.sessions.map((session) =>
        session.id === sessionId ? { ...session, title } : session,
      );
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  updateSessionAgent: (sessionId, agentProfileId) => {
    const existing = get().sessions.find((session) => session.id === sessionId);
    if (!existing) {
      return;
    }

    set((state) => {
      const nextSessions = state.sessions.map((session) =>
        session.id === sessionId ? { ...session, agentProfileId } : session,
      );
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });

    get().restartSessionPanes(sessionId);
  },

  updateSessionCwd: (sessionId, cwd) => {
    const trimmed = cwd.trim();
    if (!trimmed) {
      return;
    }

    set((state) => {
      // Moving the session moves every terminal in it: a pane that had picked
      // its own folder follows too, otherwise "change folder" would silently
      // leave some panes behind.
      const nextSessions = state.sessions.map((session) => {
        if (session.id !== sessionId) {
          return session;
        }
        // Sair da árvore isolada na mão desfaz a marca: o que o app criou ele
        // ainda oferece para remover, mas esta sessão não responde mais por ela.
        const { worktree: _worktree, ...rest } = session;
        return {
          ...rest,
          cwd: trimmed,
          ...(session.worktree && samePath(session.worktree.path, trimmed)
            ? { worktree: session.worktree }
            : {}),
          layout: mapPaneNodes(
            session.layout,
            ({ cwd: _own, worktree: _paneWorktree, ...pane }) => pane,
          ),
        };
      });
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });

    get().restartSessionPanes(sessionId);
  },

  updatePaneCwd: (paneId, cwd) => {
    const trimmed = cwd.trim();
    if (!trimmed) {
      return;
    }

    let changed = false;
    set((state) => {
      const nextSessions = state.sessions.map((session) => {
        if (!sessionHasPane(session, paneId)) {
          return session;
        }
        if (samePath(resolvePaneCwd(session, paneId), trimmed)) {
          return session;
        }
        changed = true;
        // Back on the session default when that is what was picked, so the
        // pane keeps following the session instead of pinning a copy of it.
        const own = samePath(trimmed, session.cwd) ? undefined : trimmed;
        return { ...session, layout: setPaneCwdInLayout(session.layout, paneId, own) };
      });
      if (!changed) {
        return state;
      }
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });

    if (changed) {
      // A conversation belongs to a folder: the agent restarts fresh there.
      // The CLI keeps its transcripts per folder, so the old anchor would
      // only --resume what the new folder doesn't have (and meanwhile name
      // the wrong conversation in the header and filter out the new one's
      // hook events) until the new transcript shows up.
      get().restartPane(paneId, { continueConversation: false });
    }
  },

  adoptSessionWorktree: (sessionId, worktree) => {
    const movedPaneIds: string[] = [];

    set((state) => {
      const nextSessions = state.sessions.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              cwd: worktree.path,
              worktree,
              layout: mapPaneNodes(session.layout, (pane) => {
                // Um terminal que já tem árvore própria fica onde está: puxá-lo
                // para a árvore da sessão deixaria a pasta dele órfã, sem
                // registro e sem ninguém para oferecer a remoção no fim.
                if (pane.worktree) {
                  return pane;
                }
                movedPaneIds.push(pane.paneId);
                const { cwd: _own, ...rest } = pane;
                return rest;
              }),
            }
          : session,
      );
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });

    // Só quem trocou de pasta reinicia, e numa conversa nova (ver
    // updatePaneCwd); quem ficou mantém a conversa em curso.
    for (const paneId of movedPaneIds) {
      get().restartPane(paneId, { continueConversation: false });
    }
  },

  adoptPaneWorktree: (paneId, worktree) => {
    let changed = false;
    set((state) => {
      const nextSessions = state.sessions.map((session) => {
        if (!sessionHasPane(session, paneId)) {
          return session;
        }
        changed = true;
        return {
          ...session,
          layout: setPaneWorktreeInLayout(session.layout, paneId, worktree),
        };
      });
      if (!changed) {
        return state;
      }
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });

    if (changed) {
      // Pasta nova, conversa nova (ver updatePaneCwd).
      get().restartPane(paneId, { continueConversation: false });
    }
  },

  setRunEverything: (enabled) => {
    saveRunEverything(enabled);
    set({ runEverything: enabled });
  },

  setClaudeBypassDefault: (enabled) => {
    saveClaudeBypassPermissions(enabled);
    set({ claudeBypassDefault: enabled });
  },

  setPaneClaudeBypass: (paneId, enabled) =>
    set((state) => {
      const own = enabled === state.claudeBypassDefault ? undefined : enabled;
      let changed = false;
      const nextSessions = state.sessions.map((session) => {
        const pane = findPaneNode(session.layout, paneId);
        if (!pane || pane.claudeBypassPermissions === own) {
          return session;
        }
        changed = true;
        return {
          ...session,
          layout: setPaneClaudeBypassInLayout(session.layout, paneId, own),
        };
      });
      if (!changed) {
        return state;
      }
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    }),

  notePaneClaudeBypass: (paneId, enabled) =>
    set((state) => {
      const current = state.paneRuntime[paneId] ?? createPaneRuntime();
      if (current.claudeBypass === enabled) {
        return state;
      }
      return {
        paneRuntime: {
          ...state.paneRuntime,
          [paneId]: { ...current, claudeBypass: enabled },
        },
      };
    }),

  removeSession: (sessionId) =>
    set((state) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) {
        return state;
      }

      const paneIds = collectPaneIds(session.layout);
      const remaining = state.sessions.filter((item) => item.id !== sessionId);
      const cleanup = cleanupPaneState(state, paneIds);

      const spawnedSessionIds = { ...state.spawnedSessionIds };
      delete spawnedSessionIds[sessionId];

      const sessionGitContext = { ...state.sessionGitContext };
      delete sessionGitContext[sessionId];

      const maximizedPaneIds = { ...state.maximizedPaneIds };
      delete maximizedPaneIds[sessionId];
      const hibernatedSessions = withoutKey(state.hibernatedSessions, sessionId);

      let activeSessionId = state.activeSessionId;
      let activePaneId = state.activePaneId;
      let paneRuntime = cleanup.paneRuntime;
      let activated: string | null = null;

      if (activeSessionId === sessionId) {
        // In projects mode the next session is one of the same project. Shown
        // on its own, the project stays on screen — empty when this was its
        // last; in the grouped view, where all of them are, any other will do.
        const sameProject = remaining.find((item) => item.projectId === session.projectId);
        const nextSession =
          (!state.projectsEnabled
            ? remaining[0]
            : (sameProject ??
              (state.projectsView === "grouped"
                ? (sessionsInView({ ...state, sessions: remaining })[0] ?? remaining[0])
                : undefined))) ?? null;
        activeSessionId = nextSession?.id ?? null;
        activePaneId = nextSession
          ? firstPaneOnScreen(
              nextSession.layout,
              cleanup.minimizedPanes,
              maximizedPaneIds[nextSession.id],
            )
          : null;
        if (nextSession) {
          // The session that takes the screen has to run, like one picked
          // in the sidebar — after an app restart only the one that was
          // active had spawned, and the canvas would come up empty.
          spawnedSessionIds[nextSession.id] = true;
          delete hibernatedSessions[nextSession.id];
          activated = nextSession.id;
          // The pane that gets the keyboard is the one the user now looks at.
          paneRuntime = clearDoneAtIfOnScreen(
            paneRuntime,
            {
              sessions: remaining,
              minimizedPanes: cleanup.minimizedPanes,
              maximizedPaneIds,
            },
            activePaneId,
          );
        }
      }

      const shown = remaining.find((item) => item.id === activeSessionId) ?? null;
      const next = {
        sessions: remaining,
        activeSessionId,
        activePaneId,
        spawnedSessionIds,
        sessionGitContext,
        maximizedPaneIds,
        hibernatedSessions,
        ...cleanup,
        paneRuntime,
        projects: withLastSession(
          state.projectsEnabled && state.projectsView === "grouped"
            ? withExpanded(state.projects, shown?.projectId)
            : state.projects,
          shown,
        ),
        activeProjectId: shown?.projectId ?? state.activeProjectId,
      };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      if (activated) {
        logSpawnState("session.spawn_state", activated, spawnedSessionIds, {
          source: "remove",
        });
        checkpointSessionSpawn(activated);
      }
      return next;
    }),

  reorderSessions: (fromIndex, toIndex) =>
    set((state) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.sessions.length ||
        toIndex >= state.sessions.length ||
        fromIndex === toIndex
      ) {
        return state;
      }

      const sessions = [...state.sessions];
      const [moved] = sessions.splice(fromIndex, 1);
      sessions.splice(toIndex, 0, moved);

      const next = { sessions };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  togglePinSession: (sessionId) =>
    set((state) => {
      const nextSessions = state.sessions.map((session) =>
        session.id === sessionId
          ? { ...session, pinned: !session.pinned }
          : session,
      );
      const next = { sessions: nextSessions };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  hibernateSession: (sessionId) => {
    let hibernated = false;
    set((state) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session || !state.spawnedSessionIds[sessionId]) {
        return state;
      }
      hibernated = true;
      // Each pane comes back the way the app brings it back after a restart
      // (see hydrateWorkspace): on its own conversation when that is known,
      // otherwise with the very arguments its last spawn had.
      const restoredPaneIds = { ...state.restoredPaneIds };
      const paneResumeSessionIds = { ...state.paneResumeSessionIds };
      for (const paneId of collectPaneIds(session.layout)) {
        const anchor = state.paneResumeAnchors[paneId];
        if (anchor) {
          restoredPaneIds[paneId] = true;
          paneResumeSessionIds[paneId] = anchor;
        }
      }
      const spawnedSessionIds = withoutKey(state.spawnedSessionIds, sessionId);
      logSpawnState("session.spawn_state", sessionId, spawnedSessionIds, {
        source: "hibernate",
      });
      return {
        spawnedSessionIds,
        restoredPaneIds,
        paneResumeSessionIds,
        hibernatedSessions: { ...state.hibernatedSessions, [sessionId]: Date.now() },
      };
    });
    return hibernated;
  },

  wakeSession: (sessionId) =>
    set((state) => {
      if (
        state.spawnedSessionIds[sessionId] ||
        !state.sessions.some((item) => item.id === sessionId)
      ) {
        return state;
      }
      const spawnedSessionIds = { ...state.spawnedSessionIds, [sessionId]: true };
      logSpawnState("session.spawn_state", sessionId, spawnedSessionIds, {
        source: "wake",
      });
      checkpointSessionSpawn(sessionId);
      return {
        spawnedSessionIds,
        hibernatedSessions: withoutKey(state.hibernatedSessions, sessionId),
      };
    }),

  setProjectsEnabled: (enabled) => {
    saveProjectsEnabled(enabled);
    if (!enabled) {
      set({ projectsEnabled: false });
      // Back to the flat list, which always has a session on screen — even
      // coming from an empty project.
      const { activeSessionId, sessions } = get();
      if (activeSessionId === null && sessions.length > 0) {
        get().setActiveSessionId(sessions[0].id);
      }
      return;
    }
    set((state) => {
      const normalized = withProjectsNormalized(
        state.sessions,
        state.projects,
        state.activeProjectId,
      );
      const active = normalized.sessions.find(
        (session) => session.id === state.activeSessionId,
      );
      const next = {
        projectsEnabled: true,
        sessions: normalized.sessions,
        projects: withLastSession(normalized.projects, active ?? null),
        activeProjectId: active?.projectId ?? normalized.activeProjectId,
      };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });
  },

  setProjectsView: (view) =>
    set((state) => {
      saveProjectsView(view);
      if (view !== "grouped") {
        return { projectsView: view };
      }
      // The project of the session on screen must not be folded away.
      const active = state.sessions.find((session) => session.id === state.activeSessionId);
      const projects = withExpanded(state.projects, active?.projectId);
      if (projects !== state.projects) {
        persistWorkspaceState({ ...state, projects });
      }
      return { projectsView: view, projects };
    }),

  toggleProjectCollapsed: (projectId) =>
    set((state) => {
      const next = {
        projects: state.projects.map((project) => {
          if (project.id !== projectId) {
            return project;
          }
          if (!project.collapsed) {
            return { ...project, collapsed: true };
          }
          const { collapsed: _folded, ...unfolded } = project;
          return unfolded;
        }),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  addProject: (name, cwd, options) => {
    const project: Project = { id: crypto.randomUUID(), name, ...(cwd ? { cwd } : {}) };
    set((state) => {
      const projects = [...state.projects, project];
      const next =
        options?.activate === false
          ? { projects }
          : { projects, activeProjectId: project.id, activeSessionId: null, activePaneId: null };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    });
    return project.id;
  },

  renameProject: (projectId, name) =>
    set((state) => {
      const next = {
        projects: state.projects.map((project) =>
          project.id === projectId ? { ...project, name } : project,
        ),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  setProjectCwd: (projectId, cwd) =>
    set((state) => {
      const next = {
        projects: state.projects.map((project) => {
          if (project.id !== projectId) {
            return project;
          }
          const { cwd: _previous, ...rest } = project;
          return cwd ? { ...rest, cwd } : rest;
        }),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  removeProject: (projectId) => {
    const state = get();
    if (
      state.projects.length <= 1 ||
      !state.projects.some((project) => project.id === projectId) ||
      state.sessions.some((session) => session.projectId === projectId)
    ) {
      return false;
    }
    const projects = state.projects.filter((project) => project.id !== projectId);
    set(() => {
      const next = { projects };
      persistWorkspaceState({ ...get(), ...next }, { immediate: true });
      return next;
    });
    if (state.activeProjectId === projectId) {
      get().setActiveProjectId(projects[0].id);
    }
    return true;
  },

  setActiveProjectId: (projectId) => {
    const state = get();
    if (!state.projects.some((project) => project.id === projectId)) {
      return;
    }
    const shown = projectSessionToShow(state.sessions, state.projects, projectId);
    if (shown) {
      // Spawns it if it never ran, syncs the pane and takes the project along.
      get().setActiveSessionId(shown.id);
      return;
    }
    set((current) => {
      const next = { activeProjectId: projectId, activeSessionId: null, activePaneId: null };
      persistWorkspaceState({ ...current, ...next });
      return next;
    });
  },

  moveSessionToProject: (sessionId, projectId) => {
    const state = get();
    const session = state.sessions.find((item) => item.id === sessionId);
    if (
      !session ||
      session.projectId === projectId ||
      !state.projects.some((project) => project.id === projectId)
    ) {
      return;
    }
    set((current) => {
      const next = {
        sessions: [
          ...current.sessions.filter((item) => item.id !== sessionId),
          { ...session, projectId },
        ],
      };
      persistWorkspaceState({ ...current, ...next });
      return next;
    });
    if (!state.projectsEnabled || state.activeSessionId !== sessionId) {
      return;
    }
    if (state.projectsView === "grouped") {
      // Still on screen, under its new header: the project goes with it.
      set((latest) => {
        const moved = latest.sessions.find((item) => item.id === sessionId) ?? null;
        const next = {
          activeProjectId: projectId,
          projects: withLastSession(withExpanded(latest.projects, projectId), moved),
        };
        persistWorkspaceState({ ...latest, ...next });
        return next;
      });
      return;
    }
    const current = get();
    const replacement = current.sessions.find(
      (item) => item.projectId === state.activeProjectId,
    );
    if (replacement) {
      current.setActiveSessionId(replacement.id);
      return;
    }
    set((latest) => {
      const next = {
        activeProjectId: state.activeProjectId,
        activeSessionId: null,
        activePaneId: null,
      };
      persistWorkspaceState({ ...latest, ...next });
      return next;
    });
  },

  restartPane: (paneId, options) =>
    set((state) => {
      const hasPane = state.sessions.some((session) =>
        sessionHasPane(session, paneId),
      );

      if (!hasPane) {
        return state;
      }

      const restoredPaneIds = { ...state.restoredPaneIds };
      const paneResumeSessionIds = { ...state.paneResumeSessionIds };
      const paneResumeAnchors = { ...state.paneResumeAnchors };
      const pendingConversationLabels = { ...state.pendingConversationLabels };
      // Explicit false: fresh agent (e.g. after /exit, or in another folder).
      // Explicit true: keep --continue. Undefined: leave hydrate flag alone
      // (supervisor).
      if (options?.continueConversation === true) {
        restoredPaneIds[paneId] = true;
      } else if (options?.continueConversation === false) {
        delete restoredPaneIds[paneId];
        // The old anchor no longer reflects what this pane is doing — a
        // fresh spawn re-anchors itself once pane-resume-anchor.ts detects
        // the new transcript, but until then a restart shouldn't leave a
        // stale --resume id sitting around for the next app launch.
        delete paneResumeAnchors[paneId];
        // The parked name belonged to the conversation being dropped.
        delete pendingConversationLabels[paneId];
      }
      // A plain restart (either direction) always leaves any explicitly
      // picked --resume id behind — only `resumePane` should set it.
      if (options?.continueConversation !== undefined) {
        delete paneResumeSessionIds[paneId];
      }

      const next = {
        paneRestartKeys: {
          ...state.paneRestartKeys,
          [paneId]: (state.paneRestartKeys[paneId] ?? 0) + 1,
        },
        paneRuntime: resetPaneRuntime(state.paneRuntime, paneId),
        restoredPaneIds,
        paneResumeSessionIds,
        paneResumeAnchors,
        pendingConversationLabels,
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  resumePane: (paneId, sessionId) =>
    set((state) => {
      const hasPane = state.sessions.some((session) =>
        sessionHasPane(session, paneId),
      );

      if (!hasPane) {
        return state;
      }

      // A manual pick from the dropdown also anchors the pane, so the next
      // app restart resumes this exact conversation instead of falling
      // back to a blanket --continue.
      const paneResumeAnchors = { ...state.paneResumeAnchors, [paneId]: sessionId };
      // The pane is jumping to a conversation that already exists, so a name
      // typed for the previous one must not follow it over.
      const pendingConversationLabels = { ...state.pendingConversationLabels };
      delete pendingConversationLabels[paneId];

      const next = {
        paneRestartKeys: {
          ...state.paneRestartKeys,
          [paneId]: (state.paneRestartKeys[paneId] ?? 0) + 1,
        },
        paneRuntime: resetPaneRuntime(state.paneRuntime, paneId),
        restoredPaneIds: { ...state.restoredPaneIds, [paneId]: true },
        paneResumeSessionIds: { ...state.paneResumeSessionIds, [paneId]: sessionId },
        paneResumeAnchors,
        pendingConversationLabels,
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  notePaneResumeAnchor: (paneId, sessionId) =>
    set((state) => {
      const hasPane = state.sessions.some((session) =>
        sessionHasPane(session, paneId),
      );
      if (!hasPane || state.paneResumeAnchors[paneId] === sessionId) {
        return state;
      }

      const parked = state.pendingConversationLabels[paneId];
      const pendingConversationLabels = { ...state.pendingConversationLabels };
      delete pendingConversationLabels[paneId];

      const next = {
        paneResumeAnchors: { ...state.paneResumeAnchors, [paneId]: sessionId },
        conversationLabels: parked
          ? pruneConversationLabels({
              ...state.conversationLabels,
              [sessionId]: parked,
            })
          : state.conversationLabels,
        pendingConversationLabels,
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  clearPaneResumeAnchor: (paneId) =>
    set((state) => {
      if (state.paneResumeAnchors[paneId] === undefined) {
        return state;
      }

      const paneResumeAnchors = { ...state.paneResumeAnchors };
      delete paneResumeAnchors[paneId];

      const next = { paneResumeAnchors };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    }),

  setConversationLabel: (cliSessionId, label) =>
    set((state) => {
      const normalized = normalizeConversationLabel(label);
      if ((state.conversationLabels[cliSessionId] ?? "") === normalized) {
        return state;
      }

      const conversationLabels = { ...state.conversationLabels };
      if (normalized) {
        conversationLabels[cliSessionId] = normalized;
      } else {
        delete conversationLabels[cliSessionId];
      }

      const next = {
        conversationLabels: pruneConversationLabels(conversationLabels),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  setPaneConversationLabel: (paneId, label) => {
    const anchor = get().paneResumeAnchors[paneId];
    if (anchor) {
      get().setConversationLabel(anchor, label);
      return;
    }

    set((state) => {
      const normalized = normalizeConversationLabel(label);
      if ((state.pendingConversationLabels[paneId] ?? "") === normalized) {
        return state;
      }

      const pendingConversationLabels = { ...state.pendingConversationLabels };
      if (normalized) {
        pendingConversationLabels[paneId] = normalized;
      } else {
        delete pendingConversationLabels[paneId];
      }

      // Parked names live only until the anchor shows up, so nothing to persist.
      return { pendingConversationLabels };
    });
  },

  noteConversationTitles: (entries) =>
    set((state) => {
      let changed = false;
      const conversationTitles = { ...state.conversationTitles };
      for (const entry of entries) {
        if (conversationTitles[entry.id] !== entry.title) {
          conversationTitles[entry.id] = entry.title;
          changed = true;
        }
      }
      return changed ? { conversationTitles } : state;
    }),

  restartTargetPanes: () =>
    set((state) => {
      const paneIds = get().getTargetPaneIds();
      if (paneIds.length === 0) {
        return state;
      }

      const paneRestartKeys = { ...state.paneRestartKeys };
      let paneRuntime = state.paneRuntime;

      for (const paneId of paneIds) {
        paneRestartKeys[paneId] = (paneRestartKeys[paneId] ?? 0) + 1;
        paneRuntime = resetPaneRuntime(paneRuntime, paneId);
      }

      return { paneRestartKeys, paneRuntime };
    }),

  splitActivePane: (direction) => {
    const { activePaneId } = get();
    if (activePaneId) {
      get().splitPane(activePaneId, direction);
    }
  },

  splitPane: (targetPaneId, direction) =>
    set((state) => {
      const session =
        state.sessions.find((item) => sessionHasPane(item, targetPaneId)) ?? null;

      if (!session) {
        return state;
      }

      const newPaneId = createPaneId();
      // A split inherits the folder of the pane it came from — its own one
      // when it picked one, otherwise it follows the session like its sibling.
      const layout = splitPaneInLayout(
        session.layout,
        targetPaneId,
        direction,
        newPaneId,
        findPaneNode(session.layout, targetPaneId)?.cwd,
      );

      const nextSessions: AgentSession[] = state.sessions.map((item) =>
        item.id === session.id ? { ...item, layout } : item,
      );
      const paneRuntime = {
        ...state.paneRuntime,
        [newPaneId]: createPaneRuntime(),
      };
      // Splitting asks for one more terminal on screen, so a zoom that would
      // hide the pane that just appeared is dropped instead.
      const maximizedPaneIds = { ...state.maximizedPaneIds };
      delete maximizedPaneIds[session.id];
      // Splitting a minimized terminal (the shortcut, with every terminal of
      // the session minimized) leaves only the new one on screen: the
      // keyboard goes there instead of staying on one nobody can see.
      const activePaneId = state.minimizedPanes[targetPaneId]
        ? newPaneId
        : state.activePaneId;
      const next = {
        sessions: nextSessions,
        paneRuntime,
        maximizedPaneIds,
        activePaneId,
      };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    }),

  movePane: (sourcePaneId, targetPaneId, zone) =>
    set((state) => {
      const session = state.sessions.find((item) => sessionHasPane(item, sourcePaneId));
      if (!session || !sessionHasPane(session, targetPaneId)) {
        return state;
      }
      const layout = movePaneInLayout(session.layout, sourcePaneId, targetPaneId, zone);
      if (layout === session.layout) {
        return state;
      }

      const sessions = state.sessions.map((item) =>
        item.id === session.id ? { ...item, layout } : item,
      );
      // A zoom would hide where the pane just landed.
      const maximizedPaneIds = { ...state.maximizedPaneIds };
      delete maximizedPaneIds[session.id];
      const next = { sessions, maximizedPaneIds };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    }),

  closePane: (paneId) =>
    set((state) => {
      const session = state.sessions.find((item) =>
        sessionHasPane(item, paneId),
      );
      if (!session) {
        return state;
      }

      const paneIds = collectPaneIds(session.layout);
      if (paneIds.length <= 1) {
        return state;
      }

      const layout = closePaneInLayout(session.layout, paneId);
      const cleanup = cleanupPaneState(state, [paneId]);

      const nextSessions = state.sessions.map((item) =>
        item.id === session.id ? { ...item, layout } : item,
      );

      // Closing the maximized pane — or the last of its siblings on screen,
      // which leaves nothing to hide — drops the zoom instead of stranding it.
      const maximizedPaneIds = { ...state.maximizedPaneIds };
      if (
        maximizedPaneIds[session.id] === paneId ||
        visiblePaneIds(layout, cleanup.minimizedPanes).length <= 1
      ) {
        delete maximizedPaneIds[session.id];
      }

      const activePaneId =
        state.activePaneId === paneId
          ? firstPaneOnScreen(layout, cleanup.minimizedPanes, maximizedPaneIds[session.id])
          : state.activePaneId;

      // The pane that inherits the keyboard is the one the user now looks at.
      const paneRuntime =
        activePaneId !== state.activePaneId
          ? clearDoneAtIfOnScreen(
              cleanup.paneRuntime,
              {
                sessions: nextSessions,
                minimizedPanes: cleanup.minimizedPanes,
                maximizedPaneIds,
              },
              activePaneId,
            )
          : cleanup.paneRuntime;

      const next = {
        sessions: nextSessions,
        activePaneId,
        maximizedPaneIds,
        ...cleanup,
        paneRuntime,
      };
      persistWorkspaceState({ ...state, ...next }, { immediate: true });
      return next;
    }),

  toggleMaximizedPane: (paneId) =>
    set((state) => {
      const session = state.sessions.find((item) =>
        sessionHasPane(item, paneId),
      );
      if (!session) {
        return state;
      }

      const maximizedPaneIds = { ...state.maximizedPaneIds };

      if (maximizedPaneIds[session.id] === paneId) {
        delete maximizedPaneIds[session.id];
        return { maximizedPaneIds };
      }

      // A single terminal on screen already fills the canvas, and a minimized
      // one is not on it at all: nothing to maximize.
      if (
        state.minimizedPanes[paneId] ||
        visiblePaneIds(session.layout, state.minimizedPanes).length <= 1
      ) {
        return state;
      }

      maximizedPaneIds[session.id] = paneId;
      return { maximizedPaneIds };
    }),

  toggleMaximizedActivePane: () => {
    const { activePaneId } = get();
    if (activePaneId) {
      get().toggleMaximizedPane(activePaneId);
    }
  },

  minimizePane: (paneId) =>
    set((state) => {
      const session = state.sessions.find((item) =>
        sessionHasPane(item, paneId),
      );
      if (!session || state.minimizedPanes[paneId]) {
        return state;
      }

      const minimizedPanes = {
        ...state.minimizedPanes,
        [paneId]: { since: Date.now() },
      };
      const onScreen = visiblePaneIds(session.layout, minimizedPanes);

      // What is left fills the canvas: a zoom on this pane, or one that
      // would now hide nothing, goes away with it.
      const maximizedPaneIds = { ...state.maximizedPaneIds };
      const zoomed = maximizedPaneIds[session.id];
      if (zoomed === paneId || (zoomed && onScreen.length <= 1)) {
        delete maximizedPaneIds[session.id];
      }

      // The keyboard follows what is still on screen — the zoomed pane when
      // one is left. With nothing left the pane stays the active one, so the
      // shortcut brings it straight back.
      const activePaneId =
        state.activePaneId === paneId && onScreen.length > 0
          ? (zoomedPaneOf(session.layout, maximizedPaneIds[session.id], minimizedPanes) ??
            onScreen[0])
          : state.activePaneId;

      if (activePaneId === state.activePaneId) {
        return { minimizedPanes, maximizedPaneIds };
      }
      const next = {
        minimizedPanes,
        maximizedPaneIds,
        activePaneId,
        // The pane that inherits the keyboard is the one the user now looks at.
        paneRuntime: clearDoneAtIfOnScreen(
          state.paneRuntime,
          { sessions: state.sessions, minimizedPanes, maximizedPaneIds },
          activePaneId,
        ),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  restorePane: (paneId) =>
    set((state) => {
      const session = state.sessions.find((item) =>
        sessionHasPane(item, paneId),
      );
      if (!session) {
        return state;
      }

      const minimizedPanes = { ...state.minimizedPanes };
      delete minimizedPanes[paneId];

      // A zoom on a sibling would keep the pane parked right after the user
      // asked to see it.
      const maximizedPaneIds = { ...state.maximizedPaneIds };
      if (
        maximizedPaneIds[session.id] &&
        maximizedPaneIds[session.id] !== paneId
      ) {
        delete maximizedPaneIds[session.id];
      }

      const next = {
        minimizedPanes,
        maximizedPaneIds,
        activeSessionId: session.id,
        activePaneId: paneId,
        spawnedSessionIds: {
          ...state.spawnedSessionIds,
          [session.id]: true,
        },
        // Bringing it back is looking at it: its card's "Terminou" is read.
        paneRuntime: clearDoneAt(state.paneRuntime, paneId),
      };
      persistWorkspaceState({ ...state, ...next });
      if (!state.spawnedSessionIds[session.id]) {
        logSpawnState("session.spawn_state", session.id, next.spawnedSessionIds, {
          source: "restore",
        });
        checkpointSessionSpawn(session.id);
      }
      return next;
    }),

  restartSessionPanes: (sessionId) => {
    const session = get().sessions.find((item) => item.id === sessionId);
    if (!session) {
      return;
    }

    const paneIds = collectPaneIds(session.layout);
    if (paneIds.length === 0) {
      return;
    }

    set((state) => {
      const paneRestartKeys = { ...state.paneRestartKeys };
      let paneRuntime = state.paneRuntime;

      for (const paneId of paneIds) {
        paneRestartKeys[paneId] = (paneRestartKeys[paneId] ?? 0) + 1;
        paneRuntime = resetPaneRuntime(paneRuntime, paneId);
      }

      return { paneRestartKeys, paneRuntime };
    });
  },

  updateSplitRatio: (sessionId, path, ratio, options) =>
    set((state) => {
      const nextSessions = state.sessions.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              layout: updateSplitRatioInLayout(session.layout, path, ratio),
            }
          : session,
      );
      const next = { sessions: nextSessions };

      if (options?.persist !== false) {
        persistWorkspaceState({ ...state, ...next });
      }

      return next;
    }),

  // The terminals refit on their own: SessionWorkspace refits every pane on
  // the canvas once the layout settles, the same path a divider drag takes.
  equalizeSessionLayout: (sessionId) =>
    set((state) => {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) {
        return state;
      }
      const hidden = new Set(
        collectPaneIds(session.layout).filter((paneId) => state.minimizedPanes[paneId]),
      );
      const layout = equalizeLayout(session.layout, hidden);
      const next = {
        sessions: state.sessions.map((candidate) =>
          candidate.id === sessionId ? { ...candidate, layout } : candidate,
        ),
      };
      persistWorkspaceState({ ...state, ...next });
      return next;
    }),

  updatePaneStatus: (paneId, status) =>
    set((state) => {
      const current = state.paneRuntime[paneId] ?? createPaneRuntime();
      if (current.status === status) {
        return state;
      }

      return {
        paneRuntime: {
          ...state.paneRuntime,
          [paneId]: { ...current, status },
        },
      };
    }),

  updatePaneActivity: (paneId, activity, blocked, options) =>
    set((state) => {
      const current = state.paneRuntime[paneId] ?? createPaneRuntime();
      const blockedReason = activity === "waiting_input" ? blocked?.reason : undefined;
      const blockedDetail = activity === "waiting_input" ? blocked?.detail : undefined;
      const blockedText = activity === "waiting_input" ? blocked?.text : undefined;
      const agentExitCode =
        activity === "agent_fallback"
          ? (options?.agentExitCode ?? current.agentExitCode)
          : undefined;
      const activityChanged = current.activity !== activity;
      if (
        !activityChanged &&
        current.blockedReason === blockedReason &&
        current.blockedDetail === blockedDetail &&
        current.blockedText === blockedText &&
        current.agentExitCode === agentExitCode
      ) {
        return state;
      }

      const now = Date.now();
      // A turn that ends while nobody is looking is news until someone does:
      // the pane (and its minimized card) says "Concluído". Anything but
      // "idle" makes it stale — back to work, blocked, gone.
      let doneAt = current.doneAt;
      if (activityChanged) {
        doneAt =
          activity === "idle" && current.activity === "working" && !isPaneWatched(state, paneId)
            ? now
            : undefined;
      }

      return {
        paneRuntime: {
          ...state.paneRuntime,
          [paneId]: {
            ...current,
            activity,
            // A dialog that only refines its reason is still the same wait.
            activitySince: activityChanged ? now : current.activitySince,
            blockedReason,
            blockedDetail,
            blockedText,
            doneAt,
            agentExitCode,
          },
        },
      };
    }),

  markPaneSeen: (paneId) =>
    set((state) => {
      const paneRuntime = clearDoneAt(state.paneRuntime, paneId);
      return paneRuntime === state.paneRuntime ? state : { paneRuntime };
    }),

  markActivePaneSeen: () =>
    set((state) => {
      const { activePaneId } = state;
      if (!activePaneId || !isPaneWatched(state, activePaneId)) {
        return state;
      }
      const paneRuntime = clearDoneAt(state.paneRuntime, activePaneId);
      return paneRuntime === state.paneRuntime ? state : { paneRuntime };
    }),

  updatePaneContext: (paneId, contextPercent) =>
    set((state) => {
      const current = state.paneRuntime[paneId] ?? createPaneRuntime();
      if (current.contextPercent === contextPercent) {
        return state;
      }

      return {
        paneRuntime: {
          ...state.paneRuntime,
          [paneId]: { ...current, contextPercent },
        },
      };
    }),

  updatePaneRunningAgent: (paneId, agent) =>
    set((state) => {
      const current = state.paneRuntime[paneId];
      const runningAgent = agent ?? undefined;
      if (!current || current.runningAgent === runningAgent) {
        return state;
      }

      return {
        paneRuntime: {
          ...state.paneRuntime,
          [paneId]: { ...current, runningAgent },
        },
      };
    }),

  registerPtyWriter: (paneId, write) =>
    set((state) => ({
      ptyWriters: {
        ...state.ptyWriters,
        [paneId]: write,
      },
    })),

  unregisterPtyWriter: (paneId) =>
    set((state) => {
      const next = { ...state.ptyWriters };
      delete next[paneId];
      return { ptyWriters: next };
    }),

  setVoiceRecordingPaneId: (paneId) => set({ voiceRecordingPaneId: paneId }),

  setVoiceTranscribingPaneId: (paneId) =>
    set({ voiceTranscribingPaneId: paneId }),

  setSessionGitContext: (sessionId, context) =>
    set((state) => ({
      sessionGitContext: {
        ...state.sessionGitContext,
        [sessionId]: context,
      },
    })),

  mergeSessionGitContext: (sessionId, partial) =>
    set((state) => {
      const current = state.sessionGitContext[sessionId];
      const nextContext: GitContext = {
        repoRoot: partial.repoRoot ?? current?.repoRoot ?? null,
        branch: partial.branch ?? current?.branch ?? null,
        headShort: partial.headShort ?? current?.headShort ?? null,
        headRef: partial.headRef ?? current?.headRef ?? "",
        isDirty: partial.isDirty ?? current?.isDirty ?? false,
        lastTouchedPath:
          partial.lastTouchedPath ?? current?.lastTouchedPath ?? null,
        lastTouchedAt:
          partial.lastTouchedAt ?? current?.lastTouchedAt ?? null,
        source: partial.source ?? current?.source ?? "initial",
      };

      if (current && gitContextsEqual(current, nextContext)) {
        return state;
      }

      return {
        sessionGitContext: {
          ...state.sessionGitContext,
          [sessionId]: nextContext,
        },
      };
    }),

  setPaneGitContext: (paneId, context) =>
    set((state) => ({
      paneGitContext: {
        ...state.paneGitContext,
        [paneId]: context,
      },
    })),

  mergePaneGitContext: (paneId, partial) =>
    set((state) => {
      const current = state.paneGitContext[paneId];
      const nextContext: GitContext = {
        repoRoot: partial.repoRoot ?? current?.repoRoot ?? null,
        branch: partial.branch ?? current?.branch ?? null,
        headShort: partial.headShort ?? current?.headShort ?? null,
        headRef: partial.headRef ?? current?.headRef ?? "",
        isDirty: partial.isDirty ?? current?.isDirty ?? false,
        lastTouchedPath:
          partial.lastTouchedPath ?? current?.lastTouchedPath ?? null,
        lastTouchedAt:
          partial.lastTouchedAt ?? current?.lastTouchedAt ?? null,
        source: partial.source ?? current?.source ?? "initial",
      };

      if (current && gitContextsEqual(current, nextContext)) {
        return state;
      }

      return {
        paneGitContext: {
          ...state.paneGitContext,
          [paneId]: nextContext,
        },
      };
    }),

  getActiveSession: () => {
    const { sessions, activeSessionId } = get();
    return sessions.find((session) => session.id === activeSessionId) ?? null;
  },

  getTargetPaneIds: () => {
    const { activePaneId, runEverything } = get();
    const session = get().getActiveSession();

    if (!session) {
      return [];
    }

    const paneIds = collectPaneIds(session.layout);

    if (runEverything) {
      return paneIds;
    }

    if (activePaneId && paneIds.includes(activePaneId)) {
      return [activePaneId];
    }

    return paneIds.slice(0, 1);
  },
}));

export function createEmptySession(
  session: Omit<AgentSession, "layout"> & {
    layout?: AgentSession["layout"];
  },
): AgentSession {
  const paneId = createPaneId();

  return {
    ...session,
    layout: session.layout ?? createInitialLayout(paneId),
  };
}
