import { copyFile, mkdir, open, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import type { PersistedWorkspace } from "../types/api";
import { msg } from "../../src/i18n";

export interface WorkspaceServiceOptions {
  userDataPath: string;
  channel?: "dev" | "prod";
  now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isWorktreeRef(value: unknown): boolean {
  if (value === undefined) return true;
  return isRecord(value)
    && isBoundedString(value.path, 16_384)
    && isBoundedString(value.branch, 512)
    && isBoundedString(value.mainRepoRoot, 16_384);
}

function isLayoutNode(value: unknown, depth = 0): boolean {
  if (!isRecord(value) || depth > 16) return false;
  if (value.kind === "pane") {
    return isBoundedString(value.paneId, 256)
      && (value.cwd === undefined || isBoundedString(value.cwd, 16_384))
      && isWorktreeRef(value.worktree)
      && (value.claudeBypassPermissions === undefined
        || typeof value.claudeBypassPermissions === "boolean");
  }
  if (value.kind !== "split") return false;
  return (value.direction === "horizontal" || value.direction === "vertical")
    && typeof value.ratio === "number"
    && Number.isFinite(value.ratio)
    && value.ratio > 0
    && value.ratio < 1
    && isLayoutNode(value.first, depth + 1)
    && isLayoutNode(value.second, depth + 1);
}

export function isPersistedWorkspace(value: unknown): value is PersistedWorkspace {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.sessions)) {
    return false;
  }
  if (value.activeSessionId !== null && typeof value.activeSessionId !== "string") {
    return false;
  }
  if (value.activePaneId !== null && typeof value.activePaneId !== "string") {
    return false;
  }
  if (value.sessions.length > 500) return false;
  if (!isPaneResumeSessionIds(value.paneResumeSessionIds)) return false;
  if (!isConversationLabels(value.conversationLabels)) return false;
  if (!isProjects(value.projects)) return false;
  if (
    value.activeProjectId !== undefined
    && value.activeProjectId !== null
    && !isBoundedString(value.activeProjectId, 256)
  ) {
    return false;
  }
  return value.sessions.every((session) =>
    isRecord(session)
    && isBoundedString(session.id, 256)
    && isBoundedString(session.title, 256)
    && isBoundedString(session.cwd, 16_384)
    && isBoundedString(session.agentProfileId, 128)
    && (session.claudeAccountId === undefined
      || isBoundedString(session.claudeAccountId, 256))
    && (session.ollamaModel === undefined
      || isBoundedString(session.ollamaModel, 128))
    && (session.ollamaThinkOff === undefined
      || typeof session.ollamaThinkOff === "boolean")
    && (session.ggufPath === undefined
      || isBoundedString(session.ggufPath, 4_096))
    && (session.wslDistro === undefined
      || isBoundedString(session.wslDistro, 64))
    && (session.pinned === undefined || typeof session.pinned === "boolean")
    && (session.projectId === undefined || isBoundedString(session.projectId, 256))
    && isWorktreeRef(session.worktree)
    && isLayoutNode(session.layout));
}

function isPaneResumeSessionIds(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 2_000) return false;
  return entries.every(
    ([paneId, sessionId]) =>
      isBoundedString(paneId, 256) && isBoundedString(sessionId, 256),
  );
}

/** Projects mode's projects. The renderer never makes this many; the bound
 * keeps a hand-edited workspace file from growing without limit. */
function isProjects(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 200) return false;
  return value.every((project) =>
    isRecord(project)
    && isBoundedString(project.id, 256)
    && isBoundedString(project.name, 256)
    && (project.cwd === undefined || isBoundedString(project.cwd, 16_384))
    && (project.lastSessionId === undefined
      || isBoundedString(project.lastSessionId, 256))
    && (project.collapsed === undefined || typeof project.collapsed === "boolean"));
}

/** CLI session id -> user-chosen conversation name. The renderer caps both
 * the entry count and the name length well below these bounds; they exist so
 * a hand-edited workspace file can't grow without limit. */
function isConversationLabels(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 1_000) return false;
  return entries.every(
    ([cliSessionId, label]) =>
      isBoundedString(cliSessionId, 256) && isBoundedString(label, 256),
  );
}

async function fsyncPath(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is not practical on Windows and some filesystems.
  }
}

async function writeDurableFile(path: string, contents: string): Promise<void> {
  const handle = await open(path, "w", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

type WorkspaceRead =
  | { status: "ok"; workspace: PersistedWorkspace }
  | { status: "missing" }
  | { status: "corrupt" };

async function readValidWorkspace(path: string): Promise<WorkspaceRead> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPersistedWorkspace(parsed)) {
      return { status: "corrupt" };
    }
    return { status: "ok", workspace: parsed };
  } catch {
    return { status: "corrupt" };
  }
}

export class WorkspaceService {
  readonly workspacePath: string;
  readonly bakPath: string;
  readonly #now: () => Date;
  #saveQueue: Promise<void> = Promise.resolve();

  constructor(options: WorkspaceServiceOptions) {
    this.workspacePath = join(
      options.userDataPath,
      options.channel === "dev" ? "workspace.v1.dev.json" : "workspace.v1.json",
    );
    this.bakPath = `${this.workspacePath}.bak`;
    this.#now = options.now ?? (() => new Date());
  }

  async load(): Promise<PersistedWorkspace | null> {
    const primary = await readValidWorkspace(this.workspacePath);
    if (primary.status === "ok") {
      return primary.workspace;
    }
    if (primary.status === "corrupt") {
      await this.#quarantine(this.workspacePath);
    }

    const backup = await readValidWorkspace(this.bakPath);
    if (backup.status === "ok") {
      return backup.workspace;
    }
    if (backup.status === "corrupt") {
      await this.#quarantine(this.bakPath);
    }
    return null;
  }

  async save(workspace: PersistedWorkspace): Promise<void> {
    if (!isPersistedWorkspace(workspace)) {
      throw new Error(msg.main.workspace.invalid);
    }
    const snapshot = JSON.stringify(workspace, null, 2);
    const operation = this.#saveQueue.then(async () => {
      const directory = dirname(this.workspacePath);
      await mkdir(directory, { recursive: true });
      const temporaryPath = join(directory, `.${basename(this.workspacePath)}.${randomUUID()}.tmp`);
      try {
        await writeDurableFile(temporaryPath, snapshot);
        try {
          await copyFile(this.workspacePath, this.bakPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        await rename(temporaryPath, this.workspacePath);
        try {
          await copyFile(this.workspacePath, this.bakPath);
          await fsyncPath(this.bakPath);
        } catch {
          // The renamed file is already durable; bak is the previous good copy.
        }
        await fsyncDirectory(directory);
      } catch (error) {
        // A leftover temporary file is harmless and never considered on load.
        throw error;
      }
    });
    this.#saveQueue = operation.catch(() => undefined);
    await operation;
  }

  async #quarantine(path: string): Promise<void> {
    const timestamp = this.#now().toISOString().replaceAll(/[:.]/gu, "-");
    const corruptPath = join(
      dirname(path),
      `${basename(path)}.corrupt-${timestamp}`,
    );
    await rename(path, corruptPath);
  }

  async flush(): Promise<void> {
    await this.#saveQueue;
  }
}
