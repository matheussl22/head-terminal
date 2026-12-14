import type { BotsState } from "../types/bots";
import { previewFileKind, type PreviewFileKind } from "../types/preview";
import { findBot, selectProjectTeam } from "./bots-store";

/**
 * "Arquivos do projeto": every file the bots of a project made — the files
 * of their tasks and the `files` items of their chats — newest first, each
 * once (the newest time it was made, by whom).
 */

export type GalleryFilter = "all" | "image" | "model" | "media" | "other";

export const GALLERY_FILTERS: readonly GalleryFilter[] = ["all", "image", "model", "media", "other"];

export interface GalleryFile {
  path: string;
  kind: PreviewFileKind;
  botId: string;
  botName: string;
  at: number;
}

/** One file however its path is spelled (Windows paths ignore case). */
function pathKey(path: string): string {
  const unified = path.replace(/[\\/]+/gu, "/");
  return /^[a-z]:/iu.test(path) || path.includes("\\") ? unified.toLowerCase() : unified;
}

export function collectProjectFiles(
  state: BotsState | null,
  projectPath: string | null,
): GalleryFile[] {
  if (!state || !projectPath) return [];
  const team = new Set(selectProjectTeam(state, projectPath).map((bot) => bot.id));
  const newest = new Map<string, GalleryFile>();
  const add = (file: Omit<GalleryFile, "kind">) => {
    const key = pathKey(file.path);
    const known = newest.get(key);
    if (!known || file.at >= known.at) {
      newest.set(key, { ...file, kind: previewFileKind(file.path) });
    }
  };

  for (const task of Object.values(state.tasks)) {
    if (!team.has(task.botId) && !team.has(task.masterId)) continue;
    const botName = findBot(state, task.botId)?.name ?? task.botName;
    for (const file of task.files) {
      add({ path: file.path, botId: task.botId, botName, at: task.finishedAt ?? task.startedAt });
    }
  }
  for (const botId of team) {
    const conversation = state.conversations[botId];
    if (!conversation) continue;
    const botName = findBot(state, botId)?.name ?? "";
    for (const item of conversation.items) {
      if (item.kind !== "files") continue;
      for (const file of item.files) {
        add({ path: file.path, botId, botName, at: item.at });
      }
    }
  }
  return [...newest.values()].sort((a, b) => b.at - a.at);
}

export function matchesGalleryFilter(kind: PreviewFileKind, filter: GalleryFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "image":
      return kind === "image";
    case "model":
      return kind === "model";
    case "media":
      return kind === "video" || kind === "audio";
    case "other":
      return kind === "text" || kind === "other";
  }
}

export function filterGalleryFiles(files: GalleryFile[], filter: GalleryFilter): GalleryFile[] {
  return files.filter((file) => matchesGalleryFilter(file.kind, filter));
}
