import type { BotsState } from "../types/bots";
import { findBot, isMasterBot, useBotsStore } from "./bots-store";
import { usePreviewStore } from "./preview-store";
import { isTerminalsViewShown } from "./view-mode";

/**
 * "Acompanhar": in the Bots view, a file the bot on screen makes comes up in
 * the viewer by itself — the bot whose chat is open, or with a master open,
 * any bot of its team (the master included). It lands in the one follow tab
 * ("Acompanhando Diretor"), which changes file as new ones come instead of
 * piling up tabs. Off, or with the terminals in front, nothing opens.
 *
 * A file is new when a state from main carries it and the previous ones did
 * not: a `files` item of a chat, or the files of a task that has finished.
 * What is already there when the watcher starts (the last run's files) is
 * never news.
 */

export interface ProducedFile {
  /** Unique per appearance: the same path made again (a task run anew, a
   * second turn) is news again. */
  key: string;
  path: string;
  /** The bot that made it. */
  botId: string;
  botName: string;
  /** Its master: the bot itself when it is one. */
  masterId: string | null;
  at: number;
}

/** Every file the bots' chats and finished tasks hold, oldest first. */
export function producedFiles(state: BotsState): ProducedFile[] {
  const files: ProducedFile[] = [];
  for (const conversation of Object.values(state.conversations)) {
    const bot = findBot(state, conversation.botId);
    const masterId = bot ? (isMasterBot(bot) ? bot.id : bot.parentId) : null;
    for (const item of conversation.items) {
      if (item.kind !== "files") continue;
      for (const file of item.files) {
        files.push({
          key: `c:${conversation.botId}:${item.id}:${file.path}`,
          path: file.path,
          botId: conversation.botId,
          botName: bot?.name ?? "",
          masterId,
          at: item.at,
        });
      }
    }
  }
  for (const task of Object.values(state.tasks)) {
    if (task.status === "running") continue;
    for (const file of task.files) {
      files.push({
        key: `t:${task.id}:${task.finishedAt ?? 0}:${file.path}`,
        path: file.path,
        botId: task.botId,
        botName: findBot(state, task.botId)?.name ?? task.botName,
        masterId: task.masterId,
        at: task.finishedAt ?? task.startedAt,
      });
    }
  }
  return files.sort((a, b) => a.at - b.at);
}

/** Is the bot whose chat is open following this file? Its own, or, for a
 * master, any of its team's. */
export function isFollowedBy(
  state: BotsState,
  selectedBotId: string | null,
  file: Pick<ProducedFile, "botId" | "masterId">,
): boolean {
  if (!selectedBotId) return false;
  if (file.botId === selectedBotId) return true;
  const selected = findBot(state, selectedBotId);
  return Boolean(selected && isMasterBot(selected) && file.masterId === selectedBotId);
}

/** The newest of the new files the open bot follows, if any. */
export function pickFollowed(
  state: BotsState,
  selectedBotId: string | null,
  fresh: ProducedFile[],
): ProducedFile | null {
  let picked: ProducedFile | null = null;
  for (const file of fresh) {
    if (isFollowedBy(state, selectedBotId, file) && (!picked || file.at >= picked.at)) {
      picked = file;
    }
  }
  return picked;
}

/**
 * Watches the bots for new files and shows the followed ones. Started once,
 * by the always-mounted AppShell. Never moves the keyboard: the composer
 * keeps it while files come up beside the chat.
 */
export function startPreviewFollow(): () => void {
  const seen = new Set<string>();
  let seeded = false;

  const consider = (state: BotsState | null) => {
    if (!state) return;
    const files = producedFiles(state);
    if (!seeded) {
      seeded = true;
      files.forEach((file) => seen.add(file.key));
      return;
    }
    const fresh = files.filter((file) => !seen.has(file.key));
    if (fresh.length === 0) return;
    fresh.forEach((file) => seen.add(file.key));
    if (!usePreviewStore.getState().follow || isTerminalsViewShown()) return;
    const { selectedBotId } = useBotsStore.getState();
    const picked = pickFollowed(state, selectedBotId, fresh);
    const followed = findBot(state, selectedBotId);
    if (!picked || !followed) return;
    // Opened by itself, the viewer must not take the keyboard from whatever
    // the user is typing in (the composer, most of the time): whatever had
    // focus gets it back if the opening moved it.
    const focused = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
    usePreviewStore.getState().showFollowed(picked.path, {
      followBot: followed.name,
      producedBy: picked.botId === followed.id ? undefined : picked.botName,
    });
    if (focused && focused !== document.body && typeof focused.focus === "function") {
      const restore = () => {
        if (document.activeElement !== focused && focused.isConnected) {
          focused.focus({ preventScroll: true });
        }
      };
      // After the dock has rendered (two frames), or a tick where there are none.
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(restore));
      } else {
        setTimeout(restore, 0);
      }
    }
  };

  consider(useBotsStore.getState().state);
  return useBotsStore.subscribe((store, previous) => {
    if (store.state !== previous.state) {
      consider(store.state);
    }
  });
}
