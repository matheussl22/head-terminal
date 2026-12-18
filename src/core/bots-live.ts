import type {
  BotActivity,
  BotActivityPhase,
  BotChatItem,
  BotConfig,
  BotsState,
  BotTask,
} from "../types/bots";
import { useBotsStore } from "./bots-store";

/**
 * What the "Ao vivo" panels show of a bot at work: which work it is (a turn
 * of its own chat, or a task its master gave it), since when, how far it
 * got, and the running tally of what it wrote and how much it thought —
 * kept here, from every activity event, so the counters are right whichever
 * chat was on screen while it happened.
 */

export interface LiveWork {
  /** `c:<botId>` for a chat turn, `t:<taskId>` for a task. */
  key: string;
  source: "conversation" | "task";
  activity: BotActivity | null;
  /** When the work began: the task's start, or the message that started
   * the turn. */
  startedAt: number;
  task?: BotTask;
}

/** The bot's work right now: its chat's turn first (a direct message), else
 * the newest task of its own that runs — a master's helpers are its team's
 * work, not its own. Null while it is idle. */
export function liveWorkOf(state: BotsState, bot: Pick<BotConfig, "id">): LiveWork | null {
  const conversation = state.conversations[bot.id];
  if (conversation?.running) {
    const items = conversation.items;
    let startedAt = conversation.activity?.since ?? Date.now();
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.kind === "user" && !item.pending) {
        startedAt = item.at;
        break;
      }
    }
    return {
      key: `c:${bot.id}`,
      source: "conversation",
      activity: conversation.activity ?? null,
      startedAt,
    };
  }
  const task = runningTasks(state, (candidate) => candidate.botId === bot.id && !candidate.helper)[0];
  if (task) {
    return {
      key: `t:${task.id}`,
      source: "task",
      activity: task.activity ?? null,
      startedAt: task.startedAt,
      task,
    };
  }
  return null;
}

/** Running tasks that match, newest first. */
function runningTasks(state: BotsState, match: (task: BotTask) => boolean): BotTask[] {
  return Object.values(state.tasks)
    .filter((task) => task.status === "running" && match(task))
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** "Time agora": the master's tasks running now, oldest first (the order
 * they were handed out, so rows don't jump). */
export function runningTeamTasks(state: BotsState, masterId: string): BotTask[] {
  return runningTasks(state, (task) => task.masterId === masterId).reverse();
}

/** The chat items of this work: the task's, or the current turn's. */
function workItems(state: BotsState, botId: string, work: LiveWork): BotChatItem[] {
  const items = state.conversations[botId]?.items ?? [];
  if (work.source === "task" && work.task) {
    const taskId = work.task.id;
    return items.filter((item) => "taskId" in item && item.taskId === taskId);
  }
  let start = items.length;
  while (start > 0) {
    const item = items[start - 1];
    if (item.kind === "user" && !item.pending) break;
    start -= 1;
  }
  return items.slice(start).filter((item) => !("taskId" in item && item.taskId));
}

export interface LiveCounts {
  steps: number;
  files: number;
  tokens: number;
}

/** Steps taken, files written and tokens thought in this work so far. */
export function liveCounts(state: BotsState, botId: string, work: LiveWork): LiveCounts {
  const items = workItems(state, botId, work);
  const steps = Math.max(
    items.filter((item) => item.kind === "step").length,
    work.task?.steps.length ?? 0,
  );
  const files = new Set(liveTally(work.key).files);
  for (const item of items) {
    if (item.kind === "files") {
      for (const file of item.files) files.add(baseName(file.path));
    }
  }
  return { steps, files: files.size, tokens: liveTally(work.key).tokens };
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** `1234` → `1,2 mil` / `1.2k`, short enough for a counter. */
export function compactNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/**
 * The newest sentence of a thinking summary, for a one-line row: the
 * summary grows at its end, so its last sentence is what the bot is on now.
 */
export function latestSentence(detail: string): string {
  const text = detail.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  const sentences = text.split(/(?<=[.!?…])\s+/u).filter((part) => part.trim());
  let picked = sentences[sentences.length - 1] ?? text;
  // A sentence just begun says little: keep the one before with it.
  if (picked.length < 24 && sentences.length > 1) {
    picked = `${sentences[sentences.length - 2]} ${picked}`;
  }
  return picked;
}

/** What a phase is when main sends none (an older main, a Codex bot). */
export function activityPhase(activity: BotActivity | null): BotActivityPhase {
  return activity?.phase ?? (activity ? "tool" : "starting");
}

// --- running tally -------------------------------------------------------

interface Tally {
  files: string[];
  /** Tokens of the stretches of thinking that ended. */
  tokensDone: number;
  /** The stretch thinking now: its start and tokens so far. */
  stretch: { since: number; tokens: number } | null;
}

const tallies = new Map<string, Tally>();

function record(key: string, activity: BotActivity | null | undefined): void {
  let tally = tallies.get(key);
  if (!tally) {
    tally = { files: [], tokensDone: 0, stretch: null };
    tallies.set(key, tally);
  }
  if (activity?.phase === "writing" && activity.file && !tally.files.includes(activity.file)) {
    tally.files.push(activity.file);
  }
  const thinking = activity?.phase === "thinking";
  if (tally.stretch && (!thinking || activity?.since !== tally.stretch.since)) {
    tally.tokensDone += tally.stretch.tokens;
    tally.stretch = null;
  }
  if (thinking && activity) {
    const tokens = activity.tokens ?? 0;
    tally.stretch = { since: activity.since, tokens: Math.max(tokens, tally.stretch?.tokens ?? 0) };
  }
}

/** Reads every chat turn and task at work in a state; forgets the work
 * that ended (its next run starts from zero). */
export function recordLiveState(state: BotsState | null): void {
  if (!state) return;
  const live = new Set<string>();
  for (const conversation of Object.values(state.conversations)) {
    if (!conversation.running) continue;
    const key = `c:${conversation.botId}`;
    live.add(key);
    record(key, conversation.activity);
  }
  for (const task of Object.values(state.tasks)) {
    if (task.status !== "running") continue;
    const key = `t:${task.id}`;
    live.add(key);
    record(key, task.activity);
  }
  for (const key of tallies.keys()) {
    if (!live.has(key)) tallies.delete(key);
  }
}

export function liveTally(key: string): { files: string[]; tokens: number } {
  const tally = tallies.get(key);
  if (!tally) return { files: [], tokens: 0 };
  return { files: tally.files, tokens: tally.tokensDone + (tally.stretch?.tokens ?? 0) };
}

export function resetLiveTallyForTests(): void {
  tallies.clear();
}

// Every state the store takes passes through here — activity events come
// 3–4 times a second while a bot streams.
recordLiveState(useBotsStore.getState().state);
useBotsStore.subscribe((store, previous) => {
  if (store.state !== previous.state) {
    recordLiveState(store.state);
  }
});

// --- the panel folded or open ---------------------------------------------

export const LIVE_FOLDED_STORAGE_KEY = "head-terminal.bots.live-folded";

export function loadLiveFolded(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(LIVE_FOLDED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveLiveFolded(folded: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LIVE_FOLDED_STORAGE_KEY, folded ? "1" : "0");
    }
  } catch {
    // Not remembering it is harmless.
  }
}
