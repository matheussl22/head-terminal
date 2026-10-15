import { useMemo } from "react";

import {
  describePaneStatus,
  formatStatusDetail,
  formatStatusLine,
  paneStatusTone,
  TONE_LABEL,
  type PaneStatusTone,
} from "../../core/activity-display";
import {
  countTerminalStatuses,
  type TerminalStatusCounts,
} from "../../core/activity-utils";
import { paneShortLabel } from "../../core/pane-labels";
import { collectPaneIds, resolvePaneCwd } from "../../core/session-layout";
import { useSessionStore, type PaneRuntime } from "../../core/session-manager";
import { IconCheck } from "./Icons";

interface StatusDotProps {
  tone: PaneStatusTone;
  /** Tooltip. Defaults to the tone's label; null leaves it to the parent (a
   * chip whose own tooltip says more). */
  title?: string | null;
  className?: string;
}

/**
 * The one status glyph of the app — pane header, sidebar, toolbar. Every tone
 * has its own shape as well as its own color, so a grid of ten terminals
 * reads at a glance and nothing hinges on telling green from blue: working
 * sends out a ring, waiting is solid with a halo, done is a check mark, error
 * an "!", the shell left behind by a crashed agent a diamond, idle and exited
 * are hollow, a session never started is dashed and starting spins.
 */
export function StatusDot({ tone, title, className }: StatusDotProps) {
  return (
    <span
      className={`status-dot status-dot--${tone}${className ? ` ${className}` : ""}`}
      title={title === null ? undefined : (title ?? TONE_LABEL[tone])}
      aria-hidden
    >
      {tone === "done" && <IconCheck size={11} className="status-dot__check" />}
      {tone === "error" && <span className="status-dot__mark">!</span>}
    </span>
  );
}

export type { TerminalStatusCounts };

/**
 * How many terminals, across every started session, are blocked on the user,
 * still working, or finished unseen (see countTerminalStatuses — the window
 * title and the close confirmation count the same way). The selector returns
 * a string so a context-percent ping somewhere doesn't re-render whoever
 * shows the counts.
 */
export function useTerminalStatusCounts(): TerminalStatusCounts {
  const key = useSessionStore((state) => {
    const { waiting, working, done } = countTerminalStatuses(
      state.sessions,
      state.paneRuntime,
      state.spawnedSessionIds,
    );
    return `${waiting}|${working}|${done}`;
  });
  return useMemo(() => {
    const [waiting, working, done] = key.split("|").map(Number);
    return { waiting, working, done };
  }, [key]);
}

export interface PaneInTone {
  sessionId: string;
  paneId: string;
  sessionTitle: string;
  /** "cc2" when the session has more than one terminal, else null. */
  paneLabel: string | null;
  /** "Running for 3m", "Waiting for you: approval (Bash) · 2m". */
  statusLine: string;
  /** Where the terminal runs: its own folder, else the session's. */
  cwd: string;
  /** The session's project, with projects on; null otherwise. */
  projectName: string | null;
}

/** Every terminal in `tone`, in sidebar order — what the toolbar chips offer
 * to jump to. */
export function findPanesInTone(tone: PaneStatusTone): PaneInTone[] {
  const state = useSessionStore.getState();
  const found: PaneInTone[] = [];
  const projectNames = new Map(state.projects.map((project) => [project.id, project.name]));
  for (const session of state.sessions) {
    if (!state.spawnedSessionIds[session.id]) {
      continue;
    }
    const paneIds = collectPaneIds(session.layout);
    paneIds.forEach((paneId, index) => {
      if (paneStatusTone(state.paneRuntime[paneId]) === tone) {
        found.push({
          sessionId: session.id,
          paneId,
          sessionTitle: session.title,
          paneLabel: paneIds.length > 1 ? paneShortLabel(session.agentProfileId, index) : null,
          statusLine: paneStatusLine(state.paneRuntime[paneId]),
          cwd: resolvePaneCwd(session, paneId),
          projectName: state.projectsEnabled
            ? (projectNames.get(session.projectId ?? "") ?? null)
            : null,
        });
      }
    });
  }
  return found;
}

/** Waiting says why; the other tones say since when. */
function paneStatusLine(runtime: PaneRuntime | undefined): string {
  const view = describePaneStatus(runtime);
  return view.tone === "waiting" ? formatStatusDetail(view) : formatStatusLine(view);
}

/** The first terminal in `tone`, in sidebar order, to jump to it. */
export function findFirstPaneInTone(
  tone: PaneStatusTone,
): { sessionId: string; paneId: string } | null {
  const first = findPanesInTone(tone)[0];
  return first ? { sessionId: first.sessionId, paneId: first.paneId } : null;
}
