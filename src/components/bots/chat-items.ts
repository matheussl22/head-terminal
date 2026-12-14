import type { BotChatItem, BotTask } from "../../types/bots";

type StepItem = Extract<BotChatItem, { kind: "step" }>;
export type ThoughtItem = Extract<BotChatItem, { kind: "thought" }>;

export type ChatRow =
  | { kind: "item"; item: Exclude<BotChatItem, StepItem | ThoughtItem> }
  /** Consecutive steps of a bot, folded into one dim line. */
  | { kind: "steps"; id: string; steps: StepItem[] }
  /** Consecutive stretches of thinking, folded the same way ("3
   * pensamentos"). */
  | { kind: "thoughts"; id: string; thoughts: ThoughtItem[] };

/** The conversation as it is drawn: a run of the bot's own tool steps
 * reads as one line ("3 passos") instead of a column of greyed text, and a
 * run of thoughts as one ("3 pensamentos"). */
export function groupChatItems(items: readonly BotChatItem[]): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const item of items) {
    const last = rows[rows.length - 1];
    if (item.kind === "step") {
      if (last?.kind === "steps") {
        last.steps.push(item);
      } else {
        rows.push({ kind: "steps", id: item.id, steps: [item] });
      }
    } else if (item.kind === "thought") {
      if (last?.kind === "thoughts") {
        last.thoughts.push(item);
      } else {
        rows.push({ kind: "thoughts", id: item.id, thoughts: [item] });
      }
    } else {
      rows.push({ kind: "item", item });
    }
  }
  return rows;
}

/** The key a row is drawn under: its first item's id. */
export function chatRowKey(row: ChatRow): string {
  return row.kind === "item" ? row.item.id : row.id;
}

type DelegationItem = Extract<BotChatItem, { kind: "delegation" }>;

/** What a chat item belongs to: the task its master gave, when it is part of
 * that task's work in a child's chat. */
export function itemTaskId(item: BotChatItem): string | undefined {
  return item.kind === "user" || item.kind === "notice" ? undefined : item.taskId;
}

export type ChatBlock =
  | { kind: "row"; row: ChatRow }
  /** A task the master gave a child, live in the child's chat: the
   * delegation (its header) and everything the child did for it, wherever
   * those items fell in the conversation. */
  | { kind: "task"; id: string; delegation: DelegationItem; rows: ChatRow[]; items: BotChatItem[] };

/**
 * A child's chat as it is drawn: each delegation opens a block holding the
 * items of the same task, so the work reads under the task it belongs to
 * even when a direct message came in between. Items of a task whose
 * delegation fell out of the history stay where they are. A master's chat
 * (`groupTasks` false) is just its rows: its delegations are compact cards.
 */
export function buildChatBlocks(
  items: readonly BotChatItem[],
  groupTasks: boolean,
): ChatBlock[] {
  if (!groupTasks) {
    return groupChatItems(items).map((row) => ({ kind: "row", row }));
  }
  const opened = new Set(
    items.filter((item): item is DelegationItem => item.kind === "delegation").map((item) => item.taskId),
  );
  const work = new Map<string, BotChatItem[]>();
  const loose: (BotChatItem | DelegationItem)[] = [];
  for (const item of items) {
    const taskId = item.kind === "delegation" ? undefined : itemTaskId(item);
    if (taskId && opened.has(taskId)) {
      const list = work.get(taskId) ?? [];
      list.push(item);
      work.set(taskId, list);
    } else {
      loose.push(item);
    }
  }

  const blocks: ChatBlock[] = [];
  let run: BotChatItem[] = [];
  const flush = () => {
    for (const row of groupChatItems(run)) {
      blocks.push({ kind: "row", row });
    }
    run = [];
  };
  for (const item of loose) {
    if (item.kind === "delegation") {
      flush();
      const taskItems = work.get(item.taskId) ?? [];
      // A task opened twice (a retry kept the id) shows its work once.
      work.delete(item.taskId);
      blocks.push({
        kind: "task",
        id: item.id,
        delegation: item,
        rows: groupChatItems(taskItems),
        items: taskItems,
      });
    } else {
      run.push(item);
    }
  }
  flush();
  return blocks;
}

/** "8s", "2m05s", "1h02m": a task's running time, short. */
export function formatTaskDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** How long the task ran, or has been running. */
export function taskElapsedMs(task: Pick<BotTask, "startedAt" | "finishedAt">, now: number): number {
  return (task.finishedAt ?? now) - task.startedAt;
}

/** The file's name, whichever separator the path uses. */
export function fileBaseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** `C:\\Users\\me\\games\\chest` → `…\\games\\chest`: the end of a folder,
 * which is the part that tells projects apart. */
export function shortFolder(path: string, keep = 2): string {
  const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= keep) {
    return path;
  }
  return `…${separator}${parts.slice(-keep).join(separator)}`;
}
